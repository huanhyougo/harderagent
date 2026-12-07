"""Frontend self-review regression for the Harder Power workbench.

Behavioral assertions for the 2026-12-05 fixes, on top of the same isolated
fixture workflow as tests/power_browser.py. No credentials, no live EDA host,
no real measurement instrument.
"""
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright, expect

import power_browser

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = Path(os.environ.get("FRONTEND_REVIEW_EVIDENCE", ROOT / "docs" / "evidence" / "frontend-review-2026-12-05"))


def request_json(base_url, method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def visibility_ratio(page, selector):
    """Fraction (0..1) of an element that currently intersects the viewport."""
    return page.evaluate(
        """selector => {
            const el = document.querySelector(selector);
            if (!el) return -1;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return 0;
            const vw = innerWidth, vh = innerHeight;
            const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
            const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
            return (ix * iy) / (r.width * r.height);
        }""", selector)


def run_checks(base_url):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: (errors.append(str(error)), print("PAGE_ERROR", str(error))))

        # Scenario card widths: long capability reasons must wrap inside cards at all widths.
        page.goto(base_url, wait_until="domcontentloaded")
        page.wait_for_timeout(1000)
        project, design = power_browser.setup(base_url)
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(1200)
        page.locator(".project-title").click()
        page.locator(".project-option").filter(has_text=project["name"]).first.click()
        page.wait_for_timeout(600)
        page.get_by_role("tab", name="电源树", exact=True).click()
        expect(page.locator(".power-summary-bar")).to_contain_text("4 级")
        page.wait_for_timeout(400)

        # F1: collapsed advanced editor states real per-engine capabilities, not a blanket claim.
        collapsed = page.locator(".closed-loop-collapsed")
        expect(collapsed).to_be_visible()
        ngspice_analog = collapsed.locator(".engine-chip", has_text="ngspice/analog")
        expect(ngspice_analog).to_be_visible()
        matlab_chip = collapsed.locator(".engine-chip", has_text="matlab")
        if matlab_chip.count():
            expect(matlab_chip.first).to_contain_text("支持")
        # The current combination's reason text is fully reachable (wraps, not clipped).
        expect(collapsed.locator(".closed-loop-reason")).to_be_visible()
        clipped = page.evaluate(
            """() => {
                const el = document.querySelector('.closed-loop-collapsed .closed-loop-reason');
                if (!el) return -1;
                return el.scrollWidth - el.clientWidth;
            }""")
        assert clipped <= 1, f"capability reason is clipped by {clipped}px in collapsed summary"
        page.screenshot(path=str(EVIDENCE / "review-01-collapsed-capabilities.png"), full_page=True)
        print("PASS: collapsed editor lists real ngspice/matlab capability states with full reason text")

        # F2: JSON editor remains reachable behind the explicit expand control and stays editable.
        page.get_by_role("button", name="展开模板与阈值编辑", exact=True).click()
        editor = page.get_by_label("闭环模板与阈值 JSON")
        expect(editor).to_be_visible()
        expect(page.get_by_label("使用闭环模板", exact=True)).to_be_visible()
        editor.fill('{"template": {"demo": 1}, "limits": {"source": {"minVoltageV": 10, "maxStartupCurrentA": 5, "maxSteadyCurrentA": 5}}}')
        expect(editor).to_have_value('{"template": {"demo": 1}, "limits": {"source": {"minVoltageV": 10, "maxStartupCurrentA": 5, "maxSteadyCurrentA": 5}}}')
        print("PASS: advanced JSON editor expands and accepts input")

        # Build load profiles and scenarios first (same order as power_browser),
        # then restore a valid closed-loop template and run the analysis.
        page.get_by_role("button", name="负载配置", exact=True).click()
        first_profile_setup = page.locator(".power-profile").first
        first_profile_setup.get_by_label("起点 s", exact=True).fill("0.012")
        first_profile_setup.get_by_label("终点 s", exact=True).fill("0.014")
        page.get_by_role("button", name="生成三种场景", exact=True).click()
        expect(page.locator(".power-scenario-tabs button")).to_have_count(3)
        page.locator(".power-scenario-form").get_by_label("时长 s", exact=True).fill("0.02")
        page.get_by_role("button", name="保存负载与场景", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("场景已保存", timeout=15000)
        latest = request_json(base_url, "GET", f"/api/projects/{project['id']}/power")
        payload = power_browser.closed_loop_payload(latest["design"])
        editor = page.get_by_label("闭环模板与阈值 JSON")
        editor.fill(json.dumps(payload, ensure_ascii=False))
        page.get_by_label("使用闭环模板", exact=True).check()
        page.get_by_role("button", name="保存闭环模板", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("闭环模板已保存")
        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".analysis-result")).to_be_visible(timeout=30000)
        expect(page.locator(".closed-loop-evidence")).to_contain_text("ngspice/analog", timeout=30000)
        print("PASS: closed-loop analysis still runs after the editor was collapsed by default")

        # F3: sticky in-workspace error feedback. Trigger a blocked action first,
        # then scroll the workspace to the very bottom and only then assert the
        # inline message is truly on screen (fill/scroll_into_view would otherwise
        # scroll the viewport back to the node and fake "visibility").
        body = page.locator(".workspace-body")
        # Blocked action: make scenarios dirty, then try to edit a stage field -> error, no mutation.
        profile_count_before = page.locator(".power-profile").count()
        first_profile = page.locator(".power-profile").first
        first_profile.get_by_label("起点 s", exact=True).fill("0.011")
        stage_u2 = page.locator(".power-stage-list button").filter(has_text="U2")
        stage_u2.scroll_into_view_if_needed()
        stage_u2.click()
        page.get_by_label("效率", exact=True).fill("0.92")
        feedback = page.locator(".power-feedback.error")
        expect(feedback).to_be_visible()
        expect(feedback).to_contain_text("未保存的负载/场景")
        expect(page.locator(".power-profile")).to_have_count(profile_count_before)
        # Now scroll to the bottom and re-check on-screen visibility of the strip.
        body.evaluate("el => el.scrollTop = el.scrollHeight")
        page.wait_for_timeout(300)
        assert body.evaluate("el => el.scrollTop > 100"), "workspace did not scroll to the bottom"
        assert visibility_ratio(page, ".power-feedback.error") > 0.9, "sticky error is not on screen with the workspace scrolled to the bottom"
        # Success semantics: no stale global banner duplicate from this Power error,
        # the strip is dismissible, and a successful save clears it.
        assert page.locator(".error-banner").count() == 0, "Power error was duplicated into the global banner"
        page.screenshot(path=str(EVIDENCE / "review-02-error-at-bottom.png"))
        print("PASS: error feedback is visible on screen even with the workspace scrolled to the bottom")

        # Dismissible; and a successful action clears the stale inline error.
        page.locator(".power-feedback.error").get_by_role("button", name="关闭错误提示").click()
        expect(page.locator(".power-feedback.error")).to_have_count(0)
        # trigger the same error again, then succeed to prove success clears it
        page.get_by_label("效率", exact=True).fill("0.93")
        expect(feedback).to_be_visible()
        page.get_by_role("button", name="保存负载与场景", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("场景已保存", timeout=15000)
        expect(page.locator(".power-feedback.error")).to_have_count(0)
        assert page.locator(".error-banner").count() == 0, "stale global error remained after a successful retry"
        print("PASS: inline error is dismissible, a successful save clears it, and neither channel leaves stale errors")

        # F4: keyboard selection. A rail responds to Enter AND Space (assert the
        # selected detail actually changes), unknown SVG nodes likewise.
        detail_title = page.locator(".power-detail-card h4, .power-detail-card .power-detail-empty")
        stage_u2.scroll_into_view_if_needed()
        stage_u2.click()
        rail_node = page.locator(".power-node").first  # first rail lane
        rail_name = rail_node.get_attribute("aria-label")
        rail_node.scroll_into_view_if_needed()
        rail_node.focus()
        page.keyboard.press("Enter")
        expect(page.locator(".power-detail-card")).to_contain_text(rail_name.replace("电源轨 ", ""))
        stage_u2.click()
        rail_node.scroll_into_view_if_needed()
        rail_node.focus()
        page.keyboard.press(" ")
        expect(page.locator(".power-detail-card")).to_contain_text(rail_name.replace("电源轨 ", ""))
        print("PASS: rail node is selectable with both Enter and Space (detail shows the rail)")

        unknown_node = page.locator('g[aria-label^="未知项"]')
        assert unknown_node.count() >= 1, "fixture should provide unknown items in the SVG"
        unknown_node.first.scroll_into_view_if_needed()
        unknown_detail = page.locator(".power-detail-card")
        unknown_node.first.focus()
        page.keyboard.press("Enter")
        expect(unknown_detail).to_contain_text("未知项")
        expect(unknown_detail).to_contain_text("阻塞验证")
        stage_u2.click()
        unknown_node.first.scroll_into_view_if_needed()
        unknown_node.first.focus()
        page.keyboard.press(" ")
        expect(unknown_detail).to_contain_text("未知项")
        expect(unknown_detail).to_contain_text("打开关联节点修正事实")
        print("PASS: unknown SVG node is selectable with both Enter and Space (detail shows the unknown record)")

        # The scenario save above invalidated the previous analysis, so re-run it first.
        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".analysis-result")).to_be_visible(timeout=30000)
        expect(page.locator(".closed-loop-evidence")).to_contain_text("ngspice/analog", timeout=30000)

        # F5: run the known rejected-candidate workflow (same inputs as power_browser:
        # inrush over the startup-current limit), then require a real proposal card.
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
        page.get_by_role("button", name="筛选候选", exact=True).click()
        expect(page.locator(".proposal").first).to_be_visible(timeout=60000)

        # This fixture is known to reject the candidate (startup current over the
        # source limit, exactly like power_browser). Assert the rejected card itself:
        # rejection status, violation reasons, closed-loop comparison, no apply
        # button — and capture the card on screen (not just "somewhere in the DOM").
        proposals = page.locator(".proposal")
        rejected = page.locator(".proposal.rejected")
        expect(rejected.first).to_be_visible(timeout=30000)
        card = rejected.first
        card.scroll_into_view_if_needed()
        page.wait_for_timeout(200)
        assert visibility_ratio(page, ".proposal.rejected") > 0.5, "rejected proposal card is not on screen"
        expect(card).to_contain_text("已拒绝")
        expect(card).to_contain_text("闭环比较")
        expect(card.get_by_role("button", name="应用到设计副本并复验")).to_have_count(0)
        reasons = card.locator(".power-warning")
        assert reasons.count() >= 1, "rejected proposal lost its violation reasons"
        page.screenshot(path=str(EVIDENCE / "review-03-rejected-proposal.png"))
        print("PASS: rejected proposal card visible on screen with reasons, closed-loop comparison and no apply button")

        # The heading/action row must not squash the 筛选候选 button into a vertical
        # character stack: buttons keep nowrap text and the heading wraps as a whole.
        heading_buttons = page.evaluate(
            """() => {
                const card = [...document.querySelectorAll('.power-card')].find(c => c.textContent.includes('约束优化'));
                const heading = card.querySelector('.power-card-heading');
                const btn = [...heading.querySelectorAll('button')].find(b => b.textContent.includes('筛选候选'));
                const r = btn.getBoundingClientRect();
                return { w: Math.round(r.width), h: Math.round(r.height), headingH: Math.round(heading.getBoundingClientRect().height) };
            }""")
        assert heading_buttons["h"] < 3 * heading_buttons["w"], "筛选候选 button appears stacked vertically"
        print(f"PASS: heading action row stays horizontal (button {heading_buttons['w']}x{heading_buttons['h']}px)")

        # F5b (Priority 6): applicable proposal -> apply -> post-apply UI state -> undo regression.
        page.get_by_label("使用闭环模板", exact=True).uncheck()
        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".closed-loop-evidence")).to_have_count(0, timeout=15000)
        expect(page.get_by_role("button", name="筛选候选", exact=True)).to_be_enabled(timeout=15000)
        optimization_card.get_by_label("候选 MPN", exact=True).fill("SELFREVIEW-APPLY-150U")
        optimization_card.get_by_label("容量 F", exact=True).fill("0.00015")
        optimization_card.get_by_label("ESR Ω", exact=True).fill("0.002")
        optimization_card.get_by_label("ESL H", exact=True).fill("0.0000000008")
        optimization_card.get_by_label("耐压 V", exact=True).fill("10")
        optimization_card.get_by_label("容差 %", exact=True).fill("20")
        optimization_card.get_by_label("温度降额 %", exact=True).fill("10")
        optimization_card.get_by_label("偏压降额 %", exact=True).fill("20")
        optimization_card.get_by_label("候选制造条件", exact=True).fill("自评可应用候选回归测试")
        page.get_by_role("button", name="筛选候选", exact=True).click()
        applicable_card = page.locator(".proposal.applicable").first
        expect(applicable_card).to_be_visible(timeout=20000)
        expect(applicable_card).to_contain_text("可应用")
        apply_btn = applicable_card.get_by_role("button", name="应用到设计副本并复验", exact=True)
        expect(apply_btn).to_be_visible()
        apply_btn.click()
        expect(page.locator(".power-notice")).to_contain_text("候选已应用到设计副本", timeout=15000)
        undo_btn = page.get_by_role("button", name="撤回最近一次本应用变更", exact=True)
        expect(undo_btn).to_be_visible()
        page.screenshot(path=str(EVIDENCE / "review-03b-applied-proposal.png"))
        undo_btn.click()
        expect(page.locator(".power-notice")).to_contain_text("已撤回本应用变更", timeout=15000)
        expect(undo_btn).to_have_count(0)
        print("PASS: applicable proposal applies to design copy, updates post-apply UI state, and undoes cleanly")

        # F6: long text wraps inside cards and the optimize button keeps a sane
        # aspect ratio at 1440 / 768 / 390, in both the default and expanded split.
        for split_label, expand in (("default-split", False), ("expanded-split", True)):
            if expand:
                expand_btn = page.get_by_role("button", name="展开电源树", exact=True)
                if expand_btn.count():
                    expand_btn.click()
                    page.wait_for_timeout(400)
            for width, height, name in ((1440, 900, "review-04-1440"), (768, 1024, "review-05-768"), (390, 844, "review-06-390")):
                page.set_viewport_size({"width": width, "height": height})
                page.wait_for_timeout(300)
                mobile_switch = page.locator(".mobile-switch")
                if mobile_switch.is_visible():
                    mobile_switch.get_by_role("button", name="设计工作区").click()
                    page.wait_for_timeout(300)
                assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), f"page overflow at {width}"
                clipped = page.evaluate(
                    """() => {
                        let worst = 0, where = '';
                        document.querySelectorAll('.power-workspace .engine-chip small, .power-workspace .quiet-label, .power-workspace .power-unknown-chip').forEach(el => {
                            const over = el.scrollWidth - el.clientWidth;
                            if (over > worst) { worst = over; where = el.className; }
                        });
                        return {worst, where};
                    }""")
                assert clipped["worst"] <= 1, f"at {width}px a long label is clipped by {clipped['worst']}px ({clipped['where']})"
                button_ratio = page.evaluate(
                    """() => {
                        const card = [...document.querySelectorAll('.power-card')].find(c => c.textContent.includes('约束优化'));
                        if (!card) return null;
                        const btn = [...card.querySelectorAll('.power-card-heading button')].find(b => b.textContent.includes('筛选候选'));
                        const r = btn.getBoundingClientRect();
                        return { w: Math.round(r.width), h: Math.round(r.height) };
                    }""")
                assert button_ratio and button_ratio["h"] < 3 * button_ratio["w"], f"at {width}px {split_label} the 筛选候选 button is stacked ({button_ratio})"
                page.screenshot(path=str(EVIDENCE / f"{name}-{split_label}.png"), full_page=True)
                print(f"PASS: {width}px {split_label}: no page overflow, no clipped long labels, action button stays horizontal")

        assert not errors, errors
        print("PASS: frontend review regression completed with no runtime errors")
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
    with tempfile.TemporaryDirectory(prefix="frontend-review-", dir=temp_root) as directory:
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
