"""DeepSeek self-review pass 1: observe the as-is frontend in a real browser.

Screenshots go to docs/evidence/frontend-review-2026-12-05/before/.
No assertions about *design* here (that is the reviewer's job after looking);
only guardrails against runtime errors and basic visibility.
"""
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path

from playwright.sync_api import sync_playwright, expect

import power_browser

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "docs" / "evidence" / "frontend-review-2026-12-05" / ("after" if os.environ.get("SELFREVIEW_PHASE") == "after" else "before")


def request_json(base_url, method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def observe(base_url):
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: (errors.append(str(error)), print("PAGE_ERROR", str(error))))
        page.on("console", lambda message: print("CONSOLE", message.type, message.text) if message.type == "error" else None)

        # A. empty workbench, power tab without a project
        page.goto(base_url, wait_until="domcontentloaded")
        page.wait_for_load_state("load")
        page.wait_for_timeout(800)
        page.get_by_role("tab", name="电源树", exact=True).click()
        page.screenshot(path=str(OUT / "01-empty-project-power-tab.png"), full_page=True)
        print("SHOT 01 empty project")

        # B. new project -> power workspace import screens
        page.get_by_role("button", name="新建工程", exact=True).first.click()
        dialog = page.get_by_role("dialog", name="新建硬件工程")
        dialog.get_by_label("工程名称").fill("前端自评工程")
        dialog.get_by_label("初始需求").fill("输入 12V，输出 5V/3.3V，MCU 数字控制。")
        dialog.get_by_role("button", name="建立工程", exact=True).click()
        expect(page.get_by_role("heading", name="Harder Power / 电源树")).to_be_visible()
        page.screenshot(path=str(OUT / "02-import-empty.png"), full_page=True)
        print("SHOT 02 power workspace empty-import state")

        # C. load the demo graph (same fixture as power_browser)
        project, design = power_browser.setup(base_url)
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(1200)
        page.locator(".project-title").click()
        page.get_by_role("button", name=project["name"]).click()
        page.wait_for_timeout(500)
        page.get_by_role("tab", name="电源树", exact=True).click()
        expect(page.get_by_role("heading", name="Harder Power / 电源树")).to_be_visible()
        expect(page.locator(".power-summary-bar")).to_contain_text("4 级")
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT / "03-graph-loaded-full.png"), full_page=True)
        print("SHOT 03 graph loaded (full page)")

        # close the left pane overlap: expand power tree to give the workspace width
        page.get_by_role("button", name="展开电源树", exact=True).click()
        page.wait_for_timeout(300)
        page.screenshot(path=str(OUT / "04-graph-expanded-split35.png"), full_page=True)
        print("SHOT 04 workspace with 35% chat pane")

        # D. select a node
        page.locator(".power-node").first.click()
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / "05-node-selected.png"), full_page=False)
        unknown_chip = page.locator(".power-unknown-chip").first
        if unknown_chip.count():
            unknown_chip.click()
            page.wait_for_timeout(200)
            page.screenshot(path=str(OUT / "06-unknown-selected.png"), full_page=False)
            print("SHOT 06 unknown item selected")
        print("SHOT 05 first rail node selected")

        # E. load/scenario editing area as imported (has demo profile?)
        page.screenshot(path=str(OUT / "07-load-scenario-imported.png"), full_page=True)
        print("SHOT 07 load/scenario card as imported")

        # F. run analysis via UI (same closed-loop payload as the regression)
        page.get_by_role("button", name="负载配置", exact=True).click()
        page.locator(".power-profile").first.get_by_label("起点 s", exact=True).fill("0.012")
        page.locator(".power-profile").first.get_by_label("终点 s", exact=True).fill("0.014")
        page.get_by_role("button", name="生成三种场景", exact=True).click()
        page.locator(".power-scenario-form").get_by_label("时长 s", exact=True).fill("0.02")
        page.get_by_role("button", name="保存负载与场景", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("场景已保存")
        latest = request_json(base_url, "GET", f"/api/projects/{project['id']}/power")
        payload = power_browser.closed_loop_payload(latest["design"])
        # After the JSON editor was moved behind an explicit expand control, open it first.
        expand_button = page.get_by_role("button", name="展开模板与阈值编辑", exact=True)
        if expand_button.count():
            expand_button.click()
            page.wait_for_timeout(200)
        page.get_by_label("闭环模板与阈值 JSON").fill(json.dumps(payload, ensure_ascii=False))
        page.get_by_label("使用闭环模板", exact=True).check()
        page.get_by_role("button", name="保存闭环模板", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("闭环模板已保存")
        page.screenshot(path=str(OUT / "08-analysis-card-json-editor.png"), full_page=True)
        print("SHOT 08 analysis card with JSON editor filled")

        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".analysis-result")).to_be_visible(timeout=30000)
        expect(page.locator(".closed-loop-evidence")).to_contain_text("ngspice/analog", timeout=30000)
        page.screenshot(path=str(OUT / "09-analysis-result.png"), full_page=True)
        print("SHOT 09 analysis result")

        # G. optimization candidates
        optimization_card = page.locator(".power-card").filter(has_text="约束优化")
        optimization_card.get_by_label("候选 MPN", exact=True).fill("SELFREVIEW-CAP-150U")
        optimization_card.get_by_label("容量 F", exact=True).fill("0.00015")
        optimization_card.get_by_label("ESR Ω", exact=True).fill("0.002")
        optimization_card.get_by_label("ESL H", exact=True).fill("0.0000000008")
        optimization_card.get_by_label("耐压 V", exact=True).fill("10")
        optimization_card.get_by_label("容差 %", exact=True).fill("20")
        optimization_card.get_by_label("温度降额 %", exact=True).fill("10")
        optimization_card.get_by_label("偏压降额 %", exact=True).fill("20")
        optimization_card.get_by_label("候选制造条件", exact=True).fill("自评合成候选，非真实数据表")
        page.screenshot(path=str(OUT / "10-optimization-form-filled.png"), full_page=True)
        page.get_by_role("button", name="筛选候选", exact=True).click()
        expect(page.locator(".proposal").first).to_be_visible(timeout=45000)
        page.screenshot(path=str(OUT / "11-proposals.png"), full_page=True)
        print("SHOT 11 optimization proposals")

        # H. settings window
        page.get_by_role("button", name="打开设置", exact=True).click()
        settings = page.get_by_role("dialog", name="连接与设置")
        expect(settings).to_be_visible()
        page.wait_for_timeout(400)
        page.screenshot(path=str(OUT / "12-settings-dialog.png"), full_page=False)
        settings.get_by_role("button", name="关闭", exact=True).click()
        print("SHOT 12 settings dialog")

        # I. raw JSON view from summary bar
        page.get_by_role("button", name="查看原始电源图 JSON", exact=True).click()
        page.wait_for_timeout(300)
        page.screenshot(path=str(OUT / "13-raw-json.png"), full_page=True)
        print("SHOT 13 raw graph JSON view")

        # J. narrow screens
        for width, height, name in ((1440, 900, "14-narrow-1440"), (768, 1024, "15-narrow-768"), (390, 844, "16-narrow-390")):
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(250)
            overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
            page.screenshot(path=str(OUT / f"{name}.png"), full_page=True)
            print(f"SHOT {name} overflowX={overflow}")
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "390px overflow"
        assert not errors, errors
        print("PASS no runtime errors during observation")
        context.close()
        browser.close()


def main():
    if not (ROOT / "apps/server/dist/index.js").exists():
        raise SystemExit("Run npm run build first.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    temp_root = ROOT / ".tmp-build"
    temp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="frontend-selfreview-", dir=temp_root) as directory:
        env = os.environ.copy()
        ngspice = ROOT / ".harder-validation" / "engine-environment" / "ngspice" / "ngspice-47_64" / "Spice64" / "bin" / "ngspice_con.exe"
        env.update({"PORT": str(port), "DATA_DIR": directory, "TEMP": directory, "TMP": directory,
                    "MODEL_PROTOCOL": "openai", "OPENAI_API_KEY": "", "OPENAI_MODEL": "", "OPENAI_BASE_URL": "https://api.openai.com/v1"})
        if ngspice.exists():
            env["NGSPICE_PATH"] = str(ngspice)
        with open(Path(directory) / "server.log", "w", encoding="utf-8") as log:
            process = subprocess.Popen(["node", "apps/server/dist/index.js"], cwd=ROOT, env=env, stdout=log, stderr=log,
                                       creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            try:
                base_url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 30
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("server exited")
                    try:
                        with urllib.request.urlopen(base_url + "/api/health", timeout=1) as response:
                            if response.status == 200:
                                break
                    except OSError:
                        pass
                    if time.monotonic() > deadline:
                        raise RuntimeError("timeout")
                    time.sleep(0.1)
                observe(base_url)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


if __name__ == "__main__":
    main()
