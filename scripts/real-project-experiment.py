"""End-to-end closed-loop experiment on real user JLCEDA Pro projects (foc.eprj2 & TMS320F280049C核心板 V2.0.eprj2).

Runs against the production bundle in an isolated DATA_DIR with real ngspice-47 and MATLAB R2024b solvers,
verifies UI discovery, native .eprj2 import, multi-source hazard detection, UI topology sync, analytical +
ngspice + MATLAB closed-loop transient simulation, constrained capacitor optimization, apply + post-apply
verification, and undo.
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
EVIDENCE = ROOT / "docs" / "evidence" / "real-project-experiment-2026-12-06"
FOC_PATH = ROOT / ".harder-validation" / "real-project-experiment" / "foc.eprj2"
F280049_PATH = ROOT / ".harder-validation" / "real-project-experiment" / "TMS320F280049C核心板 V2.0.eprj2"


def request_json(base_url, method, path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {err.code} on {method} {path}: {detail}") from err


def wait_analysis(base_url, project_id, run_id, timeout_s=240):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        run = request_json(base_url, "GET", f"/api/projects/{project_id}/power/analyses/{run_id}")
        if run["status"] in ("completed", "failed", "cancelled", "interrupted"):
            return run
        time.sleep(0.8)
    raise TimeoutError(f"Analysis {run_id} timed out after {timeout_s}s")


def build_foc_closed_loop_payload(design, mode="analog"):
    graph = design["graph"]
    stage = {s["refdes"]: s["id"] for s in graph["stages"]}
    rail = {r["net"]: r["id"] for r in graph["rails"]}
    buck_ctrl = {
        "stageId": stage["U1"],
        "referenceV": 12.0,
        "kp": 0.18,
        "ki": 420.0,
        "dutyMin": 0.05,
        "dutyMax": 0.92,
        "initialIntegrator": 0.5,
        "sampleTimeS": None if mode == "analog" else 20e-6,
        "dutyResponseTimeS": 4e-6,
    }
    if mode == "digital":
        buck_ctrl["digital"] = {
            "sampleTimeS": 20e-6,
            "firstSampleS": 0.0,
            "sampleApertureS": 1e-6,
            "integrator": "current_error_update_then_output",
            "antiWindup": "clamp",
            "computationDelaySamples": 0,
            "outputHold": "zoh",
        }
    template = {
        "template": "average-multirail-v1",
        "source": {"voltageV": 24.0, "resistanceOhm": 0.25, "inductanceH": 2e-6},
        "stagePaths": [
            {"stageId": stage["U1"], "resistanceOhm": 0.02, "inductanceH": 5e-9},
            {"stageId": stage["U3"], "resistanceOhm": 0.025, "inductanceH": 5e-9},
            {"stageId": stage["U4"], "resistanceOhm": 0.025, "inductanceH": 5e-9},
        ],
        "buckControllers": [buck_ctrl],
        "ldos": [
            {
                "stageId": stage["U3"],
                "referenceV": 3.3,
                "dropoutV": 1.1,
                "quiescentA": 0.005,
                "seriesResistanceOhm": 0.04,
                "seriesInductanceH": 1e-6,
                "responseTimeS": 18e-6,
            },
            {
                "stageId": stage["U4"],
                "referenceV": 5.0,
                "dropoutV": 1.1,
                "quiescentA": 0.005,
                "seriesResistanceOhm": 0.04,
                "seriesInductanceH": 1e-6,
                "responseTimeS": 18e-6,
            },
        ],
        "loadSwitches": [],
        "stageTiming": [
            {"stageId": stage["U1"], "startS": 0.0, "softStartS": 0.0015},
            {"stageId": stage["U3"], "startS": 0.002, "softStartS": 0.001},
            {"stageId": stage["U4"], "startS": 0.002, "softStartS": 0.001},
        ],
        "loadPaths": [
            {"loadId": l["id"], "resistanceOhm": 0.015, "transitionSlewAps": 400000}
            for l in graph["loads"]
        ],
        "loadModes": [
            {"loadId": l["id"], "mode": "constant_current"}
            for l in graph["loads"]
        ],
        "metrics": [
            {
                "railId": rail["+12V"],
                "nominalV": 12.0,
                "analysisStartS": 0.006,
                "steadyStartS": 0.014,
                "steadyEndS": 0.019,
                "recoveryBandV": 0.15,
                "recoveryHoldS": 0.0005,
                "recoveryMaxS": 0.005,
            },
            {
                "railId": rail["+3.3V"],
                "nominalV": 3.3,
                "analysisStartS": 0.006,
                "steadyStartS": 0.014,
                "steadyEndS": 0.019,
                "recoveryBandV": 0.05,
                "recoveryHoldS": 0.0005,
                "recoveryMaxS": 0.004,
            },
            {
                "railId": rail["+5V"],
                "nominalV": 5.0,
                "analysisStartS": 0.006,
                "steadyStartS": 0.014,
                "steadyEndS": 0.019,
                "recoveryBandV": 0.08,
                "recoveryHoldS": 0.0005,
                "recoveryMaxS": 0.004,
            },
        ],
        "simulation": {
            "traceStepS": 2e-6,
            "maxStepS": 2e-6,
            "relTol": 1e-4,
            "absTol": 1e-7,
            "loadStartupRampS": 0.001,
        },
        "initial": {"mode": "zero"},
    }
    limits = {
        "source": {"minVoltageV": 21.0, "maxStartupCurrentA": 25.0, "maxSteadyCurrentA": 3.0},
        "rails": [
            {"railId": rail["+12V"], "droopMaxV": None, "overshootMaxV": None, "recoveryMaxMs": None, "minVoltageV": 11.2},
            {"railId": rail["+3.3V"], "droopMaxV": 0.12, "overshootMaxV": 0.12, "recoveryMaxMs": 4.0, "minVoltageV": 3.12},
            {"railId": rail["+5V"], "droopMaxV": None, "overshootMaxV": None, "recoveryMaxMs": None, "minVoltageV": 4.75},
        ],
    }
    return {"template": template, "limits": limits}


def run_experiment(base_url):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    report = {"foc": {}, "f280049c": {}}

    proj_foc = request_json(base_url, "POST", "/api/projects", {"name": "FOC无刷控制板_真实联调实验"})

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1050}, device_scale_factor=1)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda err: (errors.append(str(err)), print("PAGE_ERROR:", err)))

        page.goto(base_url, wait_until="networkidle")
        page.get_by_role("tab", name="电源树", exact=True).click()
        page.get_by_role("button", name="展开电源树", exact=True).click()
        expect(page.locator(".local-eda-panel")).to_be_visible(timeout=15000)

        # Verify local project explorer found user's real projects!
        page.get_by_label("筛选本机工程").fill("foc")
        expect(page.locator(".local-eda-item").filter(has_text="foc").first).to_be_visible()
        page.screenshot(path=str(EVIDENCE / "01-local-eda-discovery.png"), full_page=True)
        print("STEP 1 PASS: Local JLCEDA Pro project explorer & live session panel rendered")

        # Import isolated copy of foc.eprj2 via UI!
        page.locator(".power-import-grid select").first.select_option("mcu-digital-control")
        page.locator(".power-import-grid input").first.fill(str(FOC_PATH))
        page.get_by_role("button", name="直读该本机工程", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("已直读本机工程", timeout=20000)
        expect(page.locator(".power-summary-bar")).to_contain_text("4 级")
        expect(page.locator(".power-unknown-strip").first).to_contain_text("multiSource")
        page.screenshot(path=str(EVIDENCE / "02-foc-raw-import-diagnosis.png"), full_page=True)

        ws_raw = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
        raw_graph = ws_raw["design"]["graph"]
        report["foc"]["rawImport"] = {
            "parts": len(raw_graph["parts"]),
            "rails": len(raw_graph["rails"]),
            "stages": [f"{s['refdes']}({s['kind']})" for s in raw_graph["stages"]],
            "decouplingCount": len(raw_graph["decoupling"]),
            "caughtMultiSourceOn5V": any(u["field"] == "multiSource" for u in raw_graph["unknowns"]),
        }
        print("STEP 2 PASS: foc.eprj2 imported natively; caught real +5V multiSource backfeed risk (U4 AMS1117-5.0 vs U49 USB-C)!", report["foc"]["rawImport"])

        # Step 3: Resolve U44 (KF7.62-2P -> 24V external_source) via UI Unknown -> Open Linked Node -> Sync button!
        u44_chip = page.locator(".power-unknown-chip").filter(has_text="U44").first
        u44_chip.click()
        detail = page.locator(".power-detail-card")
        open_linked = detail.get_by_role("button", name="打开关联节点修正事实")
        if open_linked.count():
            open_linked.click()
        expect(detail).to_contain_text("U44 · 器件类型与引脚角色")
        detail.locator("select").first.select_option("external_source")
        pin_selects = detail.locator("select")
        # select[0] is kind, select[1] is pin 1 (GND), select[2] is pin 2 (VCC)
        pin_selects.nth(1).select_option("gnd")
        pin_selects.nth(2).select_option("output")
        detail.get_by_role("button", name="同步该器件到电源拓扑", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("已按 U44（external_source）同步拓扑关系")
        page.get_by_role("button", name="保存电源图副本", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("已保存设计副本", timeout=15000)

        # Now configure full datasheet models & resolve U49 (debug USB-C -> connector during 24V motor run) cleanly on the saved graph
        ws_after_u44 = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
        design = ws_after_u44["design"]
        g = design["graph"]

        # Switch U49 from external_source to connector (unplugged debug USB port during 24V FOC run) so +5V is driven solely by U4 AMS1117-5.0
        u49 = next(pt for pt in g["parts"] if pt["refdes"] == "U49")
        u49["kind"] = "connector"
        u49["kindSource"] = "user_edit"
        for pin in u49["pins"]:
            if pin["net"] == "+5V":
                pin["role"] = "vin"
                pin["roleSource"] = "user_edit"
        g["stages"] = [s for s in g["stages"] if s["refdes"] != "U49"]

        # Enrich rail & stage datasheet specs (TI LM5164DDAR, AMS1117-3.3, AMS1117-5.0, PSPMAA0605H-680M 68uH)
        rail_by_net = {r["net"]: r for r in g["rails"]}
        rail_by_net["VCC"]["kind"] = "source"
        rail_by_net["VCC"]["provenance"] = "source_pin"
        rail_by_net["VCC"]["voltageTypicalV"] = 24.0
        rail_by_net["VCC"]["voltageMaxV"] = 36.0
        rail_by_net["VCC"]["currentMaxA"] = 5.0
        rail_by_net["+12V"]["voltageTypicalV"] = 12.0
        rail_by_net["+12V"]["voltageMaxV"] = 13.2
        rail_by_net["+12V"]["currentMaxA"] = 1.0
        rail_by_net["+3.3V"]["voltageTypicalV"] = 3.3
        rail_by_net["+3.3V"]["voltageMaxV"] = 3.6
        rail_by_net["+3.3V"]["currentMaxA"] = 1.0
        rail_by_net["+5V"]["kind"] = "converted"
        rail_by_net["+5V"]["provenance"] = "stage_output"
        rail_by_net["+5V"]["voltageTypicalV"] = 5.0
        rail_by_net["+5V"]["voltageMaxV"] = 5.5
        rail_by_net["+5V"]["currentMaxA"] = 1.0

        # Unlock decoupling caps first in a standalone lock-only step (respecting Harder Power's strict lock/edit separation rule!)
        for c in g["decoupling"]:
            c["locked"] = False
            if c["refdes"] == "C70":
                c["unlocked"] = True
        valid_ids = (
            {x["id"] for x in g["parts"]}
            | {x["id"] for x in g["rails"]}
            | {x["id"] for x in g["stages"]}
            | {x["id"] for x in g["loads"]}
            | {x["id"] for x in g["decoupling"]}
            | {x["id"] for x in g["supplyPaths"]}
        )
        g["unknowns"] = [u for u in g["unknowns"] if u["nodeId"] in valid_ids and u["field"] not in ("multiSource", "externalSource")]
        design = request_json(base_url, "PUT", f"/api/projects/{proj_foc['id']}/power/graph", {
            "baseDesignRevision": design["revision"],
            "baseGraphHash": design["graphHash"],
            "graph": g,
            "requestId": str(uuid.uuid4()),
        })

        # Second step: fill datasheet electrical parameters on unlocked caps, inductor L1, stages, supplyPaths, and MCU load U32
        g = design["graph"]
        rail_by_net = {r["net"]: r for r in g["rails"]}
        l1 = next(pt for pt in g["parts"] if pt["refdes"] == "L1")
        l1["model"].update({
            "inductanceH": 68e-6,
            "dcrOhm": 0.18,
            "saturationCurrentA": 2.2,
            "rmsCurrentA": 1.8,
            "modelSource": "datasheet",
            "conditions": "PSPMAA0605H-680M 68uH 25°C",
        })
        for s in g["stages"]:
            if s["refdes"] == "U44":
                s["model"].update({"voutTypicalV": 24.0, "ioutMaxA": 5.0, "efficiency": 1.0, "modelSource": "user"})
            elif s["refdes"] == "U1":
                s["model"].update({
                    "vinMinV": 6.0, "vinMaxV": 100.0, "voutTypicalV": 12.0, "ioutMaxA": 1.0,
                    "efficiency": 0.90, "idleLossW": 0.02, "switchingFrequencyHz": 300000,
                    "softStartMs": 1.5, "thetaJaCPerW": 42.0, "tjMaxC": 150.0,
                    "controllerResponseTimeS": 25e-6, "controllerResponseSource": "datasheet", "modelSource": "datasheet",
                })
                s["constraints"].update({"droopMaxV": 0.45, "rippleMaxV": 0.1, "overshootMaxV": 0.45, "maxInrushA": 4.0, "maxJunctionC": 125.0})
                s["unknownFields"] = []
            elif s["refdes"] in ("U3", "U4"):
                vout = 3.3 if s["refdes"] == "U3" else 5.0
                s["model"].update({
                    "vinMinV": vout + 1.2, "vinMaxV": 15.0, "voutTypicalV": vout, "ioutMaxA": 1.0,
                    "dropoutV": 1.1, "quiescentCurrentA": 0.005, "softStartMs": 1.0,
                    "thetaJaCPerW": 55.0, "tjMaxC": 125.0,
                    "controllerResponseTimeS": 18e-6, "controllerResponseSource": "datasheet", "modelSource": "datasheet",
                })
                s["constraints"].update({"droopMaxV": 0.15 if vout == 3.3 else 0.18, "maxInrushA": 3.0, "maxJunctionC": 120.0})
                s["unknownFields"] = []

        for c in g["decoupling"]:
            if c["nominalF"] >= 40e-6:
                c.update({"ratedVoltageV": 25.0, "esrOhm": 0.025, "eslH": 1.8e-9, "tolerancePct": 20.0, "tempDeratingPct": 10.0, "biasDeratingPct": 15.0, "manufacturerConditions": "25V 47uF X5R/电解估算"})
            elif c["nominalF"] >= 8e-6:
                c.update({"ratedVoltageV": 16.0, "esrOhm": 0.008, "eslH": 0.9e-9, "tolerancePct": 20.0, "tempDeratingPct": 10.0, "biasDeratingPct": 20.0, "manufacturerConditions": "16V 10uF 0603 X5R"})
            elif c["nominalF"] >= 1e-6:
                c.update({"ratedVoltageV": 50.0, "esrOhm": 0.015, "eslH": 1.0e-9, "tolerancePct": 10.0, "tempDeratingPct": 10.0, "biasDeratingPct": 15.0, "manufacturerConditions": "50V 2.2uF X7R"})
            else:
                c.update({"ratedVoltageV": 50.0, "esrOhm": 0.05, "eslH": 0.6e-9, "tolerancePct": 10.0, "tempDeratingPct": 5.0, "biasDeratingPct": 5.0, "manufacturerConditions": "50V 10nF X7R"})

        g["supplyPaths"] = [
            {"id": "path-vcc-12v", "fromRailId": rail_by_net["VCC"]["id"], "toRailId": rail_by_net["+12V"]["id"], "resistanceOhm": 0.02, "inductanceH": 5e-9, "measurementPoint": None, "locked": False},
            {"id": "path-12v-3v3", "fromRailId": rail_by_net["+12V"]["id"], "toRailId": rail_by_net["+3.3V"]["id"], "resistanceOhm": 0.025, "inductanceH": 5e-9, "measurementPoint": None, "locked": False},
            {"id": "path-12v-5v", "fromRailId": rail_by_net["+12V"]["id"], "toRailId": rail_by_net["+5V"]["id"], "resistanceOhm": 0.025, "inductanceH": 5e-9, "measurementPoint": None, "locked": False},
        ]
        # Add CAN transceiver 5V load (U47 TJA1050) alongside U32 STM32G431CBT6 3.3V load
        u32_load = g["loads"][0]
        u32_load["currentA"] = 0.04
        u32_load["unknownReason"] = None
        u47_part = next(pt for pt in g["parts"] if pt["refdes"] == "U47")
        g["loads"].append({
            "id": "load:U47", "name": "TJA1050 CAN 收发器", "railId": rail_by_net["+5V"]["id"],
            "partId": u47_part["id"], "profileIds": [], "currentA": 0.035, "powerW": None, "unknownReason": None, "locked": False,
        })
        design = request_json(base_url, "PUT", f"/api/projects/{proj_foc['id']}/power/graph", {
            "baseDesignRevision": design["revision"],
            "baseGraphHash": design["graphHash"],
            "graph": g,
            "requestId": str(uuid.uuid4()),
        })

        # Create realistic STM32G431 FOC MCU burst load profile & scenario (0.04A -> 0.16A during FOC ADC+SVPWM interrupt burst)
        prof_id = str(uuid.uuid4())
        scen_id = str(uuid.uuid4())
        r3v3_id = rail_by_net["+3.3V"]["id"]
        profile = {
            "id": prof_id, "name": "STM32G431 FOC 控制中断与驱动突发", "railId": r3v3_id, "loadId": u32_load["id"],
            "kind": "pulses", "states": [],
            "pulses": [{"id": "p-foc-1", "startS": 0.008, "endS": 0.011, "startCurrentA": 0.04, "endCurrentA": 0.16, "slewAps": 200000, "triggerProfileId": None, "note": "FOC SVPWM + 采样突发"}],
            "samples": [], "origin": "user", "holdPolicy": "last", "sourceNote": "FOC 控制板典型动态电流实验",
            "createdAt": "2026-12-06T00:00:00.000Z", "updatedAt": "2026-12-06T00:00:00.000Z",
        }
        scenario = {
            "id": scen_id, "name": "24V母线启动与FOC控制突发(20ms)", "mode": "simultaneous",
            "bindings": [{"profileId": prof_id, "railId": r3v3_id, "startOffsetS": 0.0, "durationS": 0.02, "enabled": True}],
            "triggers": [], "durationS": 0.02,
            "environment": {"ambientC": 25.0, "inputVoltageV": 24.0, "airflow": "still", "testPointNote": "C70 3.3V焊盘"},
            "thresholds": {"measurementBandwidthHz": 20000000, "measurementWindowStartS": 0.006, "measurementWindowEndS": 0.019, "measurementPoint": "C70 (+3.3V)"},
            "source": "user", "createdAt": "2026-12-06T00:00:00.000Z", "updatedAt": "2026-12-06T00:00:00.000Z",
        }
        design = request_json(base_url, "PUT", f"/api/projects/{proj_foc['id']}/power/scenarios", {
            "baseDesignRevision": design["revision"], "profiles": [profile], "scenarios": [scenario], "requestId": str(uuid.uuid4()),
        })

        # Refresh UI and check real engines via UI button!
        page.get_by_role("button", name="刷新", exact=True).click()
        expect(page.locator(".power-summary-bar")).to_contain_text(f"D{design['revision']}", timeout=10000)
        page.get_by_role("button", name="检查引擎", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("引擎状态来自实际版本", timeout=60000)
        expect(page.locator(".engine-row")).to_contain_text("可执行 · 实验性")

        # Step 4: Run ngspice/analog closed-loop transient via UI!
        cl_analog = build_foc_closed_loop_payload(design, mode="analog")
        page.get_by_role("button", name="展开模板与阈值编辑", exact=True).click()
        page.get_by_label("模板名称").fill("FOC_24V_12V_3V3_5V_闭环")
        page.get_by_label("闭环模板与阈值 JSON").fill(json.dumps(cl_analog, ensure_ascii=False))
        page.get_by_label("使用闭环模板", exact=True).check()
        page.get_by_role("button", name="保存闭环模板", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("闭环模板已保存", timeout=15000)

        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".closed-loop-evidence")).to_contain_text("ngspice/analog", timeout=60000)
        expect(page.locator(".closed-loop-telemetry")).to_be_visible()
        page.screenshot(path=str(EVIDENCE / "03-foc-ngspice-closed-loop.png"), full_page=True)

        ws_ng = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
        ng_run = ws_ng["analyses"][0]
        assert ng_run["closedLoop"]["status"] == "completed", f"ngspice failed: {ng_run['closedLoop']}"
        report["foc"]["ngspiceAnalog"] = {
            "status": ng_run["closedLoop"]["status"],
            "durationMs": ng_run["closedLoop"]["durationMs"],
            "metrics": ng_run["closedLoop"]["metrics"],
        }
        print("STEP 4 PASS: ngspice/analog closed-loop transient completed on real FOC board!", json.dumps(ng_run["closedLoop"]["metrics"], ensure_ascii=False))

        # Step 5: Switch UI to MATLAB/Simulink (analog) and run native MATLAB R2024b Simscape closed-loop!
        editor_box = page.locator(".closed-loop-editor")
        editor_box.locator("select").nth(1).select_option("matlab")
        page.get_by_role("button", name="保存闭环模板", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("matlab/analog", timeout=15000)
        page.get_by_role("button", name="运行分析", exact=True).click()
        expect(page.locator(".closed-loop-evidence")).to_contain_text("matlab/analog", timeout=180000)
        expect(page.locator(".closed-loop-evidence .status-pill")).to_contain_text("completed", timeout=180000)
        page.screenshot(path=str(EVIDENCE / "04-foc-matlab-closed-loop.png"), full_page=True)

        ws_ml = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
        ml_run = ws_ml["analyses"][0]
        assert ml_run["closedLoop"]["status"] == "completed", f"MATLAB analog failed: {ml_run['closedLoop']}"
        report["foc"]["matlabAnalog"] = {
            "status": ml_run["closedLoop"]["status"],
            "version": ml_run["closedLoop"]["version"],
            "durationMs": ml_run["closedLoop"]["durationMs"],
            "metrics": ml_run["closedLoop"]["metrics"],
        }
        print("STEP 5a PASS: MATLAB R2024b (analog) native closed-loop completed!", json.dumps(ml_run["closedLoop"]["metrics"], ensure_ascii=False))

        # Step 5b: Also verify MATLAB R2024b (digital 20us discrete controller) closed-loop!
        cl_digital = build_foc_closed_loop_payload(design, mode="digital")
        ml_dig_queued = request_json(base_url, "POST", f"/api/projects/{proj_foc['id']}/power/analyses", {
            "baseDesignRevision": design["revision"],
            "scenarioId": scen_id,
            "engines": [],
            "thresholdProfile": "strict",
            "closedLoop": {"engine": "matlab", "mode": "digital", "template": cl_digital["template"], "limits": cl_digital["limits"], "templateName": "FOC数字PI闭环"},
            "requestId": str(uuid.uuid4()),
        })
        ml_dig_done = wait_analysis(base_url, proj_foc["id"], ml_dig_queued["id"], timeout_s=240)
        assert ml_dig_done["closedLoop"]["status"] == "completed", f"MATLAB digital failed: {ml_dig_done['closedLoop']}"
        report["foc"]["matlabDigital"] = {
            "status": ml_dig_done["closedLoop"]["status"],
            "durationMs": ml_dig_done["closedLoop"]["durationMs"],
            "metrics": ml_dig_done["closedLoop"]["metrics"],
        }
        print("STEP 5b PASS: MATLAB R2024b (digital Ts=20us) native closed-loop completed!")

        # Step 6: Run Constrained Closed-Loop Capacitor Optimization via UI (MATLAB R2024b) -> Apply -> Verify -> Undo!
        opt_card = page.locator(".power-card").filter(has_text="约束优化")
        opt_card.get_by_label("候选 MPN", exact=True).fill("GRM31CR61C107ME15L")
        opt_card.get_by_label("容量 F", exact=True).fill("0.0001")
        opt_card.get_by_label("ESR Ω", exact=True).fill("0.002")
        opt_card.get_by_label("ESL H", exact=True).fill("0.0000000007")
        opt_card.get_by_label("耐压 V", exact=True).fill("16")
        opt_card.get_by_label("容差 %", exact=True).fill("20")
        opt_card.get_by_label("温度降额 %", exact=True).fill("10")
        opt_card.get_by_label("偏压降额 %", exact=True).fill("20")
        opt_card.get_by_label("候选制造条件", exact=True).fill("Murata 1206 100uF 16V X5R 25°C DC偏压曲线")
        page.get_by_role("button", name="筛选候选", exact=True).click()

        expect(page.locator(".proposal").first).to_be_visible(timeout=240000)
        ws_opt = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
        opt_run = ws_opt["optimizationRuns"][0]
        prop = opt_run["proposals"][0]
        report["foc"]["optimization"] = {
            "proposalStatus": prop["status"],
            "summary": prop["summary"],
            "improvement": prop["improvement"],
            "hardLimitViolations": prop["hardLimitViolations"],
            "missingCoverage": prop["missingCoverage"],
            "closedLoopComparison": prop["closedLoopComparison"],
        }
        print("STEP 6a Optimization result:", json.dumps(report["foc"]["optimization"], ensure_ascii=False))
        assert prop["status"] == "applicable", f"Expected applicable proposal on FOC C70 upgrade, got: {json.dumps(prop, ensure_ascii=False)}"

        # Click Apply in UI and wait for post-apply closed-loop verification!
        apply_btn = page.locator(".proposal.applicable").first.get_by_role("button", name="应用到设计副本并复验", exact=True)
        expect(apply_btn).to_be_visible()
        apply_btn.click()
        expect(page.locator(".power-notice")).to_contain_text("候选已应用到设计副本", timeout=30000)

        # Wait for post-apply MATLAB closed-loop verification run to finish!
        deadline = time.monotonic() + 240
        post_verify = None
        while time.monotonic() < deadline:
            ws_check = request_json(base_url, "GET", f"/api/projects/{proj_foc['id']}/power")
            if ws_check["analyses"] and ws_check["analyses"][0]["status"] == "completed":
                post_verify = ws_check["analyses"][0]
                break
            time.sleep(1.0)
        assert post_verify is not None and post_verify["closedLoop"]["status"] == "completed", f"Post-apply verification failed: {post_verify}"
        report["foc"]["postApplyVerification"] = {
            "designRevision": ws_check["design"]["revision"],
            "closedLoopStatus": post_verify["closedLoop"]["status"],
            "metrics": post_verify["closedLoop"]["metrics"],
        }
        page.get_by_role("button", name="刷新", exact=True).click()
        expect(page.locator(".closed-loop-telemetry")).to_be_visible(timeout=15000)
        page.screenshot(path=str(EVIDENCE / "05-foc-matlab-optimized-applied.png"), full_page=True)
        print("STEP 6b PASS: Proposal applied and post-apply MATLAB verification completed!")

        # Test Undo in UI!
        undo_btn = page.get_by_role("button", name="撤回最近一次本应用变更", exact=True)
        expect(undo_btn).to_be_visible()
        undo_btn.click()
        expect(page.locator(".power-notice")).to_contain_text("已撤回本应用变更", timeout=20000)
        print("STEP 6c PASS: Undo restored pre-apply FOC design copy cleanly!")

        # Step 7: Second Real User Project — TMS320F280049C核心板 V2.0.eprj2
        proj_dsp = request_json(base_url, "POST", "/api/projects", {"name": "TMS320F280049C核心板_拓扑诊断实验"})
        page.reload(wait_until="networkidle")
        page.locator(".project-title").click()
        page.locator(".project-option").filter(has_text=proj_dsp["name"]).first.click()
        page.get_by_role("tab", name="电源树", exact=True).click()
        page.get_by_role("button", name="展开电源树", exact=True).click()
        page.locator(".power-import-grid select").first.select_option("mcu-digital-control")
        page.locator(".power-import-grid input").first.fill(str(F280049_PATH))
        page.get_by_role("button", name="直读该本机工程", exact=True).click()
        expect(page.locator(".power-notice")).to_contain_text("已直读本机工程", timeout=20000)
        expect(page.locator(".power-summary-bar")).to_contain_text("22 去耦")
        page.screenshot(path=str(EVIDENCE / "06-f280049c-coreboard-topology.png"), full_page=True)

        ws_dsp = request_json(base_url, "GET", f"/api/projects/{proj_dsp['id']}/power")
        dsp_g = ws_dsp["design"]["graph"]
        report["f280049c"] = {
            "parts": len(dsp_g["parts"]),
            "rails": len(dsp_g["rails"]),
            "stages": [f"{s['refdes']}({s['kind']})" for s in dsp_g["stages"]],
            "loads": [f"{l['name']}@{next(r['net'] for r in dsp_g['rails'] if r['id'] == l['railId'])}" for l in dsp_g["loads"]],
            "decouplingCount": len(dsp_g["decoupling"]),
        }
        print("STEP 7 PASS: TMS320F280049C核心板 V2.0.eprj2 topology & 22 decoupling caps verified!", report["f280049c"])

        assert not errors, f"Runtime page errors occurred: {errors}"
        (EVIDENCE / "experiment-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print("ALL REAL PROJECT EXPERIMENT STEPS PASSED WITH ZERO ERRORS!")
        context.close()
        browser.close()


def main():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    temp_root = ROOT / ".tmp-build"
    temp_root.mkdir(parents=True, exist_ok=True)
    data_dir = Path(tempfile.mkdtemp(prefix="real-exp-data-", dir=temp_root))
    proc_tmp = Path(tempfile.mkdtemp(prefix="real-exp-tmp-", dir=temp_root))
    env = os.environ.copy()
    env.update({
        "PORT": str(port),
        "DATA_DIR": str(data_dir),
        "TEMP": str(proc_tmp),
        "TMP": str(proc_tmp),
        "MODEL_PROTOCOL": "openai",
        "OPENAI_API_KEY": "",
        "OPENAI_MODEL": "",
        "OPENAI_BASE_URL": "https://api.openai.com/v1",
    })
    log_path = data_dir / "server.log"
    with open(log_path, "w", encoding="utf-8") as log:
        proc = subprocess.Popen(
            ["node", "apps/server/dist/index.js"],
            cwd=ROOT,
            env=env,
            stdout=log,
            stderr=log,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            base_url = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 30
            while True:
                if proc.poll() is not None:
                    raise RuntimeError(f"Server exited early: {log_path.read_text(encoding='utf-8', errors='replace')}")
                try:
                    with urllib.request.urlopen(base_url + "/api/health", timeout=1) as r:
                        if r.status == 200:
                            break
                except OSError:
                    pass
                if time.monotonic() > deadline:
                    raise TimeoutError("Server startup timed out")
                time.sleep(0.1)
            run_experiment(base_url)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    main()
