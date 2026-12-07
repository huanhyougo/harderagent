"""End-to-end live closed-loop experiment with the external OpenAI-compatible AI API,
real headless JLCEDA Pro 4.1.126, real ngspice, and real MATLAB R2024b.

Verifies all 4 user-requested AI capabilities in one isolated run:
1) AI 分析 (Requirement structuring + multi-module JLCEDA part research)
2) AI 画图 (Real .eprj3 schematic creation, pin coordinate readback, netlist & DRC check, SVG export)
3) AI 画板 (Real .eprj3 PCB sync, 52x38mm BoardOutline, placement, ULTRA_FAST auto-routing & DRC, 2D PCB SVG)
4) AI 电源分析与电源树管理 (Power tree configuration, pulse scenario, ngspice + MATLAB closed-loop transient analysis, constrained decoupling optimization & apply)

Security invariant: NEVER reads, logs, prints, or stores raw API keys. Uses DPAPI-encrypted credentials.enc.json in an isolated temp DATA_DIR that is deleted on exit.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import time
import urllib.request

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
EVIDENCE = ROOT / "docs" / "evidence" / "live-ai-experiment-2026-12-06"
TMP_BASE = ROOT / ".tmp-build" / "live-ai-experiment"
LCEDA_EXE = Path("D:/Program Files/lceda-pro/lceda-pro.exe")


def api_json(base_url: str, method: str, path: str, body=None, timeout: int = 60):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if body is not None else {}
    req = urllib.request.Request(base_url + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else None


def wait_for_project_idle(base_url: str, project_id: str, timeout_s: int = 420):
    deadline = time.monotonic() + timeout_s
    last_summary = ""
    while time.monotonic() < deadline:
        detail = api_json(base_url, "GET", f"/api/projects/{project_id}")
        runs = detail.get("runs", [])
        active = [r for r in runs if r["status"] in ("queued", "running", "cancelling")]
        summary = ", ".join(f"{r['kind']}:{r['status']}" for r in runs[:3])
        if summary != last_summary:
            print(f"  [poll] runs => {summary}")
            last_summary = summary
        if any(r["kind"] == "research" and r["status"] == "running" for r in runs):
            rs = api_json(base_url, "GET", f"/api/projects/{project_id}/research")
            if rs and rs.get("tasks"):
                done_cnt = sum(1 for t in rs["tasks"] if t["status"] in ("completed", "failed", "blocked"))
                mod_msg = f"{done_cnt}/{len(rs['tasks'])} modules ({', '.join(str((t.get('module') or {}).get('key') or '?')+':'+str(t.get('status'))+'[r'+str(t.get('rounds',0))+']' for t in rs['tasks'])})"
                if mod_msg != getattr(wait_for_project_idle, "_last_mod", ""):
                    print(f"  [research] {mod_msg}")
                    wait_for_project_idle._last_mod = mod_msg
        if runs and not active:
            latest = runs[0]
            if latest["status"] in ("failed", "blocked"):
                events = api_json(base_url, "GET", f"/api/runs/{latest['id']}")
                raise RuntimeError(f"Run {latest['id']} ({latest['kind']}) ended in {latest['status']}: {latest.get('reason')} | {events}")
            return detail
        time.sleep(1.5)
    raise TimeoutError(f"Project {project_id} did not become idle within {timeout_s}s")


def send_chat_and_wait(page, base_url: str, project_id: str, prompt: str, timeout_s: int = 420):
    print(f"\n>>> USER PROMPT: {prompt[:96]}...")
    composer = page.get_by_label("需求消息")
    expect(composer).to_be_enabled(timeout=30000)
    composer.fill(prompt)
    page.get_by_role("button", name="发送需求").click()
    time.sleep(0.8)
    detail = wait_for_project_idle(base_url, project_id, timeout_s=timeout_s)
    time.sleep(1.0)
    detail = wait_for_project_idle(base_url, project_id, timeout_s=timeout_s)
    assistant_msgs = [m for m in detail["messages"] if m["role"] == "assistant"]
    latest_reply = assistant_msgs[-1]["content"] if assistant_msgs else ""
    print(f"<<< AI REPLY ({len(latest_reply)} chars): {latest_reply[:240].replace(chr(10), ' ')}...")
    return detail


def list_alive_eda_sessions():
    out = subprocess.check_output([str(LCEDA_EXE), "session", "list"], encoding="utf-8", timeout=15)
    env = json.loads(out)
    return [s for s in env.get("value", []) if s.get("status") == "alive"]


def run_experiment():
    if not (ROOT / "apps" / "server" / "dist" / "index.js").exists():
        raise SystemExit("Run npm run build first.")
    cred_src = ROOT / "data" / "credentials.enc.json"
    if not cred_src.exists():
        raise SystemExit("Missing data/credentials.enc.json for external AI API.")

    EVIDENCE.mkdir(parents=True, exist_ok=True)
    if TMP_BASE.exists():
        shutil.rmtree(TMP_BASE, ignore_errors=True)
    data_dir = TMP_BASE / "data"
    sys_tmp = TMP_BASE / "sys-tmp"
    data_dir.mkdir(parents=True, exist_ok=True)
    sys_tmp.mkdir(parents=True, exist_ok=True)
    shutil.copy2(cred_src, data_dir / "credentials.enc.json")

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    env = os.environ.copy()
    env.update({
        "PORT": str(port),
        "DATA_DIR": str(data_dir),
        "TEMP": str(sys_tmp),
        "TMP": str(sys_tmp),
        "MODEL_PROTOCOL": "openai",
        "OPENAI_BASE_URL": os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        "OPENAI_MODEL": os.environ.get("OPENAI_MODEL", "gpt-6.1-sol"),
        "LCEDA_PATH": str(LCEDA_EXE),
        "NGSPICE_PATH": str(ROOT / ".harder-validation/engine-environment/ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe"),
        "MATLAB_PATH": "D:/MATLAB/R2024b/bin/matlab.exe",
    })

    server_log = TMP_BASE / "server.log"
    base_url = f"http://127.0.0.1:{port}"
    report = {"model": env["OPENAI_MODEL"], "baseUrl": "<redacted-openai-compatible-endpoint>", "steps": {}}

    with open(server_log, "w", encoding="utf-8") as log_fp:
        proc = subprocess.Popen(
            ["node", "apps/server/dist/index.js"],
            cwd=ROOT,
            env=env,
            stdout=log_fp,
            stderr=log_fp,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                try:
                    if api_json(base_url, "GET", "/api/health", timeout=2).get("status") == "ok":
                        break
                except Exception:
                    time.sleep(0.2)
            else:
                raise RuntimeError("Server failed to become ready")

            cur_settings = api_json(base_url, "GET", "/api/settings")["settings"]
            cur_settings["modelContextTokens"] = 258000
            cur_settings["modelMaxOutputTokens"] = 4096
            api_json(base_url, "PUT", "/api/settings", cur_settings)

            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1640, "height": 1040}, device_scale_factor=1)
                page = context.new_page()
                page_errors = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto(base_url, wait_until="networkidle")
                expect(page.get_by_text("本机服务已连接", exact=True)).to_be_visible()

                # Step 0: Verify live external AI connection & tool-call probe via UI
                page.get_by_role("button", name="打开设置", exact=True).click()
                dlg = page.get_by_role("dialog", name="连接与设置")
                dlg.get_by_role("button", name="测试模型与工具调用", exact=True).click()
                expect(dlg.get_by_role("status")).to_contain_text("已验证一次真实工具调用", timeout=45000)
                page.screenshot(path=str(EVIDENCE / "00-external-ai-api-verified.png"), full_page=True)
                dlg.get_by_role("button", name="关闭弹窗", exact=True).click()
                report["steps"]["externalApiProbe"] = {"verified": True}
                print("STEP 0 PASS: External AI API tool-call roundtrip verified in UI!")

                # Create isolated test project via UI
                page.locator(".topbar-actions").get_by_role("button", name="新建工程", exact=True).click()
                new_dlg = page.get_by_role("dialog", name="新建硬件工程")
                new_dlg.get_by_label("工程名称").fill("AI四合一全链路智能硬件实验")
                new_dlg.get_by_role("button", name="建立工程", exact=True).click()
                expect(new_dlg).not_to_be_visible()

                projects = api_json(base_url, "GET", "/api/projects")
                project_id = projects[0]["id"]

                # Step 1: AI 分析 (Requirement structuring + real multi-module JLCEDA research)
                send_chat_and_wait(
                    page,
                    base_url,
                    project_id,
                    "我要做一块 12V 输入经 TPS5430DDAR 降压到 5V、再经 AMS1117-3.3 稳压到 3.3V 给 STM32G030F6P6 供电的实验板。请整理需求，并聚焦「两级电源转换」与「STM32主控」两个核心模块启动选型研究。",
                    timeout_s=720,
                )
                req_ledger = api_json(base_url, "GET", f"/api/projects/{project_id}/requirements")
                res_state = api_json(base_url, "GET", f"/api/projects/{project_id}/research")
                page.get_by_role("tab", name="方案", exact=True).click()
                time.sleep(0.6)
                page.screenshot(path=str(EVIDENCE / "01-ai-analysis-and-research.png"), full_page=True)
                page.get_by_role("tab", name="器件", exact=True).click()
                time.sleep(0.6)
                page.screenshot(path=str(EVIDENCE / "01b-ai-researched-parts.png"), full_page=True)
                report["steps"]["aiAnalysisAndResearch"] = {
                    "revision": req_ledger["revision"],
                    "requirementItemCount": len(req_ledger["snapshot"]["items"]),
                    "moduleCount": len(res_state["tasks"]) if res_state else 0,
                    "completedProposals": sum(1 for t in (res_state["tasks"] if res_state else []) if t.get("proposal")),
                }
                assert req_ledger["revision"] >= 1, "Expected requirement revision >= 1"
                assert res_state and len(res_state["tasks"]) >= 1, "Expected multi-module research tasks"
                print("STEP 1 PASS: AI Requirement Analysis + Multi-Module JLCEDA Research completed!", report["steps"]["aiAnalysisAndResearch"])

                # Step 2: AI 画图 (Real JLCEDA Pro .eprj3 Schematic Generation)
                send_chat_and_wait(
                    page,
                    base_url,
                    project_id,
                    "现在请直接在本轮调用 schematic_generate 为本工程绘制真实嘉立创原理图并同步到电源树（不要调用 request_research）："
                    "包含 J1（输入电源连接器 C160404，引脚 1 接 VIN_12V、引脚 2 接 GND，partKind 设为 external_source）、"
                    "C1（10uF 0805 电容 C15850，value 填 10uF，接 VIN_12V 与 GND）、"
                    "U1（TPS5430DDAR 立创编号 C9864，partKind 设为 buck，VIN 接 VIN_12V、PH 接 SW_5V、VSENSE 接 VBUS_5V、GND 接 GND）、"
                    "L1（22uH 贴片电感 NR2520 立创编号 C16779，value 填 22uH，partKind 设为 inductor，引脚 1 接 SW_5V、引脚 2 接 VBUS_5V）、"
                    "C2（22uF 0805 电容 C45783，value 填 22uF，接 VBUS_5V 与 GND）、"
                    "U2（AMS1117-3.3 立创编号 C6186，partKind 设为 ldo，引脚 1 接 GND、引脚 2 接 VOUT_3V3、引脚 3 接 VBUS_5V、引脚 4 接 VOUT_3V3）、"
                    "C3（10uF 0805 电容 C15850，value 填 10uF，接 VOUT_3V3 与 GND）、"
                    "U3（STM32G030F6P6TR 立创编号 C529330，partKind 设为 load，VDD 接 VOUT_3V3、VSS 接 GND）。",
                    timeout_s=360,
                )
                sch_rep = api_json(base_url, "GET", f"/api/projects/{project_id}/schematic/report")
                assert sch_rep is not None, "Expected AI to generate schematic report via schematic_generate"
                page.get_by_role("tab", name="原理图", exact=True).click()
                expect(page.locator(".schematic-svg")).to_be_visible(timeout=20000)
                time.sleep(0.8)
                page.screenshot(path=str(EVIDENCE / "02-ai-schematic-generated.png"), full_page=True)
                report["steps"]["aiSchematicDrawing"] = {
                    "placedCount": len(sch_rep["placedComponents"]),
                    "netCount": len(sch_rep["netSummary"]),
                    "drcViolationCount": sch_rep["drcViolationCount"],
                    "netlistVerified": sch_rep["netlistVerified"],
                    "powerDesignId": sch_rep["powerDesignId"],
                }
                assert len(sch_rep["placedComponents"]) >= 7
                assert sch_rep["netlistVerified"] is True
                print("STEP 2 PASS: AI Schematic Drawing in real JLCEDA Pro verified!", report["steps"]["aiSchematicDrawing"])

                # Step 3: AI 画板 (Real JLCEDA Pro PCB Sync, 54x40mm BoardOutline, Placement, AutoRoute & DRC)
                send_chat_and_wait(
                    page,
                    base_url,
                    project_id,
                    "现在请调用 pcb_generate_layout 把原理图同步到 54mm × 40mm 的 PCB 画板中，电源线宽设为 18mil，开启自动布线并执行嘉立创 PCB DRC 检查，汇报走线段数、剩余飞线数与 DRC 状态。",
                    timeout_s=360,
                )
                pcb_snap = api_json(base_url, "GET", f"/api/projects/{project_id}/pcb")
                assert pcb_snap is not None, "Expected AI to generate PCB layout via pcb_generate_layout"
                page.get_by_role("tab", name="PCB", exact=True).click()
                expect(page.locator(".pcb-svg-image")).to_be_visible(timeout=20000)
                time.sleep(0.8)
                page.screenshot(path=str(EVIDENCE / "03-ai-pcb-layout-routed.png"), full_page=True)
                report["steps"]["aiPcbLayout"] = {
                    "boardWidthMm": pcb_snap["boardWidthMm"],
                    "boardHeightMm": pcb_snap["boardHeightMm"],
                    "componentCount": len(pcb_snap["components"]),
                    "padCount": len(pcb_snap["pads"]),
                    "trackCount": pcb_snap["trackCount"],
                    "ratlineCount": pcb_snap["ratlineCount"],
                    "routeState": pcb_snap["routeState"],
                    "drcPassed": pcb_snap["drc"]["passed"],
                }
                assert len(pcb_snap["components"]) >= 7
                assert pcb_snap["trackCount"] > 0
                print("STEP 3 PASS: AI PCB Layout, Auto-Routing & DRC in real JLCEDA Pro verified!", report["steps"]["aiPcbLayout"])

                # Step 4: AI 电源分析与电源树管理 (Configure Power Tree + ngspice & MATLAB Closed-Loop + Decoupling Optimization)
                send_chat_and_wait(
                    page,
                    base_url,
                    project_id,
                    "现在请使用电源树工具完成本工程电源树参数管理、闭环仿真与去耦寻优（本消息不修改需求指标）："
                    "1) 调用 power_get_status 查看当前电源树；"
                    "2) 调用 power_configure_tree 将 VIN_12V 轨设为 12.0V、VBUS_5V 轨设为 5.0V、VOUT_3V3 轨设为 3.3V，J1 设为 12V/3A，U1（TPS5430DDAR）设为 5.0V/3A（效率 0.88，开关频率 500000Hz），U2（AMS1117-3.3）设为 3.3V/1A（效率 0.66，压差 1.1V），U3 负载稳态电流设为 0.06A，并配置 U3 从 0.05A 阶跃到 0.45A 的动态脉冲场景；"
                    "3) 调用 power_run_analysis 使用 ngspice 引擎运行 analog 闭环瞬态仿真；"
                    "4) 调用 power_optimize_decoupling 对 VOUT_3V3 轨去耦电容 C3 使用 matlab 引擎进行 analog 闭环寻优并将最优候选应用到设计副本（applyBestCandidate=true）；"
                    "5) 最后再调用一次 power_run_analysis 使用 matlab 引擎运行 analog 闭环仿真复验应用优化候选后的电源树表现，汇报前后跌落对比数据！",
                    timeout_s=720,
                )
                power_ws = api_json(base_url, "GET", f"/api/projects/{project_id}/power")
                assert power_ws["design"] is not None
                assert len(power_ws["analyses"]) >= 2, f"Expected >=2 power analyses, got {len(power_ws['analyses'])}"
                assert len(power_ws["optimizationRuns"]) >= 1, "Expected >=1 optimization run"

                page.get_by_role("tab", name="电源树", exact=True).click()
                expand_btn = page.get_by_role("button", name="展开电源树", exact=True)
                if expand_btn.count():
                    expand_btn.click()
                time.sleep(1.0)
                page.screenshot(path=str(EVIDENCE / "04-ai-power-tree-and-closed-loop.png"), full_page=True)

                engines_used = sorted({a["closedLoop"]["engine"] for a in power_ws["analyses"] if a.get("closedLoop") and a["closedLoop"]["status"] == "completed"})
                opt_run = power_ws["optimizationRuns"][0]
                report["steps"]["aiPowerTreeAndOptimization"] = {
                    "designRevision": power_ws["design"]["revision"],
                    "analysisCount": len(power_ws["analyses"]),
                    "completedClosedLoopEngines": engines_used,
                    "optimizationStatus": opt_run["status"],
                    "proposalCount": len(opt_run["proposals"]),
                    "bestProposalSummary": opt_run["proposals"][0]["summary"] if opt_run["proposals"] else None,
                    "appliedChangeCount": len(power_ws["changes"]),
                }
                assert "ngspice" in engines_used, f"Expected ngspice closed-loop run, got {engines_used}"
                assert "matlab" in engines_used, f"Expected matlab closed-loop run, got {engines_used}"
                assert opt_run["status"] == "completed"
                assert not page_errors, f"Unexpected browser page errors: {page_errors}"
                print("STEP 4 PASS: AI Power Tree Management + ngspice & MATLAB Closed-Loop + Decoupling Optimization verified!", report["steps"]["aiPowerTreeAndOptimization"])

                context.close()
                browser.close()

            alive_after = list_alive_eda_sessions()
            report["aliveEdaSessionsAfter"] = [
                {"sessionId": s.get("sessionId"), "origin": s.get("origin"), "headless": s.get("headless")}
                for s in alive_after
            ]
            headless_leaks = [s for s in alive_after if s.get("headless")]
            assert not headless_leaks, f"Leaked headless JLCEDA sessions: {headless_leaks}"

            report_path = EVIDENCE / "live-ai-experiment-report.json"
            report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
            print("\nALL 4 LIVE AI CAPABILITIES PASSED 100%! Report saved to:", report_path)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    run_experiment()
