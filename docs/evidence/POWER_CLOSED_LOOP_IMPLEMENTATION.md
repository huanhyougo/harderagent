# Harder Power 闭环多轨引擎模板实现证据

- 日期：2026-12-05
- 范围：`apps/server/src/power/closed-loop/` 的自包含平均模型 API、实际 ngspice 闭环运行、单元/反例测试。
- 状态：**只完成 ngspice analog 有界闭环子集并实测通过**；ngspice digital、MATLAB/Simulink analog、MATLAB/Simulink digital 明确 `unsupported`，没有伪造结果。
- 边界：只改动了本任务拥有的新目录、新测试/夹具和本报告；未改 `engine.ts`、service、UI、共享契约、包文件或原始工作区；未提交；未触碰用户 EDA/硬件。

## 1. 导出 API（供 `engine.ts` 集成者使用）

入口：`apps/server/src/power/closed-loop/index.ts`

```ts
import type { LoadProfile, OperatingScenario, PowerGraph, SequenceGraph } from '@harderagent/contracts';
import {
  CLOSED_LOOP_CAPABILITIES,
  runClosedLoop,
  buildModel,
  UnsupportedInput,
  type ClosedLoopRequest,
  type ClosedLoopResult,
  type ClosedLoopTemplateConfig,
} from './closed-loop/index.js';
```

主入口：

```ts
runClosedLoop(request: ClosedLoopRequest): Promise<ClosedLoopResult>
```

`ClosedLoopRequest` 必须显式提供：

| 字段 | 含义 |
| --- | --- |
| `graph: PowerGraph` | 共享电力树；本实现只接受单一串联链 |
| `sequence: SequenceGraph` | 工程序列；仅在没有显式 `stageTiming.startS` 时用于取阶段实际起始延时 |
| `profiles: LoadProfile[]` | 实际负载配置；必须与场景绑定一致 |
| `scenario: OperatingScenario` | 场景时长、绑定、偏移/触发、输入电压 |
| `engine: 'ngspice' \| 'matlab'` | 当前只有 `ngspice` 的 analog 会执行 |
| `mode: 'analog' \| 'digital'` | 当前只有 `analog` 会执行 |
| `template: ClosedLoopTemplateConfig` | 显式源/路径/控制器/LDO/负载开关/时序/指标窗口；不填电气默认值 |
| `artifactsRoot: string` | 每次运行在其下创建独立 `closed-loop/<runId>/` |
| `signal: AbortSignal` | 取消/超时控制 |
| `enginePaths?: { ngspice?: string; matlab?: string }` | 必须显式给 ngspice 路径；不从 PATH 猜测 |

关键模板字段：

- `source`: `voltageV`、`resistanceOhm`、`inductanceH`。`voltageV` 必须与 `scenario.environment.inputVoltageV`（若给出）一致。
- `stagePaths`: 每个 Buck/LDO/load-switch 的显式串联 path `resistanceOhm`/`inductanceH`；负载开关非零 path L 会明确 unsupported。
- `buckControllers`: 每个 Buck 的 `referenceV`、`kp`、`ki`、`dutyMin/Max`、`initialIntegrator`；digital 还需显式 `sampleTimeS`。
- `ldos`: 显式 `referenceV`、`dropoutV`、`quiescentA`、`seriesResistanceOhm`、`seriesInductanceH`；LDO 是理想限压目标 + 串联 R/L，不代表 vendor 内部环路。
- `loadSwitches`: 显式 `ronOhm`、`quiescentA`；是电阻性 pass 模型。
- `stageTiming`: `stageId`、`startS?`、`softStartS`；无 `startS` 时从 SequenceGraph 取实际延时。
- `loadPaths`: 每个负载显式 `resistanceOhm`、`transitionSlewAps`。
- `loadModes`: 当前只允许 `{ mode: 'constant_current' }`；功率型负载必须被拒绝，不能静默换算成恒流。
- `metrics`: 每个输出轨显式 `nominalV`、`analysisStartS`、`steadyStartS/EndS`、`recoveryBandV`、`recoveryHoldS`、`recoveryMaxS`。
- `simulation`: `traceStepS`、`maxStepS`、`relTol`、`absTol`、`loadStartupRampS`。
- `initial`: 当前只接受 `{ mode: 'zero' }`。

`ClosedLoopResult` 主要字段：

- `status`: `completed | failed | unsupported | cancelled | timeout`
- `metrics`: `source`、`rails`、`loads`、`stages`、`coverage`
- `inputHashes`: graph/sequence/profiles/scenario/template/model 的稳定 SHA256
- `artifacts`: `input.json`、`model.json`、`hashes.json`、`netlist.cir`、`ngspice.log`、`trace.csv`
- `tracePath`、`channels`、`assumptions`、`warnings`、`version`
- `scope: 'single_series_chain_average'`
- `unsupportedReason` / `error`

保守能力矩阵：

```ts
CLOSED_LOOP_CAPABILITIES
// ngspice:analog  supported
// ngspice:digital unsupported
// matlab:analog   unsupported
// matlab:digital  unsupported
```

集成者只应在 `status === 'completed'` 时把 metrics 当作本次运行证据；`unsupported` 必须原样呈现原因，不能回退到公式或另一引擎结果。

## 2. 已修正的物理模型

### 2.1 电容支路

每个 `Decoupling` 条目现在是独立的 shunt 支路：

```text
rail ── L_esl ── R_esr ── C_eff ── return rail
```

- `C_eff = nominalF * quantity * (1-tol/100) * (1-temp/100) * (1-bias/100)`。
- 同一 entry 的相同并联单元用 `C*q`、`ESR/q`、`ESL/q` 表示；不同 entry 不再被折叠成一个 ESR/ESL。
- 源输入电容也走同一支路，源 ESR/ESL 不会被删除。
- 电容 ESR/ESL **不再**进入 Buck 电感/负载串联路径，因此不会产生额外 DC 负载跌落。
- 回流轨必须显式且在本固定链/地中；未知回流拒绝。
- 负载开关 rail 的电容 ESL 仍按独立支路建模；负载开关自身的 path L 非零会明确 unsupported。

### 2.2 变换级

- Buck：平均开关节点 `d*Vin`，串联电感 + path R；输入电流 `d*iL`；连续 PI 控制器状态在 ngspice 中实现。
- LDO：`min(Vref, Vin-dropout)` 理想限压目标 + 显式串联 R/L；内部 vendor 环路、限流和稳定性未建模。
- Load switch：显式 `Ron + path R` 的电阻性 pass；无反向阻断/栅极电荷模型；path L 明确拒绝。
- 平均模型不含开关纹波、死区、二极管反向恢复、热、EMI、PCB 传输线。

### 2.3 负载

- `LoadProfile` 的 finite-slew 语义与现有 `scenario.ts` 对齐：pulse 以 `startCurrentA` 为起始/回落值，按 `slewAps` 到 `endCurrentA`；`holdPolicy` 对 measured samples 生效。
- 启动时从 0 按 `loadStartupRampS` 到第一个实际 current，不隐式硬切。
- 当前有界实现每个负载只支持一个 pulse；多 pulse/重叠会明确拒绝（契约也禁止重叠语义）。
- `operating_states` 需要显式 `transitionSlewAps`；`measured_samples` 需要显式 `holdPolicy`。
- 只有 `constant_current` 被支持；`powerW`-only 负载拒绝，不按 nominal 电压静默换算。

### 2.4 拓扑/未知项/场景

- 只支持：一个 `external_input` → 单链 1–3 个 Buck/LDO/load-switch → 每轨多个负载/电容。分支、多源、链外负载、缺失电容/路径/控制器都会 `unsupported`。
- 阻塞未知项位于已使用非源节点时拒绝；源级 `inputRailId`/`ioutMaxA` 因源模型不消费该字段而作为显式 warning 保留。源电流能力没有被模型执行。
- `scenario` 的 disabled binding 会产生 warning，不会静默当作启用。
- 显式 `stageTiming` 优先；缺失 `startS` 时才使用 SequenceGraph 的实际延时。PGOOD/EN 逻辑和完整上电序列动态不在本平均模板内。

## 3. 轨迹与指标修正

- `readTrace`：只允许一条 `time` 表头；其后每个非空数据行必须恰好 `1 + channels` 列且全部有限；不再跳过坏行。精确重复时间戳按“保留最后一行”处理并写注释；时间倒退拒绝。
- `windowStats`：所有分析/稳态窗口必须被轨迹完整覆盖；均值和 RMS 使用线性分段精确积分，不做采样点算术平均；窗口端点插值，空/反向/越界窗口抛错。
- `recoveryMs`：只接受从恢复进入点起整个 `recoveryHoldS` 都在 trace 和 deadline 内的恢复；显式覆盖 never-recovers、after-deadline、ends-before-hold、边界点。
- Source 稳态窗口使用各 rail steady 窗口的**交集**，不是并集；无交集直接失败。
- 指标：
  - `minV/maxV` 分析窗口
  - `steadyMeanV`
  - `steadyAveragedResidualPpV`（**不是** switching ripple）
  - `droopV`/`overshootV`（pulse 事件窗口，相对固定 nominal）
  - `recoveryMs`/`recoveryVerified`
  - 源 `minV/maxV/steadyMeanV/peakCurrentA/startupPeakCurrentA`
  - Buck `averagedInductorPeakA`/`averagedInductorRmsA`（**不含** switching ripple，不作为饱和验收）
- `coverage` 明确报告 trace 起点/终点和 `startupCoverageComplete`。ngspice 本次 trace 从 `2e-8 s` 起，因此 startup coverage 为 false；没有用 `analysisStartS` 隐去这一点。

## 4. 实际运行证据

### 4.1 引擎

- 便携 ngspice：`C:\Users\ffggf\.codex\worktrees\harder-power-deepseek-0cc4c81d\.harder-validation\engine-environment\ngspice\ngspice-47_64\Spice64\bin\ngspice_con.exe`
- 版本：`ngspice-47`（实际 `-v` 返回；归档 SHA256 见既有引擎环境报告）
- 每次运行使用独立 `TEMP/TMP`，避免共享 TEMP 的临时文件错误；子进程 `windowsHide`。

### 4.2 基线 / 电容候选 / 高 ESR

固定树：12 V 源 → U1 Buck 5 V → U2 LDO 3.3 V → U3 负载开关 3.3 V_SW；R2/R3/R4 负载；C1/C2/C3/C4 去耦。场景时长 20 ms；R3 在 12–14 ms 从 0.2 A 有限斜率到 0.7 A 再回落。

实际运行（`baseline-candidate.json`）：

| 量 | 基线 | C4 10 µF→22 µF 候选 | 高 ESR 反例（C4 ESR=0.5 Ω） |
| --- | --- | --- | --- |
| R3 droop | `0.15475711 V` | `0.14481025 V` | `0.14949441 V` |
| R3 overshoot | `0.03819390 V` | `0.02880874 V` | `0.03406641 V` |
| R3 recovery | `0.03657194 ms` | `0.03969154 ms` | `0.03453523 ms` |
| 3.3 V_SW 稳态均值 | `3.27399920 V` | `3.27399920 V` | `3.27399920 V` |
| 源 min | `11.8788486 V` | `11.8991601 V` | 未单独记录 |
| 源峰值电流 | `1.02899915 A` | `0.93873594 A` | 未单独记录 |
| 源启动峰值 | `27.2118974 A` | `27.2118974 A` | 未单独记录 |

结论（只限该实测场景）：

- 改一个电容 C4 确实使 R3 droop 下降约 **6.4%**、overshoot 下降约 **24.6%**；这是 solver 实际输出，不是阈值承诺。
- 源峰值电流同时从 `1.029 A` 降到 `0.939 A`；启动峰值不变；存在上游/启动侧效应，不能只看下游 droop。
- 高 ESR（0.5 Ω）保持 3.3 V_SW **稳态均值完全不变**（`3.27399920 V`），但 droop 变化约 `5.3 mV`，说明 ESR 在 shunt 支路中确实影响有限边沿，而不是 DC 串联压降。
- 恢复时间候选略变长（`0.0366→0.0397 ms`），没有把 droop 改善写成所有指标改善。

### 4.3 证据文件

- 基线/候选/高 ESR 的 netlist、trace、input/model/hashes 绝对路径与逐文件 SHA256，
  全部记录在 `.harder-validation/closed-loop/test-artifacts/comparison/baseline-candidate.json`
  的 `artifactHashes` 中（每次测试生成新的 run 目录，因此以该清单为准）。
- 内容哈希：基线 trace `7387677796c7797254d046b105fdbb4f7d1b2423ddfe6f5c6544219c0dfabd1a`；
  候选 trace `186f2ae88ba346d7de2b2c1c906ce0b8e06cd317eca76fe664e3cd843a919365`。
- 每次 run 的固定文件为 `netlist.cir`、`ngspice.log`、`trace.csv`、
  `input.json`、`model.json`、`hashes.json`、`channels.json`；`hashes.json`
  含实际 executable 路径和引擎版本。

## 5. 测试状态

执行：

```text
npm run typecheck        -> exit 0
npm test                 -> 101 tests, 101 pass, 0 fail
node --import tsx --test tests/power-closed-loop.test.ts -> 7 pass
```

新增测试覆盖：

- 未知/不支持：负载开关 path L、powerW-only 负载、阻塞未知项、数字 ki=0、数字 ngspice 生成器。
- 电容：源/轨 shunt 支路、ESR/ESL 保留、DC 不产生额外 ESR 压降、有限边沿 ESR 变化。
- 轨迹：坏行/非有限/错误列拒绝、精确重复时间处理、窗口覆盖、空窗口、线性时间积分与网格无关性。
- 恢复：never-recover、after-deadline、ends-before-hold、边界。
- 实际 ngspice：基线/候选/高 ESR、输入/模型/产物 SHA256、source 交集窗口、LDO 不产生虚假饱和指标。
- 支持矩阵：ngspice analog 支持，其余三格显式 unsupported。

## 6. 明确未完成 / 不可声明

- **ngspice digital**：旧的 sample/hold + 脉冲积分不是理想离散 PI + hold；已删除该生成路径，明确 `unsupported`。没有数字 ngspice 实测结果。
- **MATLAB/Simulink analog**：没有把同一 DAE 电容支路网络忠实移植到 Simulink/Simscape；此前 RC 冒烟和 S-function/ode15s 不能作为闭环验收。明确 `unsupported`，没有 MATLAB 闭环实测结果。
- **MATLAB digital**：没有忠实的离散 Simulink 控制器 + 同一网络；明确 `unsupported`。
- 本模板是**单链平均模型**，不覆盖分支拓扑、多源、PCB 传输线、热、EMI、开关纹波、二极管恢复、LDO vendor 稳定性、load-switch 反向阻断或源容量执行。
- 平均 residual 不是 switching ripple；平均电感峰值/RMS 不是饱和验收；step 响应不产生 phase margin。
- 源 `ioutMaxA` 不参与模型；source peak 只报告，不判定容量通过。
- 未修改/未集成 `engine.ts`；另一 worker 需要按上述 API 接线并自行决定产品状态展示。

## 7. 文件清单

新增：

- `apps/server/src/power/closed-loop/index.ts`
- `apps/server/src/power/closed-loop/types.ts`
- `apps/server/src/power/closed-loop/model.ts`
- `apps/server/src/power/closed-loop/trace.ts`
- `apps/server/src/power/closed-loop/ngspice.ts`
- `apps/server/src/power/closed-loop/process.ts`
- `apps/server/src/power/closed-loop/hash.ts`
- `tests/power-closed-loop.test.ts`
- `tests/power-closed-loop-fixtures.ts`
- `docs/evidence/POWER_CLOSED_LOOP_IMPLEMENTATION.md`（本文件）

未修改：`apps/server/src/power/engine.ts`、service/UI、共享 contracts、包文件、既有审计报告、用户 EDA/MATLAB 工程。
