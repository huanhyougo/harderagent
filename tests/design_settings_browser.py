"""User design rules, snapshots, one-action baseline and paired exports with isolated fixtures."""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import research_browser

EVIDENCE = Path(__file__).resolve().parents[1] / "docs/evidence"


def check(base_url):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1600, "height": 1000})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base_url)
        page.wait_for_load_state("networkidle")

        def create(name, content=""):
            page.locator(".topbar-actions").get_by_role("button", name="新建工程", exact=True).click()
            dialog = page.get_by_role("dialog", name="新建硬件工程")
            dialog.get_by_label("工程名称", exact=True).fill(name)
            dialog.get_by_label("初始需求", exact=False).fill(content)
            dialog.get_by_role("button", name="建立工程", exact=True).click()
            expect(dialog).not_to_be_visible()

        def settings():
            page.get_by_role("button", name="打开设置", exact=True).click()
            dialog = page.get_by_role("dialog", name="连接与设置")
            expect(dialog.get_by_role("heading", name="设计偏好与附加约束")).to_be_visible()
            return dialog, dialog.get_by_role("region", name="设计偏好与附加约束")

        connection = page.request.get(base_url + "/api/settings").json()
        create("保留旧工程规则")
        old_id = page.request.get(base_url + "/api/projects").json()[0]["id"]
        dialog, editor = settings()
        editor.get_by_role("button", name="新增规则", exact=True).click()
        editor.get_by_label("附加约束 1", exact=True).fill("阻容优先 0603")
        before = dialog.bounding_box()
        header = dialog.locator(".dialog-header").bounding_box()
        page.mouse.move(header["x"] + 180, header["y"] + 25)
        page.mouse.down()
        page.mouse.move(header["x"], header["y"] + 61, steps=8)
        page.mouse.up()
        moved = dialog.bounding_box()
        assert moved["x"] < before["x"] - 100 and moved["y"] > before["y"] + 20
        handle = dialog.get_by_role("button", name="调整设置窗口大小", exact=True).bounding_box()
        page.mouse.move(handle["x"] + 12, handle["y"] + 12)
        page.mouse.down()
        page.mouse.move(handle["x"] + 112, handle["y"] - 88, steps=8)
        page.mouse.up()
        resized = dialog.bounding_box()
        assert resized["width"] > moved["width"] + 70 and resized["height"] < moved["height"] - 70
        dialog.get_by_role("button", name="最大化设置窗口", exact=True).click()
        full = dialog.bounding_box()
        assert full["x"] == 16 and full["width"] == 1568
        expect(editor.get_by_label("附加约束 1", exact=True)).to_have_value("阻容优先 0603")
        dialog.get_by_role("button", name="还原设置窗口", exact=True).click()
        restored = dialog.bounding_box()
        assert abs(restored["width"] - resized["width"]) < 1 and abs(restored["x"] - resized["x"]) < 1
        dialog.locator(".dialog-header").focus()
        page.keyboard.press("ArrowRight")
        assert dialog.bounding_box()["x"] >= restored["x"] + 7
        print("PASS: title dragging, pointer resizing, keyboard movement and maximize/restore retain form drafts")
        editor.get_by_role("button", name="保存设计规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("作为新工程默认")
        assert page.request.get(base_url + "/api/settings").json() == connection
        assert page.request.get(base_url + f"/api/projects/{old_id}/requirements").json()["constraintSnapshot"]["constraints"] == []
        editor.get_by_role("button", name="应用到当前工程", exact=True).click()
        expect(editor.locator(".design-rule-preview")).to_contain_text("阻容优先 0603")
        editor.get_by_role("button", name="确认应用这些规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("已应用到当前工程")
        expect(page.locator(".revision-tag")).to_have_text("R01")
        editor.get_by_label("附加约束 1", exact=True).fill("阻容优先 0805")
        editor.get_by_role("button", name="保存设计规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("作为新工程默认")
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(EVIDENCE / "DESIGN_RULES_DESKTOP.png"), full_page=True)
        dialog.get_by_role("button", name="关闭", exact=True).click()
        print("PASS: independent design rule save, explicit apply preview and unchanged model settings")

        create("新工程使用新规则", "用户指定 STM32G474RET6，3.3 V，I²C 温度采集，UART 输出。")
        expect(page.locator(".research-progress")).to_contain_text("提案 5/5", timeout=15000)
        new_id = page.request.get(base_url + "/api/projects").json()[0]["id"]
        old = page.request.get(base_url + f"/api/projects/{old_id}/requirements").json()
        new = page.request.get(base_url + f"/api/projects/{new_id}/requirements").json()
        assert old["constraintSnapshot"]["constraints"][0]["text"] == "阻容优先 0603"
        assert new["constraintSnapshot"]["constraints"][0]["text"] == "阻容优先 0805"
        page.reload(wait_until="networkidle")
        page.get_by_role("tab", name="方案", exact=True).click()
        for title in ["主控最小系统", "温度采集", "辅助供电", "串口接口", "连接器"]:
            page.locator(".module-nav").get_by_role("button").filter(has_text=title).click()
            page.get_by_role("button", name="选用此候选", exact=True).first.click()
            expect(page.get_by_role("button", name="已选用 · 等待集中确认")).to_be_visible()
        page.get_by_role("button", name="集中确认选型", exact=True).click()
        page.get_by_label("辅助供电模块输入是多少？", exact=False).fill("5 V")
        page.get_by_label("温度范围是多少？", exact=False).fill("0–50℃")
        page.get_by_role("button", name="确认本修订的选型与答案", exact=True).click()
        expect(page.get_by_label("设计确认状态")).to_contain_text("需求：已确认")
        expect(page.get_by_label("设计确认状态")).to_contain_text("选型：已确认")
        expect(page.get_by_label("设计确认状态")).to_contain_text("暂不能生成原理图")
        print("PASS: old/new project rule snapshots persist; one confirmation creates baseline with drawing blocked")

        page.get_by_role("tab", name="文件", exact=True).click()
        with page.expect_response("**/design-exports") as response:
            page.get_by_role("button", name="导出设计摘要 JSON / Markdown", exact=True).click()
        bundle = response.value.json()
        expect(page.locator(".artifact-list .artifact")).to_have_count(2)
        exported = []
        for artifact in bundle["artifacts"]:
            exported.append(page.request.get(base_url + f"/api/projects/{new_id}/artifacts/{artifact['id']}").text())
        assert json.loads(exported[0])["exportSnapshotId"] in exported[1]
        assert "绘图条件满足：否" in exported[1]
        print("PASS: JSON and Markdown artifacts share a snapshot and retain concrete blockers")

        dialog, editor = settings()
        editor.get_by_label("启用规则 1", exact=True).uncheck()
        editor.get_by_role("button", name="保存设计规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("作为新工程默认")
        editor.get_by_role("button", name="应用到当前工程", exact=True).click()
        editor.get_by_role("button", name="确认应用这些规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("已应用到当前工程")
        expect(page.locator(".revision-tag")).to_have_text("R02")
        ledger = page.request.get(base_url + f"/api/projects/{new_id}/requirements").json()
        assert ledger["baseline"] is None and ledger["constraintSnapshot"]["constraints"] == []
        editor.get_by_role("button", name="删除规则 1", exact=True).click()
        editor.get_by_role("button", name="保存设计规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("作为新工程默认")
        editor.get_by_role("button", name="新增规则", exact=True).click()
        editor.get_by_label("附加约束 1", exact=True).fill("板宽不得超过 30 mm")
        editor.get_by_label("规则强度 1", exact=True).select_option("required")
        editor.get_by_role("button", name="保存设计规则", exact=True).click()
        expect(editor.get_by_role("status")).to_contain_text("作为新工程默认")
        page.set_viewport_size({"width": 390, "height": 844})
        editor.scroll_into_view_if_needed()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        mobile = dialog.bounding_box()
        assert mobile["x"] >= 0 and mobile["x"] + mobile["width"] <= 390
        expect(dialog.get_by_role("button", name="最大化设置窗口", exact=True)).to_have_count(0)
        page.screenshot(path=str(EVIDENCE / "DESIGN_RULES_MOBILE.png"), full_page=True)
        assert not errors, errors
        print("PASS: disable/delete/edit/strength controls, revision invalidation and 390px layout")
        browser.close()


def main():
    research_browser.check = check
    research_browser.main()


if __name__ == "__main__":
    main()
