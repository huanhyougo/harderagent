# Harder Power 引擎环境真实冒烟证据

- 日期：2026-12-05
- 范围：隔离目录内的 ngspice 便携版获取与 RC 求解、MATLAB/Simscape 原生 RC 模型与求解。
- 边界：未修改产品代码/测试/包文件，未修改既有审计报告；未触碰用户 EDA 工程、MATLAB 既有模型或硬件；未执行全局安装、未改 PATH/注册表/安全设置；未提交。
- 重要：本报告只证明**引擎级 RC 求解能力**，不证明 Harder Power 应用的 analog/digital 多轨模型、闭环控制、四组合验收或产品级结果。

## 0. 结论

| 项目 | 结果 |
| --- | --- |
| ngspice 便携版 | **已获取并实际运行**：官方 ngspice-47 64-bit Windows，`ngspice_con.exe` 返回 0，RC 瞬态通过独立解析值断言 |
| MATLAB/Simscape | **已实际运行**：R2024b Update 7，原生 Simscape RC 模型（非 state-space 替代）由 `ode23t` 求解，通过独立解析值断言 |
| 引擎级 analog | **RUN**（ngspice RC、Simscape RC） |
| 引擎级 digital | **NOT RUN**（未做 XSPICE/Stateflow 数字模型） |
| 应用级多轨 / 四组合 | **NOT RUN / 未证明** |

## 1. ngspice 便携版获取与验证

### 1.1 来源与归档

来源为 ngspice 官方下载页与官方 SourceForge 发布目录：

- 官方下载页：[ngspice Download](https://ngspice.sourceforge.io/download.html)
- 官方 47 发布目录：[ng-spice-rework/47](https://sourceforge.net/projects/ngspice/files/ng-spice-rework/47/)
- 实际下载：[ngspice-47_64.7z](https://sourceforge.net/projects/ngspice/files/ng-spice-rework/47/ngspice-47_64.7z/download)

| 项 | 实际值 |
| --- | --- |
| 版本 | **ngspice-47**（64-bit Windows，含 console/GUI） |
| 归档文件 | `C:\Users\ffggf\.codex\worktrees\harder-power-deepseek-0cc4c81d\.harder-validation\engine-environment\downloads\ngspice-47_64.7z` |
| 归档字节数 | `13,814,879`（13.17 MiB） |
| 归档 SHA256 | `59225971BD68CDD1199443649AA4615A9E6D684933F205AB49006A3942518F5A` |
| 归档类型校验 | magic `37 7A BC AF 27 1C 00 04` = 7z；先验证类型再解压 |
| 解压工具 | 现有 `py7zr 1.1.0`；**未安装 7-Zip 或任何全局安装器** |
| 归档条目 | 940 个，全部位于 `Spice64/...`；无绝对路径、无 `..` 路径 |
| 解压目录 | `...\engine-environment\ngspice\ngspice-47_64` |
| 使用的可执行文件 | `...\ngspice\ngspice-47_64\Spice64\bin\ngspice_con.exe` |
| 可执行文件 SHA256 | `22D5CAE2BD32B2E39157A8D27BF457122F68285B72A9EBEFDF41551B628233AB` |

`ngspice_con.exe -v` 实际输出（节选）：

```text
** ngspice-47 : Circuit level simulation program
** Compiled with KLU Direct Linear Solver
** Creation Date: Aug 11 2026   13:55:25
```

未修改 PATH，未写注册表，未运行安装器。运行方式为绝对路径调用。

### 1.2 关键环境前提：隔离 TEMP/TMP

首次用默认 `TEMP`/`TMP` 运行时，ngspice 报：

```text
Error: Could not open a temporary file to save and use optional arguments.
```

将子进程的 `TEMP`/`TMP` 指向本目录 `...\engine-environment\tmp` 后正常运行。**主实现器若从应用启动便携 ngspice，应显式给子进程设置一个可写的专属临时目录**，不要依赖共享默认 TEMP；本报告没有改全局环境变量。

### 1.3 RC 瞬态与独立断言

网表：`...\engine-environment\netlists\rc_step.cir`（审计自行编写，无第三方 include）。

```spice
V1 in 0 DC 1
R1 in out 1k
C1 out 0 1u ic=0
.tran 1u 5m uic
```

解析解：\(V_{out}(t)=1-e^{-t/RC}\)，\(RC=1\,\text{k}\Omega \times 1\,\mu\text{F}=1\,\text{ms}\)。

运行：

```powershell
$env:TEMP = '<...>\engine-environment\tmp'
$env:TMP  = '<...>\engine-environment\tmp'
& '<...>\Spice64\bin\ngspice_con.exe' -b -o '<...>\logs\rc_step.log' '<...>\netlists\rc_step.cir'
```

| 量 | 独立期望 | ngspice 实际 | 绝对误差 | 结果 |
| --- | --- | --- | --- | --- |
| V(1 ms) | `0.6321205588285577` V | `0.632121` V | `4.41e-07` V | PASS（tol 5e-05） |
| V(5 ms) | `0.9932620530009145` V | `0.993262` V | `5.30e-08` V | PASS（tol 5e-05） |

- 退出码：`0`
- 运行上限：60 s（实际约 `472 ms`）
- 数据行：`5011`
- 日志：`...\engine-environment\logs\rc_step.log`
- ASCII 波形：`...\engine-environment\raw\rc_step.dat`
- 数值记录：`...\engine-environment\logs\smoke-results.json`

该结果证明 ngspice **线性 RC 瞬态求解**可用；不证明开关 Buck、非线性器件、XSPICE 数字、温升/寄生模型或应用多轨模型。

## 2. MATLAB / Simulink / Simscape 原生 RC

### 2.1 环境

| 项 | 实际值 |
| --- | --- |
| MATLAB | `24.2.0.3070828 (R2024b) Update 7` |
| Simulink | `24.2 (R2024b)` |
| Simscape | `24.2 (R2024b)` |
| Stateflow | `24.2 (R2024b)` |
| 许可证探测 | `license('test','Simulink')=1`；`license('test','Simscape')=1` |
| 模型 | `...\engine-environment\models\harder_engine_rc_smoke.slx` |
| 模型 SHA256 | `DE6DA3F2412B530385C53A43623A0DEA7782E5B7DB7C0934BFA0EF0F254A2E8A` |

模型在隔离的 `TEMP`/`MATLAB_PREFDIR` 下由脚本新建，未打开任何既有模型，未保存到用户模型目录。模型是**原生 Simscape 电路**，不是 Simulink state-space 替代。

### 2.2 使用的原生库路径

已通过 `add_block` + `get_param` 实际使用：

| 用途 | 路径 |
| --- | --- |
| 受控电压源 | `fl_lib/Electrical/Electrical Sources/Controlled Voltage Source` |
| 电阻 | `fl_lib/Electrical/Electrical Elements/Resistor` |
| 电容 | `fl_lib/Electrical/Electrical Elements/Capacitor` |
| 电气参考 | `fl_lib/Electrical/Electrical Elements/Electrical Reference` |
| 电压传感器 | `fl_lib/Electrical/Electrical Sensors/Voltage Sensor` |
| 求解器配置 | `nesl_utility/Solver\nConfiguration`（名称含换行） |
| Simulink→PS | `nesl_utility/Simulink-PS\nConverter`（名称含换行） |
| PS→Simulink | `nesl_utility/PS-Simulink\nConverter`（名称含换行） |
| 阶跃源 | `simulink/Sources/Step` |
| 记录 | `simulink/Sinks/To Workspace` |

没有使用 `Specialized Power Systems` / `sps` / `powersys` 旧库。

端口探测得到的精确连接事实（对后续实现有用）：

- `Controlled Voltage Source`：`LConn1` 为电气正端，`RConn2` 为电气负端，`RConn1` 为 PS 控制输入。
- `Voltage Sensor`：`LConn1` 为电气正端，`RConn2` 为电气负端，`RConn1` 为 PS 输出。
- 不能把 PS 控制/输出接到电气 conserving port；会报“点输入只能创建符合相应物理建模域的连接规则”。

### 2.3 电路与求解设置

- 拓扑：受控电压源 → R(1 kΩ) → 输出节点 → C(1 µF) → 地；电压传感器并接 C；阶跃 0→1 V 在 t=0；`Electrical Reference` 作为地；`Solver Configuration` 接地。
- 参数：`R1=1000` Ω，`C1=1e-6` F。
- 求解器：`ode23t`，`StopTime=0.005` s，`MaxStep=1e-5` s，`RelTol=1e-6`，`AbsTol=1e-8`。
- MATLAB `-batch` 外层上限 300 s；本次实际返回 0。
- 输出：`To Workspace`，变量 `vout`，`Structure With Time`；实际返回在 `SimulationOutput.vout`，不是 base workspace 的同名变量。
- 采样：611 点。
- 波形：`...\engine-environment\raw\simscape_rc_trace.csv`
- 日志：`...\engine-environment\logs\matlab-simscape-rc.log`
- 模型清单/参数日志：`...\engine-environment\logs\matlab-model-inventory.log`

### 2.4 独立断言

| 量 | 独立期望 | Simscape 实际 | 绝对误差 | 结果 |
| --- | --- | --- | --- | --- |
| V(1 ms) | `0.632120558828558` V | `0.632120374930634` V | `1.84e-07` V | PASS（tol 5e-04） |
| V(5 ms) | `0.993262053000915` V | `0.993262248351354` V | `1.95e-07` V | PASS（tol 5e-04） |

实际输出：

```text
SAMPLES=611
V1_EXPECTED=0.632120558828558
V1_ACTUAL=0.632120374930634
V1_ABS_ERROR=1.8389792377782e-07
V5_EXPECTED=0.993262053000915
V5_ACTUAL=0.993262248351354
V5_ABS_ERROR=1.95350439713415e-07
ASSERT_PASS=1
```

该结果证明 MATLAB/Simscape 的**原生 RC 瞬态**可用；不证明开关 Buck、Simscape Electrical 器件模型、数字控制、Stateflow 协同或应用闭环。

## 3. 能力矩阵：引擎级 vs 应用级

| 层级 | analog | digital |
| --- | --- | --- |
| ngspice 引擎 | **RUN**：RC 瞬态，独立断言通过 | **NOT RUN**：未做 XSPICE/数字网表 |
| MATLAB/Simscape 引擎 | **RUN**：原生 RC 瞬态，独立断言通过 | **NOT RUN**：未做 Stateflow/数字控制 |
| Harder Power 应用多轨模型 | **NOT RUN / 未证明** | **NOT RUN / 未证明** |

说明：本报告只覆盖“引擎能求解一个最小 RC”这一层。四组合验收、Buck/LDO/load-switch 多轨、真实器件模型、闭环控制、应用参数回读与保存均未运行。

## 4. 关键文件与路径

根目录：`C:\Users\ffggf\.codex\worktrees\harder-power-deepseek-0cc4c81d\.harder-validation\engine-environment`

| 文件/目录 | 用途 |
| --- | --- |
| `downloads/ngspice-47_64.7z` | 官方归档（SHA256 见 §1.1） |
| `ngspice/ngspice-47_64/Spice64/bin/ngspice_con.exe` | 实际使用的 console 可执行文件 |
| `netlists/rc_step.cir` | 审计编写的 RC 网表 |
| `logs/rc_step.log` | ngspice 运行日志 |
| `raw/rc_step.dat` | ngspice ASCII 波形（5011 行） |
| `logs/ngspice-version.txt` | `ngspice_con -v` 输出 |
| `models/harder_engine_rc_smoke.slx` | 原生 Simscape RC 模型 |
| `raw/simscape_rc_trace.csv` | Simscape 611 点波形（time, vout） |
| `logs/matlab-simscape-rc.log` | Simscape 构建/求解/断言日志 |
| `logs/matlab-model-inventory.log` | 模型块类型、solver、R/C 参数 |
| `logs/matlab-version.txt` | MATLAB/Simulink/Simscape 版本与 license 探测 |
| `logs/engine-manifest.json` | 归档/可执行文件/网表/模型/波形的 SHA256 清单 |
| `logs/smoke-results.json` | 两套 RC 的期望/实际/误差/通过标志 |
| `matlab/build_simscape_rc.m` | 可复现模型构建/仿真脚本 |
| `matlab/probe_ports.m` / `probe_domains.m` | 端口/域诊断脚本（诊断用途） |

## 5. 非声明

- 不声明 ngspice 已接入 Harder Power 应用，或应用能自动调用它。
- 不声明 MATLAB/Simscape 已接入应用，或应用能自动生成/运行该模型。
- 不声明任何 analog/digital 四组合、Buck/LDO/load-switch 多轨、闭环或产品级结果通过。
- 不声明外部 ngspice 与 EDA 导出的 Ngspice 网表已经对齐；本测试是独立审计网表。
- 没有修改用户 EDA 工程、MATLAB 既有模型、硬件或全局配置。
