"""Browser acceptance for Interactive Vector PCB/Schematic Studio, Cross-Probing, Dual-Layer Pour, and JLCPCB BOM/CPL export."""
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
EVIDENCE = ROOT / "docs" / "evidence" / "open-source-review-2026-12-07"


def post_json(url: str, payload: dict) -> dict:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def check(base_url: str):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    proj = post_json(f"{base_url}/api/projects", {"name": "EDA Studio 对标验收工程"})
    pid = proj["id"]
    post_json(
        f"{base_url}/api/projects/{pid}/schematic/generate",
        {
            "baseRevision": 0,
            "boardTitle": "StudioBoard",
            "syncToPower": True,
            "components": [
                {"refdes": "J1", "query": "XT30PW-M", "pinNets": {"1": "VIN_12V", "2": "GND"}},
                {"refdes": "U1", "query": "AMS1117-3.3", "lcsc": "C6186", "pinNets": {"1": "GND", "2": "VOUT_3V3", "3": "VIN_12V"}},
                {"refdes": "C1", "query": "22uF", "lcsc": "C45783", "pinNets": {"1": "VOUT_3V3", "2": "GND"}},
                {"refdes": "U2", "query": "STM32G030F6P6TR", "lcsc": "C529330", "pinNets": {"1": "VOUT_3V3", "2": "GND"}},
            ],
        },
    )

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 980}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))

        page.goto(base_url)
        page.wait_for_load_state("networkidle")

        # 1. Stage-aware Prompt Chips fill composer cleanly
        chip = page.locator(".composer-chip", has_text="同步 PCB+双面覆铜")
        expect(chip).to_be_visible()
        chip.click()
        expect(page.locator("#composer")).to_have_value(
            "请将当前原理图同步到 54x40mm PCB，开启自动布线与双面 GND 覆铜并检查 DRC。"
        )
        print("PASS: stage-aware prompt chips populate composer")

        # 2. Schematic wheel zoom + right-hand net/BOM inspector + cross-probing to PCB
        page.get_by_role("tab", name="原理图", exact=True).click()
        expect(page.locator(".schematic-inspector")).to_be_visible()
        expect(page.locator(".schematic-report-strip")).to_contain_text("100% 匹配")

        sch_canvas = page.locator(".schematic-view .drawing-canvas")
        sch_canvas.hover()
        page.mouse.wheel(0, -240)
        expect(page.get_by_role("button", name="重置缩放")).not_to_have_text("100%")
        page.screenshot(path=str(EVIDENCE / "01-schematic-inspector-and-zoom.png"), full_page=True)

        # Click net VOUT_3V3 in Schematic Inspector -> Cross-probes straight to PCB tab!
        page.locator(".sch-inspector-card", has_text="VOUT_3V3").click()
        expect(page.get_by_role("tab", name="PCB", exact=True)).to_have_attribute("aria-selected", "true")
        print("PASS: schematic wheel zoom and cross-probe jump to PCB")

        # 3. Trigger PCB sync + dual-layer GND pour from UI, verify vector SVG, layer toggles & net highlight
        page.get_by_role("button", name="同步原理图并自动排板").click()
        expect(page.locator(".pcb-vector-svg")).to_be_visible(timeout=15000)
        expect(page.locator(".pcb-telemetry-strip")).to_contain_text("GND(2层)")
        expect(page.locator(".layer-pill.clear-focus")).to_contain_text("网络 VOUT_3V3")

        # Toggle top tracks layer off & back on
        top_pill = page.locator(".layer-pill", has_text="顶层走线")
        expect(page.locator('g[data-layer="top"]')).to_have_count(1)
        top_pill.click()
        expect(page.locator('g[data-layer="top"]')).to_have_count(0)
        top_pill.click()
        expect(page.locator('g[data-layer="top"]')).to_have_count(1)

        # Wheel zoom on vector PCB canvas
        pcb_canvas = page.locator(".pcb-canvas")
        pcb_canvas.hover()
        page.mouse.wheel(0, -240)
        expect(page.get_by_role("button", name="重置 PCB 缩放")).not_to_have_text("100%")
        page.screenshot(path=str(EVIDENCE / "02-pcb-vector-layers-and-highlight.png"), full_page=True)
        print("PASS: interactive vector PCB canvas, dual-layer GND pour, layer toggles, and wheel zoom")

        # 4. Inspector BOM/CPL tab + one-click CSV download
        page.locator(".pcb-inspector-tabs button", has_text="BOM/贴片").click()
        expect(page.locator(".pcb-dfm-ok")).to_contain_text("JLCPCB 打样贴片数据齐套")
        expect(page.locator(".pcb-bom-list")).to_contain_text("C6186")
        page.screenshot(path=str(EVIDENCE / "03-pcb-jlcpcb-bom-cpl-panel.png"), full_page=True)

        with page.expect_download() as dl_info:
            page.get_by_role("button", name="一键导出嘉立创 BOM & CPL CSV").click()
        first_dl = dl_info.value
        csv_text = Path(first_dl.path()).read_text(encoding="utf-8-sig")
        assert ("Comment,Designator,Footprint,LCSC Part #" in csv_text) or ("Designator,Mid X,Mid Y,Layer,Rotation" in csv_text)
        print("PASS: JLCPCB BOM & CPL preview and CSV download")

        # 5. Live Engineering & DFM Issues Center
        page.get_by_role("tab", name="问题", exact=True).click()
        expect(page.get_by_role("heading", name="工程电气检查与量产齐套中心")).to_be_visible()
        expect(page.locator(".check-summary")).to_contain_text("可交付打样")
        page.screenshot(path=str(EVIDENCE / "04-live-dfm-issues-center.png"), full_page=True)
        print("PASS: live engineering & DFM issues center")

        # 6. 390px mobile responsive check
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.locator(".mobile-switch").get_by_role("button", name="需求对话").click()
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        assert not errors, errors
        print("PASS: 390px responsive layout with prompt chips and zero runtime errors")

        context.close()
        browser.close()


def main():
    if not (ROOT / "apps/web/dist/index.html").exists():
        raise SystemExit("Run npm run build before browser tests.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="harderagent-eda-studio-browser-") as directory:
        env = os.environ.copy()
        env.update({"PORT": str(port), "DATA_DIR": directory, "OPENAI_API_KEY": ""})
        with open(Path(directory) / "server.log", "w", encoding="utf-8") as log:
            proc = subprocess.Popen(
                ["node", "--import", "tsx", "tests/eda-studio-browser-server.ts"],
                cwd=ROOT,
                env=env,
                stdout=log,
                stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
            try:
                url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 30
                while True:
                    if proc.poll() is not None:
                        raise RuntimeError("EDA Studio test server exited early")
                    try:
                        with urllib.request.urlopen(url + "/api/health", timeout=1) as resp:
                            if resp.status == 200:
                                break
                    except OSError:
                        pass
                    if time.monotonic() > deadline:
                        raise RuntimeError("EDA Studio test server timed out")
                    time.sleep(0.1)
                check(url)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


if __name__ == "__main__":
    main()
