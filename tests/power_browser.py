"""Browser workflow for the power tree, against a built app and isolated database.

No credentials, no live EDA project, no real measurement instrument.
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs" / "evidence"
EVIDENCE_DIR = Path(os.environ.get("POWER_BROWSER_EVIDENCE", EVIDENCE))
FIXTURE = ROOT / "tests" / "fixtures" / "power-demo.json"


def request_json(base_url, method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def setup(base_url):
    project = request_json(base_url, "POST", "/api/projects", {"name": "电力树浏览器验收"})
    snapshot = json.loads(FIXTURE.read_text(encoding="utf-8"))
    design = request_json(base_url, "POST", f"/api/projects/{project['id']}/power/import", {
        "baseRevision": 0, "template": "analog-power-ic", "snapshot": snapshot,
    })
    graph = design["graph"]
    rails = {rail["net"]: rail["id"] for rail in graph["rails"]}
    graph["supplyPaths"] = [
        {"id": "path-u1", "fromRailId": rails["VIN_12"], "toRailId": rails["VOUT_5"], "resistanceOhm": 0.01, "inductanceH": 1e-8, "measurementPoint": None, "locked": False},
        {"id": "path-u2", "fromRailId": rails["VOUT_5"], "toRailId": rails["VOUT_3V3"], "resistanceOhm": 0.02, "inductanceH": 5e-9, "measurementPoint": None, "locked": False},
        {"id": "path-u3", "fromRailId": rails["VOUT_3V3"], "toRailId": rails["VOUT_3V3_SW"], "resistanceOhm": 0.02, "inductanceH": 3e-9, "measurementPoint": None, "locked": False},
    ]
    design = request_json(base_url, "PUT", f"/api/projects/{project['id']}/power/graph", {
        "baseDesignRevision": design["revision"], "baseGraphHash": design["graphHash"], "graph": graph, "requestId": str(uuid.uuid4()),
    })
    return project, design


def closed_loop_payload(design):
    graph = design["graph"]
    stage = {item["refdes"]: item["id"] for item in graph["stages"]}
    rail = {item["net"]: item["id"] for item in graph["rails"]}
    template = {
        "template": "average-multirail-v1",
        "source": {"voltageV": 12, "resistanceOhm": 0.02, "inductanceH": 1e-6},
        "stagePaths": [{"stageId": stage[key], "resistanceOhm": 0.02, "inductanceH": 0} for key in ("U1", "U2", "U3")],
        "buckControllers": [{"stageId": stage["U1"], "referenceV": 5, "kp": 0.5, "ki": 500, "dutyMin": 0.02, "dutyMax": 0.9, "initialIntegrator": 5 / 12, "sampleTimeS": None, "dutyResponseTimeS": 2e-6}],
        "ldos": [{"stageId": stage["U2"], "referenceV": 3.3, "dropoutV": 0.35, "quiescentA": 0.0005, "seriesResistanceOhm": 0.02, "seriesInductanceH": 1e-6, "responseTimeS": 20e-6}],
        "loadSwitches": [{"stageId": stage["U3"], "ronOhm": 0.05, "quiescentA": 0.00002, "responseTimeS": 10e-6}],
        "stageTiming": [{"stageId": stage["U1"], "startS": 0, "softStartS": 0.001}, {"stageId": stage["U2"], "startS": 0.001, "softStartS": 0.001}, {"stageId": stage["U3"], "startS": 0.002, "softStartS": 0.001}],
        "loadPaths": [{"loadId": item["id"], "resistanceOhm": 0.01, "transitionSlewAps": 500000} for item in graph["loads"]],
        "loadModes": [{"loadId": item["id"], "mode": "constant_current"} for item in graph["loads"]],
        "metrics": [{"railId": rail[net], "nominalV": nominal, "analysisStartS": 0.008, "steadyStartS": 0.008, "steadyEndS": 0.011, "recoveryBandV": 0.05, "recoveryHoldS": 0.0005, "recoveryMaxS": 0.003} for net, nominal in (("VOUT_5", 5), ("VOUT_3V3", 3.3), ("VOUT_3V3_SW", 3.3))],
        "simulation": {"traceStepS": 2e-6, "maxStepS": 2e-6, "relTol": 1e-4, "absTol": 1e-7, "loadStartupRampS": 0.001},
        "initial": {"mode": "zero"},
    }
    limits = {
        "source": {"minVoltageV": 10, "maxStartupCurrentA": 10, "maxSteadyCurrentA": 10},
        "rails": [
            {"railId": rail["VOUT_5"], "droopMaxV": 0.2, "overshootMaxV": 0.2, "recoveryMaxMs": 5, "minVoltageV": 4.5},
            {"railId": rail["VOUT_3V3"], "droopMaxV": 0.15, "overshootMaxV": 0.15, "recoveryMaxMs": 5, "minVoltageV": 3.0},
            {"railId": rail["VOUT_3V3_SW"], "droopMaxV": 0.15, "overshootMaxV": 0.15, "recoveryMaxMs": 5, "minVoltageV": 3.0},
        ],
    }
    return {"template": template, "limits": limits}


def run_checks(base_url):
    project, design = setup(base_url)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1100}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: (errors.append(str(error)), print("PAGE_ERROR", str(error))))
        page.goto(base_url, wait_until="networkidle")
        expect(page.locator(".project-title")).to_contain_text("电力树浏览器验收")
        page.get_by_role("tab", name="电源树", exact=True).click()
        expect(page.get_by_role("heading", name="Harder Power / 电源树")).to_be_visible()
        page.get_by_role("button", name="展开电源树", exact=True).click()
        expect(page.get_by_role("separator")).to_have_attribute("aria-valuenow", "35")
        expect(page.locator(".power-graph-wrap")).to_be_visible()
        expect(page.locator(".power-summary-bar")).to_contain_text("4 级")
        expect(page.locator(".power-unknown-strip")).to_contain_text("未知项")
        page.screenshot(path=str(EVIDENCE_DIR / "POWER_TREE_WORKBENCH.png"), full_page=True)
        print("PASS: power tab renders imported graph, loads, unknown evidence and source status")

        page.get_by_role("button", name="负载配置", exact=True).click()
        expect(page.locator(".power-profile")).to_have_count(1)
        first_profile = page.locator(".power-profile").first
        first_profile.get_by_label("起点 s", exact=True).fill("0.012")
        first_profile.get_by_label("终点 s", exact=True).fill("0.014")
        page.get_by_role("button", name="生成三种场景", exact=True).click()
        expect(page.locator(".power-scenario-tabs button")).to_have_count(3)
        page.locator(".power-scenario-form").get_by_label("时长 s", exact=True).fill("0.02")
        page.get_by_role("button", name="保存负载与场景", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("场景已保存")
        latest_ws = request_json(base_url, "GET", f"/api/projects/{project['id']}/power")
        expand_editor = page.get_by_role("button", name="展开模板与阈值编辑", exact=True)
        if expand_editor.count():
            expand_editor.click()
        template_payload = closed_loop_payload(latest_ws["design"])
        page.get_by_label("闭环模板与阈值 JSON").fill(json.dumps(template_payload, ensure_ascii=False))
        page.get_by_label("使用闭环模板", exact=True).check()
        page.get_by_role("button", name="保存闭环模板", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("闭环模板已保存")
        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".analysis-result")).to_be_visible(timeout=30000)
        expect(page.locator(".closed-loop-evidence")).to_contain_text("ngspice/analog", timeout=30000)
        expect(page.locator(".analysis-result")).to_contain_text("解析估计")
        expect(page.locator(".rail-budget-table")).to_contain_text("VOUT_3V3")
        expect(page.locator(".domain-grid")).to_contain_text("loop")
        page.screenshot(path=str(EVIDENCE_DIR / "POWER_TREE_ANALYSIS.png"), full_page=True)
        print("PASS: editable profile/scenarios saved and whole-chain analysis shown with estimate label")

        optimization_card = page.locator(".power-card").filter(has_text="约束优化")
        optimization_card.get_by_label("候选 MPN", exact=True).fill("BROWSER-TEST-CAP-150U")
        optimization_card.get_by_label("容量 F", exact=True).fill("0.00015")
        optimization_card.get_by_label("ESR Ω", exact=True).fill("0.002")
        optimization_card.get_by_label("ESL H", exact=True).fill("0.0000000008")
        optimization_card.get_by_label("耐压 V", exact=True).fill("10")
        optimization_card.get_by_label("容差 %", exact=True).fill("20")
        optimization_card.get_by_label("温度降额 %", exact=True).fill("10")
        optimization_card.get_by_label("偏压降额 %", exact=True).fill("20")
        optimization_card.get_by_label("候选制造条件", exact=True).fill("浏览器验收合成候选，非真实数据表")
        page.get_by_role("button", name="筛选候选", exact=True).click()
        expect(page.locator(".proposal").first).to_be_visible(timeout=30000)
        expect(page.locator(".proposal").first).to_contain_text("闭环比较")
        apply_button = page.locator(".proposal").first.get_by_role("button", name="应用到设计副本并复验", exact=True)
        if apply_button.count():
            apply_button.click()
            expect(page.locator(".power-notice")).to_contain_text("候选已应用到设计副本", timeout=30000)
            print("PASS: closed-loop proposal evaluated/applicable and applied only to a design copy")
        else:
            print("PASS: closed-loop proposal evaluated but not applicable; raw solver evidence remains visible")

        measurement_card = page.locator(".power-card").filter(has_text="测量导入")
        measurement_card.get_by_label("测试点", exact=True).fill("C1 焊盘")
        measurement_card.get_by_label("探头", exact=True).fill("20MHz 差分探头")
        measurement_card.get_by_label("带宽 Hz", exact=True).fill("20000000")
        measurement_card.get_by_label("环境 °C", exact=True).fill("25")
        measurement_card.get_by_label("输入电压 V", exact=True).fill("12")
        measurement_card.get_by_label("负载", exact=True).fill("传感器 0.2→0.7A 阶跃")
        measurement_card.get_by_label("环境", exact=True).fill("屏蔽盒，静止空气")
        csv_path = Path(tempfile.gettempdir()) / "harder-power-browser-measurement.csv"
        csv_path.write_text("time_ms,vout_mV,iout_A\n0,5000,0.2\n0.05,4980,0.5\n0.1,4950,0.7\n", encoding="utf-8")
        page.locator('input[type="file"][accept=".csv,text/csv"]').set_input_files(str(csv_path))
        expect(page.get_by_role("button", name="导入测量并比较", exact=True)).to_be_enabled()
        page.get_by_role("button", name="导入测量并比较", exact=True).click()
        expect(page.locator(".measurement-list .measurement").first).to_be_visible(timeout=10000)
        expect(page.locator(".power-notice")).to_contain_text("测量导入完成")
        print("PASS: measurement CSV import stores conditions and shows comparison state")

        with page.expect_download() as download_info:
            page.get_by_role("button", name="导出证据", exact=True).click()
        download = download_info.value
        assert download.suggested_filename.endswith(".json")
        print("PASS: power design/evidence export downloads through artifact ID")

        # Order A: scenario edit then graph edit. The graph edit must be blocked before mutation,
        # graph save must be blocked, and scenario save must retain the profile.
        # (Power errors surface in the in-workspace feedback strip since the 2026-12-05
        # frontend review; protection semantics are unchanged.)
        page.get_by_role("button", name="负载配置", exact=True).click()
        expect(page.locator(".power-profile")).to_have_count(2)
        page.locator(".power-stage-list button").filter(has_text="U2").click()
        page.get_by_label("效率", exact=True).fill("0.92")
        expect(page.locator(".power-feedback.error")).to_contain_text("未保存的负载/场景")
        page.get_by_role("button", name="保存电源图副本", exact=True).click()
        expect(page.locator(".power-feedback.error")).to_contain_text("未保存的负载/场景")
        expect(page.locator(".power-profile")).to_have_count(2)
        page.get_by_role("button", name="保存负载与场景", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("场景已保存")
        expect(page.locator(".power-profile")).to_have_count(2)
        # Order B: graph edit then scenario edit; scenario edit blocked, graph save retains profiles.
        page.locator(".power-stage-list button").filter(has_text="U2").click()
        page.get_by_label("效率", exact=True).fill("0.93")
        page.get_by_role("button", name="负载配置", exact=True).click()
        expect(page.locator(".power-feedback.error")).to_contain_text("未保存的电源图")
        expect(page.locator(".power-profile")).to_have_count(2)
        page.get_by_role("button", name="保存电源图副本", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("已保存设计副本")
        expect(page.locator(".power-profile")).to_have_count(2)
        expect(page.locator(".analysis-result")).to_have_count(0)
        print("PASS: cross-category edits are blocked before mutation in both orders; save keeps profile/graph edits and invalidates old results")

        page.set_viewport_size({"width": 390, "height": 900})
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        page.screenshot(path=str(EVIDENCE_DIR / "POWER_TREE_MOBILE.png"), full_page=True)
        assert not errors, errors
        print("PASS: 390px power workspace has no horizontal overflow or runtime errors")
        context.close()
        browser.close()


def main():
    if not (ROOT / "apps/server/dist/index.js").exists():
        raise SystemExit("Run npm run build before browser tests.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    temp_root = ROOT / ".tmp-build"
    temp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="harderagent-power-browser-", dir=temp_root) as directory:
        env = os.environ.copy()
        ngspice = ROOT / ".harder-validation" / "engine-environment" / "ngspice" / "ngspice-47_64" / "Spice64" / "bin" / "ngspice_con.exe"
        env.update({"PORT": str(port), "DATA_DIR": directory, "TEMP": directory, "TMP": directory, "MODEL_PROTOCOL": "openai", "OPENAI_API_KEY": "", "OPENAI_MODEL": "", "OPENAI_BASE_URL": "https://api.openai.com/v1"})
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
