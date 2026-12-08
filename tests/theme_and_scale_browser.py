"""Browser acceptance for Antigravity-style Pure White / Pure Black / System / Daylight themes and auto/manual UI scaling."""
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.request
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs" / "evidence" / "theme-and-scale-2026-12-08"


def check(base_url: str):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        # 1. Start in dark OS scheme and verify 'system' tracks dark pure black
        context = browser.new_context(viewport={"width": 1440, "height": 900}, color_scheme="dark")
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))

        page.goto(base_url)
        page.wait_for_load_state("networkidle")

        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        bg_dark = page.evaluate("getComputedStyle(document.body).backgroundColor")
        assert bg_dark == "rgb(0, 0, 0)", f"expected pure black background, got {bg_dark}"
        fs_1440 = page.evaluate("parseFloat(getComputedStyle(document.documentElement).fontSize)")
        assert abs(fs_1440 - 16.0) < 0.2, f"expected 16px root at 1440x900, got {fs_1440}"

        # 2. Switch OS scheme to light -> 'system' reacts immediately to pure white
        page.emulate_media(color_scheme="light")
        page.wait_for_timeout(150)
        expect(page.locator("html")).to_have_attribute("data-theme", "light")
        bg_light = page.evaluate("getComputedStyle(document.body).backgroundColor")
        assert bg_light == "rgb(255, 255, 255)", f"expected pure white background, got {bg_light}"
        page.screenshot(path=str(EVIDENCE / "pure-white.png"), full_page=True)

        # 3. Click '纯黑' explicit override and reload to verify persistence
        page.get_by_role("button", name="纯黑主题", exact=True).click()
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        assert page.evaluate("getComputedStyle(document.body).backgroundColor") == "rgb(0, 0, 0)"
        page.reload(wait_until="networkidle")
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        page.screenshot(path=str(EVIDENCE / "pure-black.png"), full_page=True)

        # 4. Verify daylight button works cleanly
        page.get_by_role("button", name="随日出白天自动切换", exact=True).click()
        assert page.evaluate("document.documentElement.dataset.themeMode") == "daylight"

        # 5. Verify automatic font scaling across viewports
        page.get_by_role("button", name="纯白主题", exact=True).click()
        page.set_viewport_size({"width": 1280, "height": 760})
        page.wait_for_timeout(150)
        fs_1280 = page.evaluate("parseFloat(getComputedStyle(document.documentElement).fontSize)")
        assert abs(fs_1280 - 15.04) < 0.2, f"expected 94% (~15.04px) at 1280x760, got {fs_1280}"

        page.set_viewport_size({"width": 1024, "height": 680})
        page.wait_for_timeout(150)
        fs_1024 = page.evaluate("parseFloat(getComputedStyle(document.documentElement).fontSize)")
        assert abs(fs_1024 - 14.4) < 0.2, f"expected 90% (~14.4px) at 1024x680, got {fs_1024}"

        # 6. Manual size & split popover controls
        page.set_viewport_size({"width": 1440, "height": 900})
        page.get_by_role("button", name="界面尺寸与字号调节", exact=True).click()
        pop = page.get_by_role("dialog", name="界面显示与大小调控")
        expect(pop).to_be_visible()
        pop.get_by_role("button", name="紧凑 85%", exact=True).click()
        fs_85 = page.evaluate("parseFloat(getComputedStyle(document.documentElement).fontSize)")
        assert abs(fs_85 - 13.6) < 0.2, f"expected 85% (~13.6px), got {fs_85}"
        pop.get_by_role("button", name="75%", exact=True).click()
        expect(page.get_by_role("separator")).to_have_attribute("aria-valuenow", "75")
        page.screenshot(path=str(EVIDENCE / "scale-popover.png"), full_page=True)

        # Reset back to auto 100% and 54% before exit
        pop.get_by_role("button", name="自动", exact=True).click()
        assert abs(page.evaluate("parseFloat(getComputedStyle(document.documentElement).fontSize)") - 16.0) < 0.2
        pop.get_by_role("button", name="54%", exact=True).click()
        expect(page.get_by_role("separator")).to_have_attribute("aria-valuenow", "54")
        assert not errors, errors
        print("PASS: Pure White, Pure Black, System, Daylight, Auto UI Scale, and Split Controls verified")
        context.close()
        browser.close()


def main():
    if not (ROOT / "apps/server/dist/index.js").exists():
        raise SystemExit("Run npm run build first.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with tempfile.TemporaryDirectory(prefix="harderagent-theme-scale-") as directory:
        env = os.environ.copy()
        env.update({"PORT": str(port), "DATA_DIR": directory, "MODEL_PROTOCOL": "openai", "OPENAI_API_KEY": "", "OPENAI_MODEL": "", "OPENAI_BASE_URL": "https://api.openai.com/v1"})
        with open(Path(directory) / "server.log", "w", encoding="utf-8") as log:
            process = subprocess.Popen(["node", "apps/server/dist/index.js"], cwd=ROOT, env=env, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            try:
                base_url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 30
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("server exited")
                    try:
                        with urllib.request.urlopen(base_url + "/api/health", timeout=1) as resp:
                            if resp.status == 200:
                                break
                    except OSError:
                        pass
                    if time.monotonic() > deadline:
                        raise RuntimeError("server timeout")
                    time.sleep(0.1)
                check(base_url)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()


if __name__ == "__main__":
    main()
