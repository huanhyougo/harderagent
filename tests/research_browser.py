"""P2 UI acceptance with explicitly labelled model/library fixtures and isolated DB."""
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs/evidence"


def check(base_url):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1680, "height": 1050}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base_url)
        page.wait_for_load_state("networkidle")
        page.locator(".topbar-actions").get_by_role("button", name="新建工程", exact=True).click()
        dialog = page.get_by_role("dialog", name="新建硬件工程")
        dialog.get_by_label("工程名称").fill("模块选型浏览器验收 · 测试替身")
        dialog.get_by_label("初始需求").fill("用户指定 STM32G474RET6，3.3 V，I2C 温度采集，UART 输出，保留 SWD。")
        dialog.get_by_role("button", name="建立工程", exact=True).click()
        expect(page.locator(".run-status")).to_have_text("已完成")
        page.get_by_role("tab", name="方案", exact=True).click()
        expect(page.locator(".research-activity")).to_be_visible()
        expect(page.locator(".activity-task")).to_have_count(5)
        expect(page.locator(".research-progress")).to_contain_text("提案 5/5", timeout=10000)
        expect(page.locator(".fixture-banner")).to_contain_text("测试替身")
        expect(page.get_by_role("img", name="系统模块关系图")).to_be_visible()
        page.get_by_role("button", name="展开方案工作区").click()
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(EVIDENCE / "P2_SYSTEM_OVERVIEW.png"), full_page=True)
        page.locator(".system-graph").screenshot(path=str(EVIDENCE / "P2_SYSTEM_GRAPH.png"))
        print("PASS: chat automatically dispatches five research tasks; graph, overview and explicit fixture label")

        page.get_by_role("button", name="查看主控最小系统候选").click()
        expect(page.locator(".candidate-card")).to_have_count(2)
        expect(page.locator(".candidate-grid")).to_contain_text("STM32G474RET6")
        expect(page.locator(".candidate-grid")).to_contain_text("STM32G474RBT6")
        expect(page.get_by_role("button", name="与锁定型号不一致")).to_be_disabled()
        expect(page.locator(".candidate-grid")).to_contain_text("库参数")
        expect(page.locator(".candidate-grid")).to_contain_text("封装映射")
        page.get_by_role("button", name="选用此候选", exact=True).click()
        expect(page.get_by_role("button", name="已选用 · 等待集中确认")).to_be_visible()
        page.screenshot(path=str(EVIDENCE / "P2_CANDIDATE_COMPARISON.png"), full_page=True)
        print("PASS: candidate comparison, locked MPN, selection and evidence states")

        for title in ["温度采集", "辅助供电", "串口接口", "连接器"]:
            page.locator(".module-nav").get_by_role("button").filter(has_text=title).click()
            page.get_by_role("button", name="选用此候选", exact=True).first.click()
            expect(page.get_by_role("button", name="已选用 · 等待集中确认")).to_be_visible()
        page.get_by_role("button", name="集中确认选型", exact=True).click()
        page.get_by_label("辅助供电模块输入是多少？", exact=False).fill("12 V")
        page.get_by_label("温度范围是多少？", exact=False).fill("0–50℃")
        page.get_by_role("button", name="确认本修订的选型与答案", exact=True).click()
        expect(page.get_by_role("alert")).to_contain_text("12 V 超出当前候选供电范围 2–5.5 V")
        expect(page.locator(".selection-confirm .conflict")).to_contain_text("12 V")
        expect(page.locator(".research-title")).to_contain_text("提案待确认")
        page.get_by_label("辅助供电模块输入是多少？", exact=False).fill("5 V")
        page.get_by_role("button", name="确认本修订的选型与答案", exact=True).click()
        expect(page.locator(".research-title")).to_contain_text("已确认 5/5")
        expect(page.locator(".research-progress")).to_contain_text("可绘图 0")
        print("PASS: unsafe input is rejected and shown; corrected confirmation remains distinct from drawing readiness")

        page.get_by_role("tab", name="器件", exact=True).click()
        page.get_by_label("查找器件型号").fill("STM32G474")
        page.get_by_role("button", name="查找", exact=True).click()
        expect(page.locator(".search-notice")).to_contain_text("实际找到 2 个库器件")
        expect(page.locator(".candidate-card")).to_have_count(2)
        expect(page.locator(".manual-result-note")).to_have_count(2)
        print("PASS: manual library search yields real tool results without implicit confirmation")

        page.reload(wait_until="domcontentloaded")
        page.get_by_role("tab", name="方案", exact=True).click()
        expect(page.locator(".research-title")).to_contain_text("已确认 5/5")
        expect(page.locator(".revision-tag")).to_have_text("R01")
        page.get_by_label("需求消息").fill("新增要求：温度量程发生变化，重新检查受影响模块。")
        page.get_by_role("button", name="发送需求").click()
        expect(page.locator(".revision-tag")).to_have_text("R02", timeout=10000)
        expect(page.locator(".research-progress")).to_contain_text("提案 5/5", timeout=10000)
        expect(page.locator(".research-title")).to_contain_text("提案待确认")
        expect(page.get_by_role("button", name="集中确认选型")).to_be_disabled()
        print("PASS: reload keeps proposals; new requirements invalidate confirmations and automatically dispatch a new batch")

        page.set_viewport_size({"width": 390, "height": 844})
        page.locator(".mobile-switch").get_by_role("button", name="设计工作区").click()
        page.locator(".module-nav").get_by_role("button").filter(has_text="主控最小系统").click()
        expect(page.locator(".candidate-card")).to_have_count(2)
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.screenshot(path=str(EVIDENCE / "P2_CANDIDATES_MOBILE.png"), full_page=True)
        assert not errors, errors
        print("PASS: mobile candidate comparisons, no overflow or browser runtime errors")
        context.close()
        browser.close()


def main():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="harderagent-research-browser-") as directory:
        env = os.environ.copy()
        env.update({"PORT": str(port), "DATA_DIR": directory, "OPENAI_API_KEY": ""})
        with open(Path(directory) / "server.log", "w", encoding="utf8") as log:
            proc = subprocess.Popen(["node", "--import", "tsx", "tests/research-browser-server.ts"], cwd=ROOT, env=env, stdout=log, stderr=log,
                                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            try:
                url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 30
                while True:
                    if proc.poll() is not None:
                        raise RuntimeError("Research test server exited")
                    try:
                        with urllib.request.urlopen(url + "/api/health", timeout=1) as response:
                            if response.status == 200: break
                    except OSError: pass
                    if time.monotonic() > deadline: raise RuntimeError("Research test server timed out")
                    time.sleep(.1)
                check(url)
            finally:
                proc.terminate()
                try: proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


if __name__ == "__main__": main()
