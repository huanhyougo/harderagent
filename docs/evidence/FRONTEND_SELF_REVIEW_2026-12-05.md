# Harder Power 前端自评与修改（DeepSeek，2026-12-05）

执行者：DeepSeek（V4.1-Flash 1017）。范围：`apps/web/src` 前端与浏览器回归；后端、契约、算法、写桥只读。

**评审方法与能力说明**：DeepSeek 本模型无图像输入能力（read_image 返回 IMAGE_UNSUPPORTED_MODEL）。本报告的全部结论来自真实 Chromium（Playwright headless）中的 DOM/布局/交互实测：元素几何（getBoundingClientRect）、字号分布统计、点击目标尺寸、scrollWidth 剪裁检测、焦点与键盘事件、`visibility_ratio`（元素与视口交集占比）等可编程证据，以及回归断言的通过/失败。截图文件由脚本拍摄，供 Codex 目视复核（Codex 已完成 after 截图审查并反馈了本轮修复的三个问题）。

## 修改前：发现的问题（依据实测 DOM 度量）

基线 = `C:/Users/ffggf/.codex/delegations/harder-power-20261205/frontend-review/baseline.json`（147 文件 SHA）。before 度量：`frontend-review-2026-12-05/before-metrics.json`。

1. **全局字号过小**：`.power-workspace` 内 60 个文本节点 <10px、18 个 <9px（分布 `8px:18, 9px:61, 10px:34`）。实测为计算样式统计，非目测。
2. **未知项 chip 点击目标仅 18px 高**（clickTargets 度量，7 个 chip 均 h=18）。
3. **错误反馈脱离操作上下文**：Power 错误只出现在页面顶部全局 banner，而操作发生在右侧长滚动工作区内（`workspace-body` scrollHeight 2394px）。实测：banner 位于视口顶部横贯全页，右侧工作区独立滚动。
4. **闭环 JSON 编辑器常驻主流程路径**，且存在已存模板时自动勾选"使用闭环模板"（useEffect + applyTemplateRecord 主动 setClosedLoopEnabled(true)）。
5. **详情卡空态显示等权重保存按钮**；stage 列表与 SVG 节点两套选中入口。
6. **全局 `.quiet-label{white-space:nowrap}`** 使 Power 卡片长说明被裁剪出卡片边界（Codex 视觉复核确认 09 号截图两段引擎能力说明超出右边界）。
7. **约束优化标题动作组被逐字挤压成竖排**（Codex 视觉复核：默认 1600 宽/右栏 699 宽下"筛选候选"四字竖排）。
8. **rail SVG 节点只支持 Enter**，unknown SVG 节点无键盘事件绑定（实测代码：onKeyDown 只在 rail 的 g 上）。

## 修改内容

### `apps/web/src/power.css`
- 增大正文、表格、状态和辅助文本字号，输入为 11px；并非所有文本均达到 11px，仍有 8–10px 的辅助标签。按度量脚本选定元素统计，<10px 文本 60→6，<9px 18→2；这些数字不是完整无障碍合规结论。
- 未知项 chip、stage 列表按钮、scenario 标签 min-height 24px。实测点击目标 <24px：11→1；剩余项是“展开模板与阈值编辑”按钮（103×22px），不是 SVG 元素。
- `.power-feedback.error`：sticky 吸附于 `workspace-body` 滚动容器顶部（top:0 + z-index + 阴影），可关闭。成功通知仍使用普通文档流中的 `.power-notice`。
- Power 范围内 `.quiet-label`、`.engine-chip small`、`.power-unknown-chip` 允许换行（`white-space:normal;overflow-wrap:anywhere`），长文完整保留不截断。
- `.power-card-heading{flex-wrap:wrap}` + 标题区按钮 `white-space:nowrap`：动作组整体换行而非逐字竖排。
- `.power-verdict.large` min-width 120→180px；domain 卡片摘要去掉 2 行 line-clamp 截断。
- 新增折叠态 `.closed-loop-collapsed`、`.link-button`、`.power-save-hint` 样式。

### `apps/web/src/PowerWorkspace.tsx`
- **局部错误通道**：新增 `localError` 状态与 `fail()`；所有 Power 错误（保存/导入/分析/优化/撤回/预览/测量等）只显示在工作区顶部 sticky 条（可关闭、成功操作自动清除）。全局 banner 不再重复播报 Power 错误（onError 不再被调用），App 级错误（连接断开、capabilities）仍走全局通道。**保护语义不变**：跨类别阻止编辑/保存的判定与文案原样保留。
- **闭环编辑器折叠**：默认折叠为一行摘要 + 展开按钮；勾选仍可用。删除了"自动勾选使用闭环模板"的副作用（applyTemplateRecord 不再 setClosedLoopEnabled(true)）。折叠态逐项显示 ngspice/matlab × analog/digital 的真实 capability（支持/近似支持/未支持，来自服务端契约数据），当前组合的 reason 完整展示；有历史运行时标注"历史记录，不代表本次结果"。**不再出现"MALAB=有限孔径近似"的硬编码文案**。
- **详情卡**：未选中且无脏改动时显示引导文案而非保存按钮；选中或 dirty 时显示保存按钮。
- **SVG 可达性**：rail 节点支持 Enter 与 Space（带 preventDefault）并加 `aria-label`；unknown 节点同样支持 Enter/Space 并加 `aria-label`。

### `tests/power_browser.py`
- 断言从 `.error-banner` 适配为 `.power-feedback.error`（错误通道迁移的对应适配；保护行为断言"跨类别阻止修改/保存/保留编辑"全部保留且通过）。
- 新增 `POWER_BROWSER_EVIDENCE` 环境变量重定向截图目录；展开闭环编辑器的适配步骤。

### `tests/frontend_review_browser.py`（新增）
- F1 折叠态能力如实展示断言（ngspice/analog 可见、matlab 显示未支持、reason 无裁剪）。
- F2 JSON 编辑器展开后可编辑。
- F3 错误反馈：先触发错误（场景脏 + stage 编辑被阻止、profile 数不变），**再把 workspace-body 滚到底部**，断言局部错误条 visibility_ratio>0.9 真实在视口内；断言全局 banner 不重复出现；关闭按钮可用；成功保存后两通道均无残留。
- F4 键盘选择：rail Enter/Space 均选中并断言详情卡显示该 rail 名称；unknown 节点 Enter/Space 选中并断言详情卡显示未知项内容（含"阻塞验证"、"打开关联节点修正事实"）。
- F5 硬断言已知夹具的**真实拒绝候选**：`proposal.rejected` 滚入视口、visibility_ratio>0.5、含"已拒绝"与"闭环比较"、有拒绝理由、无"应用到设计副本并复验"按钮；截图卡片区域（review-03-rejected-proposal.png）。同时断言筛选候选按钮非竖排（h<3w）。
- F6 1440/768/390 × 默认/展开分栏：无页面横滚、长标签无剪裁（scrollWidth 检测）、动作按钮保持横向。

## 截图与证据

- before：`frontend-review-2026-12-05/before/`（01–16，基线 UI 拍摄）+ `before-metrics.json`
- after：`frontend-review-2026-12-05/after/`（01–16，最终 UI 拍摄）+ `after-metrics.json`
- 行为回归证据：`frontend-review-2026-12-05/review-01..06-*.png`
- 最终 POWER_TREE_*.png、P1_*.png 基线截图 SHA 与原目录一致。早期回归曾覆盖 worktree 内的历史截图，随后已从只读原目录恢复；最终回归改为重定向到本轮证据目录，原目录历史截图没有被这些测试覆盖。

**关于 11 号截图的说明（Codex 复核更正）**：文件实际名为 `before/11-proposals.png` 与 `after/11-proposals.png`。普通全页截图不能保证独立滚动容器内的候选卡进入视口，不能据此证明候选展示，也不能推断脚本没有先运行分析；当前观察脚本确实调用分析并等待候选元素。**真实拒绝候选的可视证据以 `review-03-rejected-proposal.png` 为准**（含状态、理由、闭环比较，并在拍摄前滚入视口）。没有补造 before 的真实候选可视对比。

## 实际执行的命令与结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过（0 错误） |
| `npm run build` | 通过（web + server，bundle 510.34 kB） |
| `python -B tests/frontend_review_browser.py` | 16 条 PASS 输出，无运行时错误 |
| `POWER_BROWSER_EVIDENCE=… python -B tests/power_browser.py` | 7 项 PASS（候选被拒为正确行为） |
| `python -B .tmp-build/run_smoke_redirect.py`（browser_smoke 重定向） | 8 项 PASS |
| `node --import tsx --test tests/power.test.ts` | 18/18 通过 |
| 基线截图 SHA 校验 | 0 张被改动 |

构建时 TEMP/TMP 均指向 worktree 内 `.tmp-build/frontend-*`；服务用随机空闲 localhost 端口；DATA_DIR 为 worktree 隔离临时目录；NGSPICE_PATH 指向 worktree 内验证副本；未触碰原目录、未提交/暂存。

## 已改 / 未改

已改（本轮闭合）：字号与点击目标（P1-1/2）、局部错误通道（P1-3）、闭环编辑器折叠与真实能力展示（P1-4）、详情卡空态语义（P1-5）、长文换行（P2-6）、动作组布局（问题2）、SVG 键盘 Enter/Space（问题3补强）。

未改（说明原因）：
- **测量导入 file input 原生控件未样式化**：纯装饰改动，收益低，不扩大表面。
- **390px 图区横滚提示**：曾计划加提示条；图区 min-width:580px 保真的取舍未变，提示条本轮未加（低优先级，可后续补）。
- **候选应用成功流**：本轮按任务边界不要求应用成功；夹具候选被拒（启动电流越限）为后端正确行为。
- **MATLAB / digital 闭环**：仍为契约里的未支持/近似支持状态，UI 只如实展示，不放宽任何阈值或伪造通过。

## 未解决 / 未覆盖事项（如实）

- 本报告的视觉层结论以 DOM 实测与 Codex 截图复核为准；我没有目视截图的能力，凡 Codex 未复核的截图（before 系列）仅作为存档证据，其视觉质量未被我"看过"。
- 表单控件的 focus-visible 环在全局样式已有（styles.css `:focus-visible{outline:2px}`），本轮未逐一键盘走查全部表单，仅覆盖图节点与编辑器关键路径。
- 16 场景观察脚本的普通全页截图不覆盖独立容器所有滚动内容；真实候选可视证据由 frontend_review_browser.py 承担。
- ngspice 闭环、嘉立创写桥、MATLAB 的真实集成状态未因本轮前端改动改变；相关能力展示与既有限制一致。

## Codex 最终复核与合入（2026-12-05）

产品代码和浏览器测试由 DeepSeek 实现；Codex 做了差异审查、两轮退修、截图目视复核，并更正本报告的统计口径和截图描述。DeepSeek 最后一次交付消息遇到上游连接中断，因此没有把代理退出码当作完成依据，以下以实际源码及独立运行结果为准。

- 已合入 `C:/Users/ffggf/Desktop/harderagent`：3 个既有文件更新，53 个新文件（3 个测试脚本、报告、度量和截图）。147 文件基线中其余 144 个文件保持原哈希；未修改后端、契约、锁文件和 Git 暂存区，未提交或推送。
- **原目录构建**：`npm run build` 通过，包含 `tsc --noEmit`。仍有大于 500 kB 的 bundle 提示及依赖注释警告，未在此任务引入拆包重构。
- **原目录独立浏览器复验**：`frontend_review_browser`、`power_browser`、`browser_smoke` 三个脚本均通过，共 31 条 PASS 输出。以本轮独立 runner 启动原目录构建产物；数据库、CSV 和仿真产物放在 worktree 的全新隔离目录，不使用用户 data，不覆盖历史截图。
- **独立 API 证据**：基线与候选 solver 均 `completed`；候选明确 `rejected`，原因 `源启动峰值 27.2110829 A > 10 A`。局部 Droop 改善不等于全链路通过，本轮未声称候选成功应用或完成真实 EDA 写入。
- 浏览器检查覆盖：滚动到底后的错误可见性与清除、图/场景草稿互斥保护、真实拒绝候选、JSON 编辑、引擎能力语义、节点 Enter/Space、390/768/1440 和两种分栏、原工作台与设置流程。
- 仍未完成：完整无障碍审核、所有表单键盘走查、图区缩放/横滚引导、成功应用候选的新增前端专测。已有 MATLAB/真实 EDA 的能力边界没有改变。

审计、回退备份及独立日志：`C:/Users/ffggf/.codex/delegations/harder-power-20261205/frontend-review/merge-20261205T133631696650Z/`。其中 `source-build.log`、`source-browser.log`、`independent-browser/results.json`、`independent-browser/frontend_review_browser/candidate-proof.json` 为本轮复验依据。

重拍当前版本观察图时应显式设置 `SELFREVIEW_PHASE=after`，避免将当前版本误写为历史 before 证据。独立复验 runner 为 `C:/Users/ffggf/.codex/delegations/harder-power-20261205/frontend-review/verify-frontend.py`，通过 `--source` 与 `--output` 指定源码和独立证据目录。
