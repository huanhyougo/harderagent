# Harder Power 合并与复核记录

日期：2026-12-05（Asia/Shanghai）

## 结果

已把 DeepSeek 在隔离 worktree 中实现、经 Codex 审查的 Harder Power 改动合入 `C:/Users/ffggf/Desktop/harderagent`。这是工作目录文件合并，**没有 Git 提交、暂存或推送**，也不代表完整 V1 已完成。

- 合并阶段：更新 14 个已有文件、新增 50 个文件；之后补充本记录，并更新 README、实施计划与集成报告中的交付状态。
- 包含电源图/时序/负载/分析领域层、主优化服务、分支 ngspice 闭环、近似数字控制、受限嘉立创回写桥、界面、测试与文档。
- 没有复制 `node_modules`、用户 `data`、凭据、临时仿真环境、大型波形或失败 MATLAB 实验目录；锁文件保持原样。
- 96 个委派基线文件在合并前均与原目录一致。14 个目标文件先备份再写入；其余 82 个基线文件及原始 3 张 P1 截图保持不变。原有用户未提交/未跟踪内容保留。
- `.harder-validation/` 与 `.tmp-build/` 已加入忽略规则，不删除现有临时数据。

## 独立验证

| 检查 | 实际结果 |
|---|---|
| 合并前 worktree 类型检查、全套测试 | 通过，126/126，0 跳过 |
| 原目录 `npm run build` | 通过，包含类型检查；前端有大于 500 kB 的 bundle 提示，非构建失败 |
| 原目录源码全套测试，仿真输出置于独立可写目录 | 通过，126/126，0 跳过；不是仅运行 worktree 的另一份源码 |
| 原目录构建产物浏览器检查 | 电源工作区 7/7、基础工作区 8/8；独立数据库，无生产模型调用 |
| 浏览器真实闭环结果 | 分析、优化基线、候选的 ngspice 均 `completed`；候选因源启动电流 27.2110829 A 超过 10 A 被拒绝，没有强行应用 |
| 构建产物 | 包含 `power-read.js`、`power-write.js` 和原生 MATLAB 生成脚本 |
| 嘉立创真实桥 | 本轮之前由 Codex 独立复跑 18 步通过：保存/关闭/重开、手改冲突保护、修改与撤回、非极性两引脚电容并联新增与撤回。合并时未再次修改宿主工程 |

浏览器测试复用了项目断言，只把输出截图和测试数据库重定向到隔离目录；没有覆盖原项目历史截图。浏览器中候选被拒绝，故本次不是“UI 应用候选并真实回写嘉立创”的端到端成功证明。

### 必须保留的环境限制

直接以原目录为工作目录运行首轮 `npm test` 时，121/126 通过，5 个 ngspice 相关用例因写入 `Desktop/harderagent` 下日志出现 `Permission denied` 失败。**不能把该次运行写为全通过。**

随后仍使用原目录的测试文件、源码与依赖，仅把工作目录/仿真输出移到独立可写目录，全套 126/126 通过；原目录生成的服务构建产物也在独立 `DATA_DIR` 下完成上述浏览器验证。未放宽 ACL、关闭防护或更改系统权限。权限错误的系统根因未确认。

实际运行闭环需配置可执行的 `NGSPICE_PATH`，并确保 `DATA_DIR` 及仿真输出目录对求解器可写。`DATA_DIR` 包含应用数据库：更换目录会使用不同数据库，**不会自动迁移已有工程**。本次没有修改用户 `.env` 或搬迁原数据。

## 尚未完成

- MATLAB analog/digital 均保持 `unsupported`：已有可编辑 `.slx`，但原生闭环仿真仍失败；实验 `.ssc` 编译不算闭环完成。
- ngspice digital 为有限采样窗口近似，非精确离散/ZOH 认证；单源分支平均模型不包含开关纹波、厂商环路、板级热及完整上电时序。
- 主流程嘉立创写入只开放严格泛型 Value 器件；真实换料、带 MPN 改值、主流程并联新增未接入。桥的独立并联能力不等于主优化端到端验收。
- 主优化到真实嘉立创工程的完整端到端、完整四组合矩阵、实板测试均未完成。保留此前审查提出的数字保持区间、更广时钟组合和原生模型可复现性后续工作，不把此次合并等同全部审查项关闭。

## 可复核文件与备份

- 合并计划、逐文件前后 SHA256、原 Git 状态、备份和日志：
  `C:/Users/ffggf/.codex/delegations/harder-power-20261205/merge-20261205T115730793061Z/`
- `plan.json` / `receipt.json`：64 个合并文件、14 个更新文件的 `backup/`、保护校验结果。
- `source-tests.log`：保留原目录首轮权限失败，未覆盖。
- `source-tests-external-artifacts.log`：原源码最终 126/126。
- `source-build.log`、`source-browser.log`、`browser-results.json`、`browser-solver-evidence.json`：构建、15 个界面场景与真实闭环状态。
- `final-audit.json`：文档收尾后的源码、基线、锁文件与 Git index 校验。
- 真实嘉立创桥原始证据：
  `C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d/.harder-validation/eda-writeback/live-2026-12-05T11-50-02-534Z/live-result.json`

回退时应先核对当前文件是否又有用户修改，再参考备份与 `plan.json` 逐项处理；不使用 `git reset --hard`，不批量删除未跟踪内容。

此前 EDA 验证额外创建的 `C:/Users/ffggf/Documents/LCEDA-Pro/projects/Harder EDA Writeback 20261205-1/` 测试目录继续保留，未擅自删除。隔离 worktree 也保留，便于后续追踪证据。
