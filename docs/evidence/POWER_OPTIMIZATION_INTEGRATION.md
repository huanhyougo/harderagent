# Harder Power 主优化闭环与 EDA 回写集成

日期：2026-12-05  
范围：隔离 worktree `C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d`。  
状态：**已整理合入原工作目录**。Codex 完成原目录构建、已合入源码 126 项测试及 15 个浏览器场景复核；仿真输出使用独立可写目录，细节与限制见 [合并记录](POWER_MERGE_2026-12-05.md)。下文开发阶段测试与 mock/adapter 证据不等于真实主流程回写端到端验收。

## 0. 当前分层状态

- **主分析/优化**：单外部源、分支 DAG 的 ngspice averaged 闭环已接入主 API。baseline 和显式候选调用同一 `runClosedLoop`，异步冻结图/序列/profiles/scenario/template/阈值/engine 配置；支持预算、取消、重启恢复、每候选持久化。
- **数字 ngspice**：有限孔径 sampled PI/hold 近似，不是 exact ZOH 验收。Codex 独立 100 拍恒正/负误差测试记录最大积分差 `9.3e-5`；不宣称绝对精确。
- **MATLAB/Simulink**：analog 和 digital 均 `unsupported`；已有原生 `.slx` 产物，但模型仿真仍失败。实验性 `.ssc` resistor probe 不作为 MATLAB 闭环证据，也不改变支持状态。
- **legacy 实验引擎**：ngspice 单级开环固定占空比、MATLAB ode15s 单级平均模型保留为实验入口，和主闭环分开显示；默认不自动启动。
- **受限 Power 写桥**：主流程只支持严格泛型值器件（真实 MPN 为空、无库/device 身份、可编辑 `Value`），同步写 `Value` 和物理参数。主流程未接真实换料或并联新增；adapter 单独支持非极性 2-pin 并联，但这不等于主优化 API 端到端能力。
- **通用原理图绘图/写入**：新电路自动绘图、通用宿主写入和通用撤回仍未实现；只有受限 Harder Power 写桥。

## 1. 主分析与主优化

### 已完成

- `AnalysisRun` 持久化显式 `closedLoopConfig`（engine/mode/template/limits）和 `closedLoop` 证据；模板可保存/编辑，不填写虚构电气默认值。
- 主 API 与 legacy `engineRuns` 分开；legacy 不替代闭环。服务端以 `CLOSED_LOOP_CAPABILITIES` 为准，MATLAB 等不支持组合不启动替代 solver。
- `POST /power/optimizations` 带 `closedLoop` 时异步排队并返回 202；冻结 graph/sequence/profiles/scenario/template/阈值/engine 配置。
- baseline 后对离散实物候选调用同一模板；每完成一个候选立即持久化 proposal/raw evidence。
- 最多 3 个候选、`maxDurationMs` 总预算从任务开始计算（含 baseline）；用户取消和预算耗尽分开记录，已完成的候选和 raw artifacts 保留。
- 持久化 queued/running/cancelling/completed/unknown/failed/cancelled/interrupted；重启把未完成标为 interrupted + recoveryRequired。
- proposal 保存 baseline/candidate 闭环 evidence、绝对/相对差值、硬限值违规、覆盖缺口、原始 artifact、`verificationScope=averaged_transient`、`verifiedOptimization=false`。
- 比较覆盖源/轨/负载/级指标；无 recovery、无事件、无阈值、空载旁支轨、startup 覆盖不足均不能通过；已知解析 fail（capacitors/thermal/loop/startup 等）与 unknown 分开保留。
- 检查 engine/mode/version、sequence/profiles/scenario/template 假设和节点集合；graph/model 因候选改 C 变化，不要求全部 hash 相等。
- 应用校验完整 designId/revision/requirement、graph/sequence、基线分析和 CL 冻结身份；仅改 sequence 的旧候选被拒绝。闭环候选应用后在新 design revision 上重新排队复验，不复用旧 baseline。
- U99 等源派生未知项继续在权威 demand 构造阶段传播，下游/上游预算和诊断节点一致 unknown。

### 未完成/未验证

- 主流程未独立运行 MATLAB；MATLAB analog/digital 仍 unsupported，原生 `.slx` 失败。
- ngspice digital 只是近似，不是 exact ZOH；主流程未把它标为 exact。
- 相位裕度、开关纹波、板级热、vendor loop、完整 EN/PGOOD 时序仍不在 averaged transient 证据内。
- 主优化 API 到真实嘉立创宿主的端到端链路没有通过；不得用 adapter 的隔离桥结果替代。

## 2. EDA 安全回写

### 主流程已实现

- 通过 `createPowerEdaWritebackProvider` 接入；`packages/eda-adapter/src/index.ts` 导出。
- 只读导入要求显式 `hostProjectPath`，并在**保存设计前**读取写桥 snapshot；读桥/写桥按 page + raw primitive ID 逐器件比较 refdes、MPN、库身份、属性、引脚网络和 noConnect。只允许读桥附加的 `PageName` 元数据差异；任一真实事实不同返回 `power_eda_source_mismatch`，不保存半个导入。
- 写桥 canonical baseline 按 designId 冻结/继承；宿主写入成功后新 design 绑定新 baseline，旧 baseline 保留审计。
- apply 前必须调用独立 preview API；previewId 绑定 design/proposal/target 并持久化，apply 必须带 `edaPreviewId`；请求 target 与 preview target 不一致拒绝。
- 写桥 apply 串行，校验 saved/reopened/closed/topology/properties/nets/BOM；失败保留 recovery token/target。
- `hostChangeToken` 契约上限 4000；测试用 450 字符 token 覆盖真实签名长度。
- DB 失败会调用 bridge undo，并检查 status、saved/reopened/closed、properties/nets/topology/BOM 和还原 hash；补偿不完整保存 `power_eda_recoveries`，不谎称成功。
- undo 先实际撤回宿主并验证，再撤 DB；宿主已撤但 DB 失败单独记录。generic apply 保持真实 MPN 为空、库身份不变，并同步 `Value`；不会把候选标签写成 MPN。
- 宿主真实元件的 MPN/库身份也参与泛型判定，工作台删除字段不能绕过；带 MPN/库映射器件的改值/换料明确拒绝。

### 真实隔离桥证据（adapter 范围）

Codex 独立运行真实桥全部 18 步成功：

- 证据：`.harder-validation/eda-writeback/live-2026-12-05T11-50-02-534Z/live-result.json`（保留在 worktree，未复制用户数据/凭据/大波形到项目）。
- 覆盖：fixture 创建/保存 → 读取 → preview → 值变更/非极性 2-pin 并联新增 → 保存关闭重开回读 → 故意手改产生冲突并拒绝 → clean undo → 并联新增撤回 → final audit 通过。
- 边界：这是 adapter/隔离工程证据，**不是主优化 API → 真实宿主主链验收**。主流程写回仍只支持严格泛型值器件。

## 3. 验证状态

- 最新 main-round3 修复已写入；整理时 `npm run typecheck` 通过。
- 早前本地主 targeted 测试和真实 ngspice 主 API 测试通过；最近一次全仓测试在 worker 并行编辑期间出现 engine worker 闭环用例失败，不能视为最终结果。
- 最终 `npm test`、构建、主 API 真实 ngspice、浏览器和合并验收由 Codex 在停止 worker 后独立执行；本文件不声称这些最终检查已通过。
- 原工作区 96 文件与 baseline SHA 一致；实际合并保留已有用户改动和原始 3 张 P1 截图，不复制工作树历史截图重写。当前改动未提交、未暂存、未推送。

## 4. 本轮文档整理

只修改：

- `README.md`
- `IMPLEMENTATION_PLAN.md`
- `docs/evidence/POWER_OPTIMIZATION_INTEGRATION.md`

未新增代码、未启动服务/EDA、未跑耗时测试或浏览器、未更新截图。

## 5. 相关证据

- [早期电源树实现报告](POWER_TREE_IMPLEMENTATION_2026-12-05.md)
- [真实引擎运行记录](POWER_ENGINE_RUN_2026-12-05.json)
- [EDA/引擎能力审计](POWER_EDA_ENGINE_CAPABILITY_AUDIT.md)
- 真实桥隔离验收：`.harder-validation/eda-writeback/live-2026-12-05T11-50-02-534Z/live-result.json`

## 6. 不得声称

- 不声称 MATLAB/Simulink 闭环可用；不把 `.ssc` resistor probe 当 MATLAB 闭环证据。
- 不声称 ngspice digital 是 exact ZOH；只承认有限孔径近似及 `9.3e-5` 独立误差记录。
- 不声称主优化 → 真实嘉立创宿主主 API 已端到端通过。
- 不声称主流程支持真实换料/并联新增；adapter 的 2-pin 并联能力单独列出。
- 不声称通用原理图自动绘图、通用宿主写入或通用撤回已完成。
- 不声称整个 V1 或最终全仓测试已通过；最终复核由 Codex 合并后执行。
