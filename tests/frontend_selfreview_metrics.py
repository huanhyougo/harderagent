"""Extract measurable layout evidence from the as-is UI (reviewer's eyes).

Outputs a JSON report at docs/evidence/frontend-review-2026-12-05/before-metrics.json.
Purely observational: it writes no state and clicks nothing that mutates.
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
OUT = ROOT / "docs" / "evidence" / "frontend-review-2026-12-05"
METRICS_PATH = OUT / ("after-metrics.json" if os.environ.get("SELFREVIEW_PHASE") == "after" else "before-metrics.json")


def request_json(base_url, method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


MEASURE = r"""
() => {
  const out = {};
  const px = (el, prop) => parseFloat(getComputedStyle(el)[prop]);
  const vp = { w: innerWidth, h: innerHeight, dw: document.documentElement.scrollWidth, dh: document.documentElement.scrollHeight };
  out.viewport = vp;
  // workspace scroll containers in power view
  const ws = document.querySelector('.power-workspace');
  if (ws) {
    const r = ws.getBoundingClientRect();
    out.powerWorkspace = { rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      scroll: { canScrollY: ws.scrollHeight > ws.clientHeight, scrollHeight: ws.scrollHeight, clientHeight: ws.clientHeight } };
    const parent = ws.parentElement;
    out.powerWorkspace.parent = { cls: parent.className, overflow: getComputedStyle(parent).overflow, clientH: parent.clientHeight, scrollH: parent.scrollHeight };
  }
  // font sizes across the power panel
  const sizes = {};
  const targets = out.clickTargets = [];
  document.querySelectorAll('.power-workspace *').forEach(el => {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return;
    const cs = getComputedStyle(el);
    if (el instanceof HTMLElement) {
      const fs = cs.fontSize; sizes[fs] = (sizes[fs] || 0) + 1;
    }
    const role = el.getAttribute?.('role');
    const tag = el.tagName.toLowerCase();
    if (role === 'button' || tag === 'button') {
      const r = el.getBoundingClientRect();
      if (r.width > 2 && r.height > 2 && targets.length < 400) {
        const clickable = targets.length;
        targets.push({ text: (el.textContent || '').trim().slice(0, 26) || el.getAttribute('aria-label') || '?', tag,
          w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y),
          inViewportX: r.x >= 0 && r.right <= innerWidth, inViewportY: r.y >= 0 && r.bottom <= innerHeight });
      }
    }
  });
  out.fontSizes = sizes;
  // specific probes
  const probe = (sel, label) => {
    const el = document.querySelector(sel);
    if (!el) { out[label] = 'ABSENT'; return; }
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    out[label] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      fontSize: cs.fontSize, color: cs.color, backgroundColor: cs.backgroundColor, overflowX: cs.overflowX,
      visibleInView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth };
  };
  probe('.power-notice', 'notice');
  probe('.error-banner', 'errorBanner');
  probe('.power-empty', 'powerEmpty');
  probe('.power-import-grid', 'importGrid');
  probe('textarea[aria-label="闭环模板与阈值 JSON"]', 'jsonEditor');
  probe('.closed-loop-editor textarea', 'jsonEditorFallback');
  probe('.power-detail-card', 'detailCard');
  probe('.power-graph-wrap', 'graphWrap');
  probe('.power-graph-wrap svg', 'graphSvg');
  probe('.power-stage-list', 'stageList');
  probe('.power-unknown-strip', 'unknownStrip');
  probe('.proposal-list', 'proposalList');
  probe('.analysis-result', 'analysisResult');
  probe('.power-verdict.large', 'verdictLarge');
  probe('.domain-grid', 'domainGrid');
  probe('.rail-budget-table', 'railBudget');
  probe('.engine-row', 'engineRow');
  probe('.power-summary-bar', 'summaryBar');
  probe('.workspace-body', 'workspaceBody');
  // contrast helper values
  const tiny = [];
  document.querySelectorAll('.power-workspace button, .power-workspace small, .power-workspace .quiet-label, .power-workspace label, .power-workspace p, .power-workspace span').forEach?.call(
    document.querySelectorAll('.power-workspace'), () => {});
  // count text nodes rendered below 10px
  let below10 = 0, below9 = 0;
  document.querySelectorAll('.power-workspace *').forEach(el => {
    if (!(el instanceof HTMLElement)) return;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    const hasText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim());
    if (hasText) { if (fs < 9) below9++; if (fs < 10) below10++; }
  });
  out.textBelow10px = below10; out.textBelow9px = below9;
  return out;
}
"""


def measure(page, label):
    data = page.evaluate(MEASURE)
    print(f"== {label} ==")
    print(json.dumps(data, ensure_ascii=False, indent=1)[:6000])
    return data


def main():
    if not (ROOT / "apps/server/dist/index.js").exists():
        raise SystemExit("Run npm run build first.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    temp_root = ROOT / ".tmp-build"
    temp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="frontend-metrics-", dir=temp_root) as directory:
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
                project, design = power_browser.setup(base_url)
                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    context = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1)
                    page = context.new_page()
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.goto(base_url, wait_until="domcontentloaded")
                    page.wait_for_timeout(1000)
                    page.locator(".project-title").click()
                    page.locator(".project-option").filter(has_text=project["name"]).first.click()
                    page.wait_for_timeout(600)
                    page.get_by_role("tab", name="电源树", exact=True).click()
                    expect(page.locator(".power-summary-bar")).to_contain_text("4 级")
                    report = {}
                    report["graph_state_1600"] = measure(page, "graph state 1600x1000")
                    page.locator(".power-node").first.click()
                    page.wait_for_timeout(300)
                    report["node_selected"] = measure(page, "node selected")
                    page.locator(".power-unknown-chip").first.click()
                    page.wait_for_timeout(300)
                    report["unknown_selected"] = measure(page, "unknown item selected")
                    for w, h, key in ((1440, 900, "w1440"), (768, 1024, "w768"), (390, 844, "w390")):
                        page.set_viewport_size({"width": w, "height": h})
                        page.wait_for_timeout(300)
                        report[key] = measure(page, f"viewport {w}x{h}")
                    page.set_viewport_size({"width": 1600, "height": 1000})
                    # trigger an error to see where feedback lands: import EDA with empty path
                    page.wait_for_timeout(300)
                    report["fonts_and_a11y_note"] = "see each state above"
                    OUT.mkdir(parents=True, exist_ok=True)
                    (METRICS_PATH).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
                    print("METRICS saved to", METRICS_PATH)
                    assert not errors, errors
                    context.close(); browser.close()
            finally:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


if __name__ == "__main__":
    main()
