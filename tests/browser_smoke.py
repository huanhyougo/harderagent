"""Browser acceptance against a built app, with an isolated temporary database.

Requires Python Playwright and its Chromium browser. Never uses real model credentials.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs" / "evidence"


def run_checks(base_url):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base_url)
        page.wait_for_load_state("networkidle")
        expect(page.get_by_text("本机服务已连接", exact=True)).to_be_visible()
        expect(page.get_by_role("heading", name="原理图将在这里展开")).to_be_visible()
        page.route("**/api/health", lambda route: route.abort("failed"))
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(page.get_by_text("本机服务未连接", exact=True)).to_be_visible()
        page.unroute("**/api/health")
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(page.get_by_text("本机服务已连接", exact=True)).to_be_visible()
        page.screenshot(path=str(EVIDENCE / "P1_WORKBENCH_EMPTY.png"), full_page=True)
        print("PASS: empty workbench and health-check disconnect/reconnect feedback")

        page.locator(".topbar-actions").get_by_role("button", name="新建工程", exact=True).click()
        dialog = page.get_by_role("dialog", name="新建硬件工程")
        dialog.get_by_label("工程名称").fill("浏览器验收工程")
        dialog.get_by_label("初始需求").fill("3.3 V 供电，I2C 温度采集，UART 输出。主控型号待确定。")
        dialog.get_by_role("button", name="建立工程", exact=True).click()
        expect(dialog).not_to_be_visible()
        expect(page.locator(".project-title")).to_contain_text("浏览器验收工程")
        expect(page.locator(".revision-tag")).to_have_text("R00")
        expect(page.locator(".run-status")).to_have_text("已阻塞")
        expect(page.locator(".saved-note")).to_have_count(1)
        print("PASS: raw input saved without inventing a requirement revision; missing model is blocked")

        page.get_by_label("需求消息").fill("保留 SWD 调试接口，不自动更换用户指定型号。")
        page.get_by_role("button", name="发送需求").click()
        expect(page.locator(".revision-tag")).to_have_text("R00")
        expect(page.locator(".saved-note")).to_have_count(2)
        expect(page.locator(".run-status")).to_have_text("已阻塞")
        page.get_by_role("button", name="取消运行", exact=True).click()
        expect(page.locator(".run-status")).to_have_text("已取消")
        print("PASS: a second raw input and cancellation preserve both messages without changing effective requirements")

        separator = page.get_by_role("separator")
        separator.focus()
        separator.press("ArrowRight")
        expect(separator).to_have_attribute("aria-valuenow", "56")
        page.reload(wait_until="domcontentloaded")
        expect(page.locator(".project-title")).to_contain_text("浏览器验收工程")
        expect(page.locator(".revision-tag")).to_have_text("R00")
        expect(page.locator(".saved-note")).to_have_count(2)
        expect(page.get_by_role("separator")).to_have_attribute("aria-valuenow", "56")
        print("PASS: reload restores selection, messages, revision and split ratio")

        page.get_by_role("tab", name="方案", exact=True).click()
        expect(page.locator(".research-objective")).to_contain_text("保留 SWD")
        for tab, heading in [("器件", "器件研究尚未开始"), ("封装", "暂无已核验的封装"), ("问题", "等待实际工程快照")]:
            page.get_by_role("tab", name=tab, exact=True).click()
            expect(page.get_by_role("heading", name=heading)).to_be_visible()
        page.get_by_role("tab", name="原理图", exact=True).click()
        expect(page.get_by_text("无图纸 · 网络与封装尚未检查", exact=True)).to_be_visible()
        print("PASS: unimplemented EDA views show unexecuted state")

        with page.expect_download() as download_info:
            page.get_by_role("button", name="导出需求", exact=True).click()
        download = download_info.value
        exported = json.loads(Path(download.path()).read_text(encoding="utf-8"))
        assert exported["project"]["revision"] == 0
        assert exported["requirements"]["snapshot"]["status"] == "pending_analysis"
        assert len(exported["requirements"]["inputs"]) == 2
        assert exported["integration"]["checks"] == "not_executed"
        assert len(exported["messages"]) == 2
        assert "apiKey" not in json.dumps(exported)
        expect(page.locator(".artifact-list")).to_contain_text("project-r0.json")
        print("PASS: actual JSON export downloads through artifact ID")

        page.get_by_role("button", name="打开设置", exact=True).click()
        settings = page.get_by_role("dialog", name="连接与设置")
        expect(settings.get_by_text("服务端密钥尚未配置", exact=True)).to_be_visible()
        settings.get_by_label("模型名称", exact=True).fill("browser-test-model")
        settings.get_by_role("button", name="保存设置", exact=True).click()
        expect(settings.get_by_role("status")).to_contain_text("设置已保存")
        settings.get_by_role("button", name="测试模型与工具调用", exact=True).click()
        expect(settings.get_by_role("status")).to_contain_text("API Key")
        settings.get_by_role("button", name="关闭", exact=True).click()
        print("PASS: settings persist and absent credentials cannot claim a connection")

        page.get_by_role("tab", name="方案", exact=True).click()
        page.screenshot(path=str(EVIDENCE / "P1_WORKBENCH_PROJECT.png"), full_page=True)
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator(".mobile-switch").get_by_role("button", name="设计工作区").click()
        expect(page.locator(".workspace-pane")).to_be_visible()
        expect(page.locator(".chat-pane")).not_to_be_visible()
        page.get_by_role("tab", name="原理图", exact=True).click()
        page.screenshot(path=str(EVIDENCE / "P1_WORKBENCH_MOBILE.png"), full_page=True)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.locator(".mobile-switch").get_by_role("button", name="需求对话").click()
        expect(page.get_by_label("需求消息")).to_be_visible()
        assert not errors, errors
        print("PASS: 390px responsive layout and no browser runtime errors")
        context.close()
        browser.close()


def main():
    if not (ROOT / "apps/server/dist/index.js").exists():
        raise SystemExit("Run npm run build before browser tests.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="harderagent-browser-") as directory:
        env = os.environ.copy()
        env.update({"PORT": str(port), "DATA_DIR": directory, "MODEL_PROTOCOL": "openai", "OPENAI_API_KEY": "", "OPENAI_MODEL": "", "OPENAI_BASE_URL": "https://api.openai.com/v1"})
        # Existing root .env cannot replace these explicit test environment values.
        with open(Path(directory) / "server.log", "w", encoding="utf-8") as log:
            process = subprocess.Popen(["node", "apps/server/dist/index.js"], cwd=ROOT, env=env, stdout=log, stderr=log,
                                       creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            try:
                base_url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 30
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("Built server exited before becoming ready.")
                    try:
                        with urllib.request.urlopen(base_url + "/api/health", timeout=1) as response:
                            if response.status == 200:
                                break
                    except OSError:
                        pass
                    if time.monotonic() > deadline:
                        raise RuntimeError("Timed out waiting for the built local server.")
                    time.sleep(0.1)
                run_checks(base_url)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


if __name__ == "__main__":
    main()
