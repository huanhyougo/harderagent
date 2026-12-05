# Harder 电力树工作台实现报告（2026-12-05）

## 结论摘要

本轮在现有需求/研究/原理图工作台上新增了可用的电力树工作区、共享契约、SQLite 设计修订、分析/优化/测量/导出路由和只读 EDA 适配。工程判定使用确定性代码；解析估计、真实引擎运行、测量和 EDA 证据分开记录。

**没有完成完整 V1。** 本文件描述的是早期主流程快照；后续已接入安全回写桥和 ngspice averaged 闭环主优化（见 `POWER_OPTIMIZATION_INTEGRATION.md`），但真实嘉立创宿主实测、MATLAB/digital 主流程、真实用户工程读取和四组合验收 H 仍未完成。所有未完成项均在下方列明。

## 实际运行的检查

| 检查 | 结果 |
|---|---|
| `npm test` | **102 passed / 0 failed**（原有 80 + 本实现 15 项电源树测试 + 独立 closed-loop worker 7 项；worker 代码未由本实现修改） |
| `npm run typecheck` | 通过（包含独立 worker 已完成修复的 closed-loop 类型检查） |
| `npm run build` | Web 与后端构建通过；`power-read.js` 已纳入构建复制 |
| `python -B tests/browser_smoke.py` | 8 个原有浏览器场景通过 |
| `python -B tests/power_browser.py` | 7 个电力树浏览器场景通过（导入图、未知项、场景、分析、实物候选、设计副本应用、测量、导出、未保存草稿保护、移动端） |
| `npm run test:power-engine` | 实际探测 ngspice/MATLAB；结果见 `POWER_ENGINE_RUN_2026-12-05.json` |

浏览器截图：`POWER_TREE_WORKBENCH.png`、`POWER_TREE_ANALYSIS.png`、`POWER_TREE_MOBILE.png`。全部使用临时数据库、无模型凭据，不接触用户 EDA 工程。

## 已交付功能

### 契约和导入

- `packages/contracts/src/power.ts`：PowerGraph、独立 SequenceGraph、部件/引脚来源、场景、负载配置、冻结基线、分析、实物电容候选、优化、测量、EDA change。
- 校验重复 ID、阶段/负载级未知节点、矛盾电压范围、真实回流轨、去耦引用、源引脚引用、项目/设计/图哈希。
- 导入保留源对象 ID（含 rawPrimitiveId）、refdes、源哈希、未知器件和未解析负载；无明确类型/引脚映射时不按网络名猜。
- 支持 JLCEDA 4.1.109+ 实际 `components` 对象 + `pinInfoMap` 结构，也兼容旧数组；空/无连接结果明确失败。`waitForDocumentReady` 使用打开文档的 tab，不再无参调用。
- 去耦只接受“电源轨↔真实地/回流轨”的并联电容；串联、反馈、自举或未知回流不计入。外部源引脚显式映射；实际输入电压不取 `vinMin`。

### 动态负载、场景与预算

- 场景支持工作状态、有限斜率脉冲（含卸载有限斜坡）和测量采样；校验有限值、单调时间、采样间隔、绑定、触发、窗口、时长/启停。
- 独立、同时、错峰场景具有不同行为：独立逐负载评估；同时/错峰按全局时间点聚合；禁用 profile 不计数。
- 同轨不同物理负载相加；同一物理负载的多个 profile 视为备选，不重复相加。
- 动态电流轨迹在真实事件/中点采样，按完整幅度而不是 `event±1e-12` 差分；有限测量斜坡 0→1 A 可得到约 1 A 的跃迁。
- 功率上游传播按级效率、空闲损耗、LDO 压差/静态电流换算；不同电压电流不直接相加。共享上游同时分支按功率求和，并保留未知下界。

### 分析判定

- 输出稳压器输入/输出/电流/UVLO/dropout、电源轨容量、电感饱和峰值和 RMS 热额定分别判定，制造条件缺失保持未知。
- 有效电容含容差/温度/偏压/ESR/ESL；ESL 并联按并联支路合并。额定电压和轨最大电压任一缺失不放行。
- 跌落/纹波/过冲只是条件性解析边界；闭环恢复时间没有用 `3RC` 冒充，始终需要闭环模型/实测；未知路径不按 0。
- 相位/增益裕度只接受导入/数据表/测量频响，多处穿越取最差；无穿越/限值缺失/不稳定分别处理。负载阶跃不能生成相位裕度。
- thetaJA 结温仅作条件性估计；LDO 用 `(Vin−Vout)·Iout+Vin·Iq`，Buck 保留效率/空闲损耗未知；数值 Tj 没有限值也不判通过。
- 启动浪涌在输入节点按效率/静态电流换算，检查 `maxInrushA`、`maxInputCurrentA`、`maxStartupMs`。
- 上电序列检查真实 PGOOD→EN 网络、传递延时区间、最小/最大延时、反向依赖和环路，给出节点级诊断。
- 解析结果 `verified` 始终为 `false`；`status=pass` 也不冒充实测或闭环通过。

### 优化、应用、撤回

- 只对显式解锁的电容尝试候选；候选必须是实物数据（MPN/容量/ESR/ESL/耐压/容差/温度/偏压）。纯数值扫描标记未验证且不能应用。
- 任何硬失败（含既有失败、节点级恶化）都会拒绝候选；修改输出电容后旧环路频响失效；`requireStableBeforeApply` 要求环路 pass，否则候选只能是 unverified，应用路由也拒绝。
- 应用先校验基线设计/图哈希/场景/物理数据，再在原子事务内写设计副本、change、复验 run 和 replay。失败不改变当前设计。
- 撤回只处理本应用最近 applied change，并核对当前 id/哈希等于预期后态；用户手工修改后返回 409，不覆盖。

### 测量

- CSV 保留原始文本；列单位（s/ms/us、V/mV/uV、A/mA/uA、W/mW、Hz/kHz/MHz、°C）规范化并记录 raw/canonical unit。空单元格、未知单位、非递增轴拒绝。
- 支持时间与频率轴；观察窗口、带宽、探头、环境、负载、输入电压、量程和时间对齐参与条件匹配。不同设计修订在条件完全一致时可做前后对比；不匹配只并排。
- 输出绝对差值单位与百分比相对差值；零基线显式标记，相对差值不伪造。

### 引擎与 EDA

- ngspice/MATLAB 可用性、能力级别和保真度显式；固定二进制、无 shell 拼接、单级实验模型输入无静默默认值或裁剪；每次运行保留模型/日志并使用安全 artifact 路由。
- 实测环境：ngspice 未在应用默认路径找到；MATLAB R2024b 可用。`POWER_ENGINE_RUN_2026-12-05.json` 记录模拟/数字模板各一次：ngspice `unavailable`，MATLAB `completed` 但为**单级开环平均 ode15s**，不是 Simulink/Simscape，也不是多轨闭环，不能用于验收 H。
- 嘉立创只读桥：只读 part primitives、保留 raw primitiveId、JLCEDA 实际 pinInfoMap 解析、空连接失败。没有执行真实 EDA 工程读取；没有写入/保存/回读，`edaWrite` 始终 `unavailable`。

## 验收用例状态

| 用例 | 状态 | 证据 |
|---|---|---|
| A 多级 Buck→LDO/负载开关功率/电流预算 | 已实现并测试 | 手算 12 V 输入约 0.4715 A、5 V 约 1.0005 A、3V3 约 0.8000 A；API/分析测试 |
| B EN/PGOOD 顺序和序列环路 | 已实现并测试 | 环路/反向依赖 409/analysis fail，含 U1/U2 节点诊断 |
| C 去耦不足跌落违规，实物候选改善 | 已实现并测试（解析、非实测） | 150 µF 实物候选跌落 0.189→0.099 V；候选可应用但 verified=false |
| D 更大电容改善局部但上游/浪涌失败 | 已实现并测试 | 1000 µF 候选因 startup 硬限值被拒绝 |
| E 环稳/电感饱和/RMS/热独立失败 | 已实现并测试 | 三个域各自 fail，独立节点证据 |
| F 缺模型/寄生/热/负载不通过 | 已实现并测试 | `verified=false`，未知项/阻塞项保留 |
| G 导入/编辑/保存/重载/撤回冲突/测量条件 | 已实现并测试 | 原子 apply/undo、stale、requestId、浏览器草稿保护、测量条件 |
| H 模拟/数字模板在 ngspice/MATLAB 四组合 | **未通过** | ngspice 不可用；MATLAB 仅单级开环 ode15s；无 Simulink/多轨闭环；不能声称完成 |

## 未完成 / 限制

1. 嘉立创工程写入、保存、回读、冲突检测和真实 EDA apply/undo 未实现；当前应用仅写工作台设计副本。
2. 没有执行真实用户 EDA 工程读取；只完成静态 API 对齐、对象网表 fixture 和桥接修复。真实 bridge 仍需在用户授权的隔离工程中验证。
3. 引擎不是 V1 多轨模拟/数字闭环；MATLAB 平均模型不是 Simulink/Simscape；ngspice 单级开环也不是闭环。四组合 H 未通过。
4. 真实闭环模块由独立 worker 负责，尚未集成；本报告不评价其未完成代码。
5. UI 的器件类型/引脚角色修正尚未自动重建/插入新 ConversionStage；修正未知器件后仍可能需要重新导入/重建。这个缺口已在界面文案中保留，不宣称自动解决。
6. 没有真实负载波形/测量仪器；测量比较只处理用户提供的 CSV，无法推断真实工作负载。
7. 没有板级热/EM/PCB 场求解；thetaJA 仅是条件估计。
8. 没有真实浏览器截图之外的视觉基线比对；浏览器测试使用合成夹具。
9. 闭环 worker 的模型/指标修正仍在其 owned 路径；本实现未集成其 WIP，也不把其未完成功能算作交付。

## 第三轮复核修正

- 锁定对象改为整对象保护：电容 ESL/数量/降额/回流/引用、器件模型、阶段模型/路径、轨、负载、供电路径任一字段变化都拒绝；只允许单独切换 `locked`。`reconcileGraph` 不再隐式改写锁定父对象。
- 优化与 apply 共用 `capacitorEligibility`，同时检查电容、父器件、父级变换级和父轨锁定；MPN 替换清空旧库/符号/封装 UUID 并置 mapping=`unverified`，必须重新映射或独立替代审核。
- 有限脉冲卸载边加入事件；重叠脉冲明确拒绝。测量 hold 策略显式（last/zero），不再隐藏尾段。`scenarioRailSteps` 用场景输入电压而不是图nominal，并支持仅通过 `loadId` 关联的禁用 profile。
- UI 分开 graph/scenarios dirty 类别，混合保存被阻止；轮询只刷新 run，不用完整 workspace 覆盖草稿；结果只在当前 design+scenario 哈希匹配且草稿干净时显示；apply/undo/import 遇脏草稿拒绝。优化预校验错误有 UI 错误提示。
- 测量必须提供输入电压、场景哈希并绑定到当前设计已保存场景；轴单位必须显式且维度匹配；拒绝重复规范化通道；时间/频率轴不进入增益差值；绝对差值带单位、相对差值明确百分比。
- PowerService.close 变为有界异步 drain，等待活动任务写入 cancelled/interrupted 终态后再关 Store；测试用可控活动引擎任务验证 abort 与最终状态。
- 多颗异质 ESR/ESL 电容的集总标量明确标为受限近似并保持未知；相位跳变 >180° 或缺少适用条件时拒绝计算裕度，避免 wrapped phase 制造虚假裕度。
- 第 40/41 条实测反例已覆盖：10 µs 0→1 A 测量斜坡返回约 1 A 幅度；两路同时 1 A 负载通过共享上游按功率相加，场景 10 V 时上游阶跃相应增大；禁用绑定降低阶跃。

## 第四轮最终门禁修正

- UI 未保存状态改为独立 `graphDirty` / `scenarioDirty`，不再使用会被覆盖的单一类别。跨类别编辑在任何 state 变更前被拒绝；保存图/场景也检查另一类别；保存响应不会覆盖另一类别（另一类别必须先保存且独立）。
- 浏览器回归实际覆盖两种顺序：先加 profile 再改 U2 效率 → 图编辑与图保存均被阻止、profile 保留；先改图再加 profile → 场景编辑被阻止、图保存后 profile 数仍保留。保存后旧分析结果立即从当前视图消失。
- 产品界面统一为 **Harder Power / 电源树**；新增「展开电源树」将左侧对话栏收到 35%；移动端沿用工作区切换。静态分析默认不启动实验引擎，明确勾选才运行；不会在普通分析中自动拉起 MATLAB。
- 空 CSV 等预检错误改为 `onError` 显示，不再成为未处理 Promise。
- 便携 ngspice 实际尝试仍因本机临时文件/日志权限失败；MATLAB 单级 ODE 实际运行成功。两者都不能作为全链/闭环通过证据。证据 JSON 保留真实状态。
- 最终使用工作区 `.tmp-build` 作为 TEMP/TMP 构建，绕开用户 TEMP 的 esbuild 删除权限；未改工具链。

## U99 未识别连接器件修复

- `analysis` 现在扫描所有源派生对象，不只消费 `graph.unknowns`：`kind=unknown` 且有连接网络的器件、以及改类型后尚未生成 load/stage/decoupling 关系的器件，都作为未解析电气影响。未解析影响在**权威 demand 构造阶段**加入对应轨的 `directLoads`，因此匿名需求会递归传播到 VOUT_5 和上游 VIN_12，且 regulator/inductor/startup 使用同一 demand，不再出现下游节点 pass、上游 pass 的矛盾。预算降为 unknown、lowerBoundOnly、保留 refdes/源 primitiveId、产生节点和阻塞项；已知数值下界和已有 fail 仍保留。
- 只连接 GND 的未识别对象不被当作负载；外部输入没有上游、负载开关不需要转换效率等已知语义仍按各自模型处理，不制造无关阻塞。
- `PUT /power/graph` 对源派生未知项做校验：类型仍为 unknown 时必须保留 partKind；有已连接未解析引脚时必须保留 pinRoles。删除未知行返回 409，不能解除阻塞。
- 仅把 kind 改成 load/stage 而尚未重建关系时，分析仍把该对象标为未解析影响；UI 移除了“标记为已解决并保存”的删除按钮，改为打开关联器件/引脚修正事实。真正解析需要用户重建/重新导入相应关系。
- 新增 U99 导入→分析→删除未知行 API→改类型仍未知的回归测试；断言 VOUT_5 **和 VIN_12** 的预算与诊断节点均为 unknown、U1 regulator 与电感约束不能通过、优化候选不可应用。
- 已知数值基准（A 用例的 0.4715/1.0005/0.8000 A）保持不变；只有未知影响进入下界/状态，不篡改已知数值。

## 主要改动文件

- `packages/contracts/src/power.ts`、`packages/contracts/src/index.ts`
- `apps/server/src/power/{graph,scenario,analysis,optimize,measurement,engine,service}.ts`
- `apps/server/src/store.ts`、`apps/server/src/app.ts`
- `packages/eda-adapter/src/{power.ts,power-read.js,parts.ts,index.ts,hash.ts}`
- `apps/web/src/{PowerWorkspace.tsx,power.css,App.tsx,main.tsx,SettingsDialog.tsx}`
- `scripts/build.mjs`、`scripts/power-engine-check.ts`
- `tests/{power.test.ts,power-fixtures.ts,power_browser.py}`、`tests/fixtures/power-demo.json`
- `README.md`、`IMPLEMENTATION_PLAN.md`、本报告与引擎运行证据

## 结论

本轮交付了可运行、可审计的电力树分析/调优子集，修复了导入、未知传播、共享上游、场景波形、锁定/原子应用和测量单位等关键缺陷。它仍不是完整 V1：真实 EDA 写入、真实多轨闭环引擎和 H 四组合尚未完成，不能按完整验收通过报告。
