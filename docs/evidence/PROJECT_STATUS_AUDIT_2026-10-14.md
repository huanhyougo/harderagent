# 工程状态核查记录

核查日期：2026-10-14。代码基准：`38fedd4`。工作目录：`C:/Users/ffggf/Desktop/harderagent`。

本轮按用户授权核查当前实现并更新统一计划，保留已有文档改动，没有修复应用代码。结论以源码和本轮运行结果为依据；历史真实库、资料及图纸记录单独标注，不算本轮重新实测。

返回：[统一实施计划](../../IMPLEMENTATION_PLAN.md)。阶段状态、实施顺序和缺口关闭条件见该计划第 8、9 节。

## 1. 当前结论

工程已有可运行的本地工作台、模型连接设置、模块研究、候选比较、选型意图确认及已有嘉立创图纸预览。新增第一阶段尚未形成可追溯的结构化需求基线；附加约束设置、完整封装核验、新电路生成和检查修复仍未交付。

| 部分 | 已完成的基础 | 尚缺的能力 |
|---|---|---|
| P0 宿主验证 | 历史记录验证受支持版本、doctor、只读库及既有图纸读取 | 独立工程写入、实际引脚/焊盘映射、网表、保存重开和完整能力报告 |
| P1 工作台 | 工程、消息、修订、SQLite、SSE、取消、重启恢复、工程 JSON 导出 | 聊天与有效需求仍耦合；宿主能力展示尚非完整实时能力矩阵 |
| 模型接入 | OpenAI Chat Completions / Anthropic Messages、地址与密钥配置、模型列表、手填、工具回传探测、独立加密凭据 | 真实远程模型完整研究链路验收 |
| P2 研究选型 | 独立模块会话、最多 3 并发、预算、资料读取、候选独立电气参数、选择与确认重核验、部分成果保留 | 分类接口、逐字段证据、未知预算处理、通用锁定项、依赖成果传递 |
| P2.1–P2.4 | 可复用现有调度、集中确认、设置和结果界面 | 需求账本与基线、规则设置/快照、消息分类、变更影响、前置报告和设计摘要 Markdown |
| P3 预览 | 既有真实 SVG 单页/多页展示、缩放平移、刷新恢复、去背景网格 | 连接/布局计划、生成新图、宿主写入/回读、AI 批次撤回、原生工程与 BOM 交付 |
| P4 / P5 | 问题页显示未执行，未宣称检查通过 | 网表与 DRC、定位修复、整机样例、转 PCB 副本验证及完整交付 |

“已实现”只表示对应代码和限定范围的验证存在。浏览器流程通过不等于电路指标正确；选型意图确认不等于绘图条件满足；已有图纸预览不等于生成新电路。

## 2. 本轮实际运行

| 检查 | 结果 | 验证范围 |
|---|---|---|
| Node 环境 | `v24.13.0` | 满足项目版本范围 |
| `npm test` | 43/43 通过 | 存储、API、研究、确认、恢复、模型协议/凭据和 SVG 回归 |
| `npm run build` | 通过 | TypeScript、Vite 与服务端构建 |
| `tests/browser_smoke.py` | 8 个场景通过 | 工程与消息、阻塞与取消、刷新恢复、导出、设置、390px 布局 |
| `tests/research_browser.py` | 6 个场景通过 | 聊天派发 5 个模块、候选与证据、确认重核验、修订失效、移动端 |
| `tests/model_settings_browser.py` | 5 个场景通过 | 双协议模型列表/选择、工具回传、凭据进程重启/清除、失败手填、移动端 |
| 临时定向检查 | 3 个缺口复现、2 项已有契约行为核实 | 详见第 4 节；不计入上述 43 项回归 |

浏览器脚本通过 Python 动态导入调用原有 `main()`，仅在内存中将 `EVIDENCE` 指向系统临时目录，避免覆盖历史截图。各脚本使用临时数据库及自己的测试服务。模型响应来自本机 HTTP 替身，凭据测试使用测试密钥并实际调用 Windows DPAPI。

SQLite experimental 和构建中的注释提示未导致失败。原有自动化通过与本轮发现缺口并不矛盾：现有用例没有完整覆盖新增需求语义、接口分类和证据门槛。

本轮没有调用真实远程模型，没有运行嘉立创新图写入、保存重开、转 PCB、仿真或实物验证；没有改动用户真实工程、读取或回显其密钥。测试服务只清理自身进程。

## 3. 已完成部分的缺口与代码位置

以下编号与统一计划第 9.2 节一致。行号以本轮代码为准；所有问题尚未修复。

| ID | 证据位置 | 当前行为及影响 | 证据层级 |
|---|---|---|---|
| A01 | [store.ts](../../apps/server/src/store.ts)，105–124 行 | `submit()` 无条件递增需求修订、拼接消息并使整批研究失效。“继续”也会触发；有效研究内容仍保留，但不能继续作为当前修订成果使用 | 临时 SQLite 复现 |
| A02 | [research.ts](../../apps/server/src/research.ts)，64–69 行；[selection.ts](../../apps/server/src/selection.ts)，9–24 行；[契约](../../packages/contracts/src/index.ts)，6–13 行 | `lockedMpns` 中的候选已受保护，但自动漏锁检查仅覆盖 STM32/UCC/TPS/INA 等前缀；有效需求仍是文本，回答按问题文案匹配，缺稳定需求/问题 ID 与通用参数来源/历史 | 静态核查；不能据此认定所有其他型号一定丢失 |
| A03 | [selection.ts](../../apps/server/src/selection.ts)，53–71 行；[研究契约](../../packages/contracts/src/research.ts)，18–21 行 | 接口没有供电/数字/模拟/参考地类型；每条流入边的电压均与目标供电范围比较。负载未知量以 0 参与已知量求和，没有对应缺项结果 | 内存状态复现 |
| A04 | [research.ts](../../apps/server/src/research.ts)，209–223 行；[研究契约](../../packages/contracts/src/research.ts)，39–46 行 | 已验证候选来源和引用原文/页码/引用值；但 `citations` 可为空，确认所用 `candidateElectrical` 未逐字段绑定证据或公式。参数仍是模型提案，不能当作已核验电气事实 | 静态核查 |
| A05 | [SettingsDialog.tsx](../../apps/web/src/SettingsDialog.tsx)，49–71 行；[ResearchWorkspace.tsx](../../apps/web/src/ResearchWorkspace.tsx)，7–10、73–80 行；[运行时研究入口](../../packages/agent/src/research.ts)，17–46 行 | 已有连接设置和内置系统提示词；尚无用户附加约束 API、规则快照和版本化装配。默认界面仍展示“模块研究子代理”“开始/重新分发模块研究”等内部流程 | 源码及现有浏览器场景 |
| A06 | [research.ts](../../apps/server/src/research.ts)，239–261 行；[app.ts](../../apps/server/src/app.ts)，220 行起；[共享契约](../../packages/contracts/src/index.ts) | 当前集中确认保存的是选型意图；没有需求基线、独立三类就绪结论、前置报告或设计摘要 Markdown。现有导出为工程 JSON；需在新流程中落实确认、基线与事件的原子保存及请求幂等 | 静态核查 |
| A07 | [研究契约](../../packages/contracts/src/research.ts)，8 行；[research.ts](../../apps/server/src/research.ts)，183–187 行 | `mapping` 仅允许 `unverified`；`footprints_inspect` 返回已有元数据，没有读取封装几何和映射。返回理由固定写“真实封装已关联”，也应根据 UUID 是否存在区分 | 静态核查；没有真实映射通过证据 |
| A08 | [research.ts](../../apps/server/src/research.ts)，100–102、125–138 行 | 全部待执行任务进入并发队列，不按 `dependencies` 等待上游成果；传入子任务的是需求、当前任务和计划，未传入上游已完成提案。缺少依赖成果传递及限定问题的自动补充研究闭环 | 静态核查；最多 3 并发及失败保留已有回归 |
| A09 | [research.ts](../../apps/server/src/research.ts)，191–207 行；[parts.ts](../../packages/eda-adapter/src/parts.ts)，45–47 行；[sources.ts](../../apps/server/src/sources.ts) | 通用搜索明确不可用，仅返回库中的资料地址；计算仅支持 `divider`、`power`、`ldo_loss`；无扫描件 OCR；库存和价格保持 null。缺能力时应保留未知，尤其不能用此实现声称已满足“优先有货” | 静态核查；历史公开资料读取另有证据 |
| A10 | [宿主能力探测](../../packages/eda-adapter/src/index.ts)，17 行起；[schematics.ts](../../apps/server/src/schematics.ts)，65 行起；[共享契约](../../packages/contracts/src/index.ts)，15–25 行 | 能力探测主要读取安装与版本；图纸服务负责捕获预览。运行种类仍为 conversation/research，产物种类为 project-json/schematic-svg；未实现新图执行器、网表/DRC、原生备份或 AI 批次撤回 | 源码与历史预览证据 |
| A11 | [模型设置记录](MODEL_SETTINGS_REPORT.md)、[研究记录](P2_IMPLEMENTATION_REPORT.md)及本轮测试 | 本机替身已覆盖两种协议、工具回传及独立研究会话；未发现真实远程模型完成“需求—研究—集中确认—设计摘要”的通过证据 | 测试范围和证据缺口；不等于实际供应商不可用 |

现有确认文本明确说明“封装映射、关键参数及实际电路仍待核验”。A03/A04 影响选型检查的可靠性，不应误报为当前代码已经放行制造。未来绘图入口必须依据独立前置检查阻塞缺项。

## 4. 定向复现与保留的已有能力

通过 stdin 执行 `node --import tsx --input-type=module -`，直接调用当前 `Store`、`revalidateSelection` 和契约。仅使用合成数据；SQLite 存在新建临时目录中，关闭后核对目录范围再清理。没有向仓库新增测试脚本，也没有修改应用代码。

### 4.1 普通“继续”改变需求修订

在隔离工程提交“输入为 3.3 V”，结束该运行并保存当前研究，再调用 `submit(projectId, '继续', 1)`。实际输出：

```json
{"case":"continue_changes_requirement","before":1,"after":2,"requirement":"输入为 3.3 V\n\n继续","researchStale":true,"taskStatus":["stale","stale"]}
```

这确认 A01：当前存储无法区分聊天和需求变更。修正应在消息分类与服务端需求应用处完成，不能只修改模型提示词。

### 4.2 UART 信号按供电范围检查

构造一条 `UART TX` 接口，信号值 3.3 V，接收模块供电范围 4.5–5.5 V。实际输出：

```json
{"case":"signal_compared_to_supply","conflicts":["UART TX：3.3 V 超出当前候选供电范围 4.5–5.5 V"]}
```

该例只验证软件比较对象错误，不证明某颗真实器件能接收 3.3 V。信号兼容性还需独立的输入阈值、输出电平和工作条件；不能由供电范围直接代替。

### 4.3 未知负载没有预算缺项

构造容量 100 mA 的供电模块及一条电源边，下游 `demandMa=null`，电压范围相容。实际输出：

```json
{"case":"unknown_load","demandMa":null,"conflicts":[]}
```

当前检查只能判断已知负载是否超限，尚不能表达“总预算无法核验”。应保留已知负载求和，同时列出未知负载及其阻塞状态。

### 4.4 已有契约保护仍可复用

使用现有测试计划增加反向反馈接口，契约校验成功；将模块 `objective` 改为空白，契约拒绝。实际输出：

```json
{"case":"plan_contract_existing_guards","feedbackInterfacesAccepted":true,"emptyObjectiveRejected":true}
```

因此无需重做反馈接口表示或基本非空目标校验。待补的是分类电气语义、需求关联与实际依赖调度；不能将已有字段和校验误写为全部缺失。

## 5. 后续实施与验收

1. **P2.1**：先分离消息与有效需求，建立稳定 ID、来源和修订；补用户规则存储/快照及旧数据兼容。验收普通聊天不改变需求，参数更新保持 ID。
2. **P2.2**：复用现有主会话及研究调度，加入消息分类、统一规则版本、需求项关联和依赖成果传递。验收缺参自动研究、恢复不丢有效成果，建议不自动变成确认。
3. **P2.3**：补接口分类、未知项状态、逐字段证据、稳定问题 ID、变更影响和需求基线。一次集中确认满足条件即可记录基线，不另加形式审批。
4. **P2.4**：设置中交付用户附加约束；默认界面展示方案、必要问题和具体缺项；导出同快照的 JSON/Markdown，生成绘图前置报告。真实模型 API 全流程另行验收。
5. **P0 剩余能力 → P3 → P4 → P5**：先核实封装映射及最小宿主写入/回读/保存重开，再推进生成、检查修复、撤回及整机交付。P0 可独立推进，但缺项时绘图必须保持阻塞。

继续保持标准 API 优先；桌面打包、MCP 和 Coding Plan 后置。规划、约束提取与研究属于后台内置能力，用户只在设置中管理自己的附加约束，不能以修改提示词文档代替后端实现。

## 6. 沿用的历史证据

- [P1 基础实现](P1_IMPLEMENTATION_REPORT.md)：当时的工作台与存储验证。
- [P2 研究实现](P2_IMPLEMENTATION_REPORT.md)及[确认与聊天交接修复](P2_CONFIRMATION_DISPATCH_REPORT.md)：既有研究及后续修复范围。
- [真实库查询](P2_REAL_LIBRARY.json)与[公开数据手册](P2_PUBLIC_DATASHEET.json)：真实读取证据，本轮未重跑。
- [图纸预览](SCHEMATIC_PREVIEW_REPORT.md)与[去网格处理](GRID_PREVIEW_REPORT.md)：已有图纸读取和展示，不能证明新电路生成。
- [模型设置](MODEL_SETTINGS_REPORT.md)：双协议与凭据验证，明确区分本机替身与真实远程调用。

核查未运行新功能的验收，未创建第一阶段“通过”报告，也没有关闭 A01–A11。后续实施应更新相应条目并附实际结果。
