"""Verify visible streaming before completion and replay/cancellation with isolated SSE fixtures."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import research_browser

EVIDENCE = Path(__file__).resolve().parents[1] / "docs/evidence"


def check(base_url):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1500, "height": 1000})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(base_url, wait_until="networkidle")
        page.locator(".topbar-actions").get_by_role("button", name="新建工程", exact=True).click()
        dialog = page.get_by_role("dialog", name="新建硬件工程")
        dialog.get_by_label("工程名称", exact=True).fill("流式显示隔离验收")
        dialog.get_by_role("button", name="建立工程", exact=True).click()
        expect(dialog).not_to_be_visible()
        project_id = page.request.get(base_url + "/api/projects").json()[0]["id"]

        page.get_by_label("需求消息", exact=True).fill("流式显示测试：解释一下")
        page.get_by_role("button", name="发送需求", exact=True).click()
        draft = page.get_by_label("流式回复", exact=True)
        expect(draft).to_contain_text("第一段已经到达。", timeout=2000)
        detail = page.request.get(base_url + f"/api/projects/{project_id}").json()
        assert detail["runs"][0]["status"] == "running"
        assert len(detail["messages"]) == 1
        print("PASS: first streamed text is visible while upstream response is open and no final message exists")

        page.reload(wait_until="domcontentloaded")
        expect(draft.locator(".message-content")).to_have_text("第一段已经到达。", timeout=2000)
        expect(page.locator(".message.assistant:not(.streaming-message) .message-content")).to_have_text("第一段已经到达。第二段完成了流式回复。", timeout=6000)
        expect(draft).not_to_be_visible()
        print("PASS: refresh replays partial text once; completion replaces it with one saved reply")

        page.get_by_label("需求消息", exact=True).fill("流式显示测试：取消这一轮")
        page.get_by_role("button", name="发送需求", exact=True).click()
        expect(draft).to_contain_text("第一段已经到达。", timeout=2000)
        page.get_by_role("button", name="取消运行", exact=True).click()
        expect(page.locator(".run-card .run-status")).to_have_text("已取消")
        expect(draft).to_contain_text("未完成的回复")
        detail = page.request.get(base_url + f"/api/projects/{project_id}").json()
        assert len([message for message in detail["messages"] if message["role"] == "assistant"]) == 1
        assert detail["project"]["revision"] == 0
        EVIDENCE.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(EVIDENCE / "STREAMING_REPLY.png"), full_page=True)
        assert not errors, errors
        print("PASS: cancelling an open stream preserves raw input and cannot save a partial final answer")
        browser.close()


def main():
    research_browser.check = check
    research_browser.main()


if __name__ == "__main__":
    main()
