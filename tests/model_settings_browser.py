"""Settings acceptance using isolated DB and local, explicitly fake protocol endpoints."""
import json
from contextlib import ExitStack
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs/evidence"
KEY = "browser-fixture-key-only"
requests_seen = []
failures = []


class ModelFixture(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def reply(self, body, status=200):
        self.send_response(status)
        if status == 200 and ("choices" in body or "content" in body):
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.end_headers()
            def event(value, name=None):
                self.wfile.write((("event: " + name + "\n") if name else "").encode())
                self.wfile.write(("data: " + (value if isinstance(value, str) else json.dumps(value)) + "\n\n").encode())
                self.wfile.flush()
            if "content" in body:
                event({"type": "message_start", "message": {"content": []}}, "message_start")
                for index, block in enumerate(body["content"]):
                    event({"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""} if block["type"] == "text" else {**block, "input": {}}}, "content_block_start")
                    event({"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": block["text"]} if block["type"] == "text" else {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}}, "content_block_delta")
                    event({"type": "content_block_stop", "index": index}, "content_block_stop")
                event({"type": "message_delta", "delta": {"stop_reason": "tool_use" if any(b["type"] == "tool_use" for b in body["content"]) else "end_turn"}}, "message_delta")
                event({"type": "message_stop"}, "message_stop")
            else:
                message = body["choices"][0]["message"]
                delta = {"content": message["content"]} if "content" in message else {"tool_calls": [{**call, "index": index} for index, call in enumerate(message["tool_calls"])]}
                event({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]})
                event({"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}]})
                event("[DONE]")
            return
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        requests_seen.append(("GET", self.path))
        native = self.path.startswith("/native/v1/")
        credential = self.headers.get("x-api-key") if native else self.headers.get("Authorization")
        if credential != (KEY if native else "Bearer " + KEY):
            failures.append("Incorrect list authentication")
        if "/unsupported/" in self.path:
            return self.reply({"error": KEY}, 404)
        self.reply({"data": [{"id": "claude-fixture-a", "display_name": "Claude fixture A"}, {"id": "claude-fixture-b"}] if native else [{"id": "openai-fixture-a"}, {"id": "openai-fixture-b"}], "has_more": False})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if body.get("stream") is not True:
            failures.append("Model request was not streaming")
        if body.get("max_tokens") != 2048:
            failures.append("Saved output token limit was not sent")
        if "modelContextTokens" in body or "modelMaxOutputTokens" in body:
            failures.append("Local settings leaked into provider request fields")
        requests_seen.append(("POST", self.path))
        native = self.path == "/native/v1/messages"
        if native:
            if self.headers.get("x-api-key") != KEY or self.headers.get("anthropic-version") != "2023-06-01" or self.headers.get("Authorization"):
                failures.append("Incorrect native authentication")
            if body["tool_choice"]["type"] == "tool":
                nonce = re.search(r"nonce ([\w-]+)", body["messages"][0]["content"][0]["text"]).group(1)
                return self.reply({"content": [{"type": "tool_use", "id": "echo", "name": "capability_echo", "input": {"nonce": nonce}}]})
            result = body["messages"][-1]["content"][0]
            if result["type"] != "tool_result" or not json.loads(result["content"])["ok"]:
                failures.append("Missing native tool result")
            return self.reply({"content": [{"type": "text", "text": "Fixture tool result acknowledged."}]})
        if self.path != "/v1/chat/completions" or self.headers.get("Authorization") != "Bearer " + KEY:
            failures.append("Incorrect OpenAI request")
        if isinstance(body["tool_choice"], dict):
            nonce = re.search(r"nonce ([\w-]+)", body["messages"][0]["content"]).group(1)
            return self.reply({"choices": [{"message": {"tool_calls": [{"id": "echo", "type": "function", "function": {"name": "capability_echo", "arguments": json.dumps({"nonce": nonce})}}]}}]})
        if body["messages"][-1]["role"] != "tool" or not json.loads(body["messages"][-1]["content"])["ok"]:
            failures.append("Missing OpenAI tool result")
        self.reply({"choices": [{"message": {"content": "Fixture tool result acknowledged."}}]})


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def start_server(port, directory):
    env = os.environ.copy()
    env.update({"PORT": str(port), "DATA_DIR": directory, "MODEL_PROTOCOL": "openai", "OPENAI_API_KEY": "", "OPENAI_MODEL": "", "OPENAI_BASE_URL": "https://api.openai.com/v1", "ANTHROPIC_API_KEY": ""})
    process = subprocess.Popen(["node", "apps/server/dist/index.js"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("Isolated server exited")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1):
                return process
        except OSError:
            time.sleep(0.1)
    stop_server(process)
    raise RuntimeError("Isolated server did not start")


def stop_server(process):
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=5)


def main():
    mock = ThreadingHTTPServer(("127.0.0.1", 0), ModelFixture)
    thread = threading.Thread(target=mock.serve_forever, daemon=True)
    thread.start()
    model_url = f"http://127.0.0.1:{mock.server_port}"
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    process = None
    try:
        with tempfile.TemporaryDirectory(prefix="harderagent-settings-browser-") as directory, ExitStack() as stack, sync_playwright() as p:
            port = free_port()
            process = start_server(port, directory)
            stack.callback(lambda: stop_server(process) if process is not None and process.poll() is None else None)
            base_url = f"http://127.0.0.1:{port}"
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 1100})
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda _error: errors.append("Browser runtime error"))

            def open_settings():
                page.goto(base_url)
                page.get_by_role("button", name="打开设置", exact=True).click()
                return page.get_by_role("dialog", name="连接与设置")

            dialog = open_settings()
            expect(dialog.get_by_label("API 协议")).to_have_value("openai")
            expect(dialog.get_by_label("上下文长度（tokens）", exact=True)).to_have_value("128000")
            expect(dialog.get_by_label("输出 token 上限", exact=True)).to_have_value("4096")
            dialog.get_by_label("API Base URL").fill(model_url)  # root normalizes to /v1
            dialog.get_by_label("API Key", exact=True).fill(KEY)
            dialog.get_by_role("button", name="获取模型列表", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("已获取 2 个模型")
            public = page.request.get(base_url + "/api/settings").json()
            assert not public["keyConfigured"] and public["settings"]["modelBaseUrl"] == "https://api.openai.com/v1"
            dialog.get_by_label("选择模型").select_option("openai-fixture-b")
            dialog.get_by_label("上下文长度（tokens）", exact=True).fill("65536")
            dialog.get_by_label("输出 token 上限", exact=True).fill("65536")
            dialog.get_by_role("button", name="保存设置", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("输出 token 上限必须小于上下文长度")
            assert not page.request.get(base_url + "/api/settings").json()["keyConfigured"]
            expect(dialog.get_by_label("API Key", exact=True)).to_have_value(KEY)
            dialog.get_by_label("输出 token 上限", exact=True).fill("2048")
            dialog.get_by_role("button", name="测试模型与工具调用", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("已验证一次真实工具调用")
            expect(dialog.get_by_label("API Key", exact=True)).to_have_value("")
            expect(dialog.get_by_role("button", name="测试模型与工具调用", exact=True)).to_be_enabled()
            assert KEY not in json.dumps(page.request.get(base_url + "/api/settings").json())
            assert KEY not in page.evaluate("JSON.stringify(localStorage)")
            dialog.locator(".settings-body").evaluate("el => el.scrollTop = 0")
            page.screenshot(path=str(EVIDENCE / "MODEL_SETTINGS_OPENAI.png"), full_page=True)
            print("PASS: draft list, model selection, OpenAI probe, key cleared and no public/localStorage key")

            dialog.get_by_label("API 协议").select_option("anthropic")
            dialog.get_by_label("API Base URL").fill(model_url + "/native/v1")
            expect(dialog.get_by_text("待连接验证", exact=True)).to_be_visible()
            expect(dialog.get_by_label("API Key", exact=True)).to_have_value("")
            expect(dialog.get_by_role("button", name="测试模型与工具调用", exact=True)).to_be_enabled()
            dialog.locator(".settings-body").evaluate("el => el.scrollTop = 0")
            dialog.get_by_label("API Key", exact=True).fill(KEY)
            dialog.get_by_role("button", name="获取模型列表", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("已获取 2 个模型")
            dialog.get_by_label("选择模型").select_option("claude-fixture-b")
            dialog.get_by_role("button", name="测试模型与工具调用", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("已验证一次真实工具调用")
            expect(dialog.get_by_label("API Key", exact=True)).to_have_value("")
            expect(dialog.get_by_role("button", name="保存设置", exact=True)).to_be_enabled()
            dialog.locator(".settings-body").evaluate("el => el.scrollTop = 0")
            page.screenshot(path=str(EVIDENCE / "MODEL_SETTINGS_ANTHROPIC.png"), full_page=True)
            print("PASS: native protocol list and two-round Messages tool result")

            stop_server(process)
            process = start_server(port, directory)
            dialog = open_settings()
            expect(dialog.get_by_label("上下文长度（tokens）", exact=True)).to_have_value("65536")
            expect(dialog.get_by_label("输出 token 上限", exact=True)).to_have_value("2048")
            dialog.get_by_label("上下文长度（tokens）", exact=True).fill("98304")
            dialog.get_by_role("button", name="保存设置", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("设置已保存")
            public = page.request.get(base_url + "/api/settings").json()
            assert public["settings"]["modelContextTokens"] == 98304 and public["settings"]["modelMaxOutputTokens"] == 2048
            assert public["keyConfigured"]
            print("PASS: token limits validate before saving, reach both protocols, persist across restart and preserve saved credentials")
            expect(dialog.get_by_label("API 协议")).to_have_value("anthropic")
            expect(dialog.get_by_label("模型名称", exact=True)).to_have_value("claude-fixture-b")
            expect(dialog.get_by_text("服务端密钥已配置", exact=True)).to_be_visible()
            expect(dialog.get_by_label("API Key", exact=True)).to_have_value("")
            dialog.get_by_role("button", name="获取模型列表", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("已获取 2 个模型")
            dialog.get_by_label("清除当前地址已保存的密钥").check()
            dialog.get_by_role("button", name="保存设置", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("设置已保存")
            expect(dialog.get_by_text("服务端密钥尚未配置", exact=True)).to_be_visible()
            print("PASS: encrypted key persists across process restart and explicit clear takes effect")

            dialog.get_by_label("API 协议").select_option("openai")
            dialog.get_by_label("API Base URL").fill(model_url + "/unsupported")
            dialog.get_by_label("API Key", exact=True).fill(KEY)
            dialog.get_by_role("button", name="获取模型列表", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("HTTP 404")
            assert KEY not in dialog.get_by_role("status").inner_text()
            dialog.get_by_label("模型名称", exact=True).fill("manual-fixture-model")
            dialog.get_by_role("button", name="保存设置", exact=True).click()
            expect(dialog.get_by_role("status")).to_contain_text("设置已保存")
            print("PASS: unsupported model list has safe error and manual ID fallback")
            expect(dialog.get_by_role("button", name="保存设置", exact=True)).to_be_enabled()

            page.set_viewport_size({"width": 390, "height": 844})
            dialog.locator(".settings-body").evaluate("el => el.scrollTop = 0")
            expect(dialog.get_by_label("API 协议")).to_be_visible()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.screenshot(path=str(EVIDENCE / "MODEL_SETTINGS_MOBILE.png"), full_page=True)
            assert not errors and not failures
            assert ("POST", "/v1/chat/completions") in requests_seen and ("POST", "/native/v1/messages") in requests_seen
            browser.close()
            print("PASS: 390px settings layout and no browser runtime errors")
    finally:
        if process is not None and process.poll() is None:
            stop_server(process)
        mock.shutdown()
        mock.server_close()


if __name__ == "__main__":
    main()
