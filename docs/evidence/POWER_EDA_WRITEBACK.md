# 嘉立创电源优化安全回写桥（EDA writeback）

- 日期：2026-12-05
- 客户端：嘉立创EDA专业版 `4.1.126.e878aa07`（最低要求 4.1.70）
- 隔离 worktree：`C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d`
- 隔离测试工程：`C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d/.harder-validation/eda-writeback/Harder EDA Writeback 20261205-1/Harder EDA Writeback 20261205-1.eprj3`
- 测试 session：`40d3a14e-1ba0-4779-afd7-b32220287d19`（`origin=cli`，`--path` 明确指向上述文件）
- 工程 UUID：`be17b6f8c205bdc3080ea760d2d9db3bef446c25673e1247a2694d0f9e06bb06`
- 图页：`28f08e43a00f296f`（P1，schematic `29b439641a338a46`）
- 原始日志/结果：`C:/Users/ffggf/.codex/worktrees/harder-power-deepseek-0cc4c81d/.harder-validation/eda-writeback/live-2026-12-05T11-06-20-932Z/`
  - `live-result.json`、`live.log.jsonl`、`journal/`
- 本报告只描述本桥；没有读取、修改或关闭任何用户现有工程。用户窗口 `55fa697a-...`（origin=user）未被 invoke。

## 1. 结论

真实宿主回写已在隔离 `.eprj3` 工程上跑通，不是 mock/JSON 导出：

| 场景 | 真实结果 |
| --- | --- |
| fixture 创建 + 保存 + 读取 | C1/C2 从真实库 `10uF_C15415` 放置；VCC/GND 两根导线；`save=true`、关闭/重开成功 |
| preview | 只读；列出 old/new Value、capacitanceF、MPN、library、全部 pin 网络、限制 |
| 值变更 apply（Value 10uF→22uF，capacitanceF 1e-5→2.2e-5） | `applied`；C1 Value `22uF`、capacitanceF `0.000022`；重开回读通过 |
| 手工改 C1=15uF 后 undo | `conflict`；没有覆盖 15uF；错误为宿主后态 hash 不等于本应用写入后 hash |
| clean apply + undo | `applied` → `undone`；后态精确回到写入前 `sourceHash` |
| 真实并联电容 C9（22uF/25V/0603） | `applied`；C9 真实写入，pin1=VCC、pin2=GND；BOM `Manufacturer Part=22UF/25V/0603`、`Supplier Part=C9900019492`、`Supplier Footprint=C0603` |
| 并联 undo | `undone`；C9、本桥 netport、本桥 isolated wires 全部删除；既有 VCC/GND WIRE 组保留 |
| 最终 audit | `part=2, netport=0, netflag=0, wires=2`；C1/C2 均 `10uF` 且 pin1=VCC、pin2=GND |

失败/未完成项没有写成通过：`part_substitution` 首版 unsupported；极性/多 pin 并联不支持；源库 symbol/footprint UUID 不能从 `getState_Component()` 回读，已按实际可验证字段核验并在接口文档声明限制。

## 2. 真实宿主轮次证据

运行命令：

```text
node --import tsx scripts/eda-writeback-check.ts
```

该脚本只发现 `origin=cli` 且 path 精确等于隔离 `.eprj3` 的 session，不枚举/读取用户工程。以下数据来自 `live-2026-12-05T11-06-20-932Z/live.log.jsonl`（hash 为当前桥的稳定 snapshot hash，不含 `capturedAt`）：

| 步骤 | 状态 | before hash | after hash | 备注 |
| --- | --- | --- | --- | --- |
| binding | ok | - | - | session origin=cli；path 精确匹配；project UUID/page 匹配 |
| value_apply | applied | `3dc25ff819a30f2a49b41d00bef92988a4725e8100f202ff82532939c063b35d` | `27f6ac85c1a592430e4f68e75ad72ce4d072df6fe063d3b8d471d5c15c931e68` | `saved/reopened/closed/topology/properties/nets/bom` 全 true |
| manual_edit | 15uF | - | - | 用隔离 fixture helper 模拟用户手改，保存/重开成功 |
| undo_conflict | conflict | `27f6ac85c1a592430e4f68e75ad72ce4d072df6fe063d3b8d471d5c15c931e68` | `0821541e9a262efc807c1d1e5db61eb3bc8811cd9fa95ea8542e8e056672ce3b` | 拒绝覆盖手改；没有执行 inverse action |
| clean_apply | applied | `3f4f615fdd2d6325d46dc5a30c9335f49cd0551acbf6a6b33e4919cec764343c` | `3adb8c533a92aa7abadfee8f017d5a84ed96fce070546379c5b32580af9c8d23` | 验证全 true |
| clean_undo | undone | `3adb8c533a92aa7abadfee8f017d5a84ed96fce070546379c5b32580af9c8d23` | `3f4f615fdd2d6325d46dc5a30c9335f49cd0551acbf6a6b33e4919cec764343c` | 精确恢复；验证全 true |
| parallel_apply | applied | `3f4f615fdd2d6325d46dc5a30c9335f49cd0551acbf6a6b33e4919cec764343c` | `74453412c06dfd54f8e8af3a8bae64de1d3527d1c7aa92909e83df751f0aea66` | C9 真实写入；验证全 true |
| parallel_undo | undone | `74453412c06dfd54f8e8af3a8bae64de1d3527d1c7aa92909e83df751f0aea66` | `3f4f615fdd2d6325d46dc5a30c9335f49cd0551acbf6a6b33e4919cec764343c` | C9/port/wire 清理；验证全 true |
| final_audit | - | - | - | `part=2, netport=0, netflag=0, wires=2` |

`expectedAfterHash` 是**受保护 topology hash**（原有组件全字段 + 新器件受控字段），不是完整 snapshot hash；完整后态用 `sourceHashAfter`。真实日志中两者不同是预期行为。

磁盘证据（apply 后 `collectDiskEvidence`）：

- `P1.esch2` 值变更后 sha256：`8cc8811afeae800c865b4ce0ee68a95c2ba92398a331e6c6d5ba2a0aa7eb0d20`
- `P1.esch2` 并联后 sha256：`c5fa5f056de48a91887e96950a785b870d7dfa463d2840cae67e6223469f4037`
- `.eprj3` 索引在 apply 后也更新（sha256 见 `live.log.jsonl` 的 `disk.files`）。

## 3. 实现的安全机制

1. **显式绑定**：`bind` 先读 `session list`，只接受 `status=alive, origin=cli, path 精确等于 target.hostProjectPath`；再 invoke `inspect` 核对 project UUID 与 page 集合。拒绝 user session、路径不符、无 path、已关闭会话。
2. **preview 只读**：读全量目标页组件；用 `rawPrimitiveId`（不是 `page:componentId`）；列出每个 action 的 old/new 属性/MPN/library/pin 网络；`expectedSourceHash` 与当前稳定 hash 比较；`before` 与当前值比较。
3. **完整受保护快照**：apply/undo 把 full protected canonical snapshot 传给宿主；宿主在写任何东西前重读同一 target page 集合并做 canonical 全等比较，任何属性/BOM/库/pin 网络手改都会在写前被拒绝。
4. **逐 action 聚焦与复核**：宿主每个 action 先 `focusPage(pageUuid)`，核对 current project/page/primitive/refdes/属性/锚点网络；`expectedBefore` 是 sequence-aware 的（同一组件多个 action 时后一个 action 期望前一个 action 后的状态）。多页相同 `rawPrimitiveId` 的测试证明不会串页。
5. **真实持久化证据**：每个受影响图页单独 `save()`，再 `waitForAllDocsConsistent`，逐页 `closeDocument`（必须 true），再重开/激活/读取。`closeDocument=false` 会让 `closed/reopened=false`，不报 applied。
6. **超时/异常**：宿主调用超时/异常后绝不凭内存 readback 报 applied。桥等待 hash 稳定后调用 `verify-persisted`（真实 save/close/reopen/readback）；只有 `saved && closed && reopened && topologyMatch && 逐 action 校验` 才恢复为 applied，否则 partial/unknown，并保留 token/journal。
7. **幂等/冲突**：`apply:<requestId>` 与 `undo:<requestId>` 分键；同 ID 同 payload 返回 idempotent，同 ID 异 payload 返回 conflict；journal 记录 pending/applied/partial/unknown/undone/undoing。
8. **撤销保护**：undo 先校验 token 签名、target、`expectedAfterSourceHash`、undoRequestId；journal 先置 `undoing` 再调用宿主。当前 hash 不等于 afterHash 时 conflict，不覆盖用户手改。inverse action 只恢复属性/删除本桥新增 netport+isolated wires+primitive。
9. **并联分支安全**：新电容每个 pin 创建**新 netport + 隔离短导线**，不 T 接既有 WIRE 组；真实失败轮次证明直接 T 接会并入并误删既有 VCC/GND wire group，已改为隔离分支。undo 的最终 audit 为 `netport=0, netflag=0, wires=2`。

## 4. 单测 / 集成测试

命令：

```text
npx tsc --noEmit -p tsconfig.json
node --import tsx --test tests/power-writeback.test.ts tests/power-writeback-host.test.ts
```

结果：typecheck 通过；writeback 单测/宿主桥测试 **14/14 通过**。覆盖：

- source conflict（含 `capturedAt` 不影响 stable hash）
- same-id 重复 action、同 request 异 payload、undo 同 request 异 payload
- 不支持 `part_substitution`
- 错误 session/path/page
- 部分失败：`appliedActionIds`/`failedActionId` 保留、token、recover 状态
- 同一属性两次修改的顺序 expectedBefore 与逆序 undo 恢复
- undo 后手改冲突、clean undo 精确恢复
- topology 损坏（第三网/未改组件网络变化）不报 applied
- saved=false 不报 applied
- 多页相同 `rawPrimitiveId` 的宿主桥聚焦写入
- `closeDocument=false` 不报 reopened/applied
- 超时后只有 `verify-persisted` 成功才 applied；持久化失败则 unknown/partial

`npm test` 全量：**124 tests / 123 pass / 1 fail**。唯一失败在 `tests/power-closed-loop.test.ts:253` 的 “branch DAG couples child stage currents ...” 波形断言（引擎 worker 的闭环范围），不在本桥文件内；本桥的 14 个测试全通过。没有修改该失败测试或引擎。

`npm run build`：**通过**（typecheck + vite + `scripts/build.mjs`）。首次直接 build 时 esbuild 在系统 TEMP 的临时文件删除被环境 ACL 拒绝（`Access is denied`），把 TEMP/TMP 指向 worktree 内 `.tmp-build/eda-wb/` 后重跑成功，产物 `apps/server/dist/power-write.js` 存在且 `apps/server/dist/index.js` 生成。该失败是环境临时目录权限，不是代码/类型错误。

## 5. 主 worker 集成状态与待办

接口文档：`C:/Users/ffggf/.codex/delegations/harder-power-20261205/integration-eda-interface.md`，已按实现更新：

- `PowerEdaComponentState.bomProperties`
- `PowerEdaPreviewAction.expectedBefore`
- `PowerEdaVerification.closed/topologyMatch`
- `expectedAfterHash` 明确为 topology hash，不是完整 snapshot hash
- `bind(target?)`：生产必须传 target
- 并联分支 netport/isolated wire 与 project-local deviceUuid 限制

集成状态：`tests/power-writeback-integration.test.ts` 已通过（1/1），覆盖 mock 宿主 apply/undo、DB 失败补偿和设计副本。此前 `EdaChangeSchema.hostTarget` strict schema 拒绝 `template` 的集成问题已由主 worker 处理；本桥 target 仍接受 `template`，但桥本身不使用该字段做写入判断。若后续再出现 `400 invalid_input: hostTarget Unrecognized key "template"`，应在主 worker 持久化 `hostTarget` 前剥离 `template` 或扩展 contracts schema。

## 6. 支持 / 不支持

支持：

- 同器件 `set_property`：属性白名单（Value/Tolerance/Voltage Rated/capacitanceF/esrOhm/eslH/ratedVoltageV/…/反馈与模板元数据）。
- 非极性 2 pin 电容的真实并联新增：真实 libraryUuid/deviceUuid、位号、属性、pin 网络、BOM MPN/Supplier/Footprint 核验；隔离 netport/wire 可撤销。
- 多页绑定、整页 save/close/reopen/readback、稳定 hash 冲突检测、token/journal/recover。

明确不支持：

- `part_substitution`（即使提供 library 映射；首版始终 unsupported，不把改 MPN 文本当换料）。
- 极性电容并联、>2 pin 器件、跨页/多锚点、修改库符号/封装、全局库/登录/凭据/全局模式。
- 未绑定 session/project/page 的写入；`origin=user` 的 session。
- 源库 symbol/footprint UUID 的独立回读（当前 `getState_Component()` 返回 null；已核验 project libraryUUID、project-local deviceUuid 非空、pin、MPN/Supplier/Footprint/DeviceName）。

## 7. 工具与附带目录（用户知情）

- 本会话 DSH 无原生 `apply_patch` 工具；`codex.exe --codex-run-as-apply-patch` 经 `.bat` 传递多行 UTF-8 patch 被批处理拆分，无法可靠执行。按 scope-correction 允许，使用本会话原生 `edit/write` 完成代码/文档修改，并以 typecheck、单测和真实宿主回读复核。没有因此修改安装/全局配置。
- 早期使用 `dmt_Project.createProject` 时，客户端在默认 Documents 工程目录创建了附带空测试工程：
  `C:/Users/ffggf/Documents/LCEDA-Pro/projects/Harder EDA Writeback 20261205-1/`
  该目录**没有删除/覆盖**（遵守 scope correction），只是复制到 cwd 隔离目录后继续使用 cwd 副本；用户可自行决定是否清理。没有触碰该目录之外的其它用户工程。
- 隔离目录中保留了 fixture/probe/live 日志、journal、测试 `.eprj3`；未提交/推送/安装/清理其它 worker 产物。

## 8. 改动文件（本 worker）

新增：

- `packages/eda-adapter/src/power-writeback.ts`
- `packages/eda-adapter/src/power-write.js`
- `tests/power-writeback.test.ts`
- `tests/power-writeback-host.test.ts`
- `scripts/eda-writeback-check.ts`
- `scripts/eda-writeback-fixture.js`
- `docs/evidence/POWER_EDA_WRITEBACK.md`
- `C:/Users/ffggf/.codex/delegations/harder-power-20261205/integration-eda-interface.md`（按任务要求）

隔离测试产物（未纳入产品代码）：

- `.harder-validation/eda-writeback/**`（测试 `.eprj3`、fixture/probe 脚本、`live-*` 日志、journal）

未修改：`packages/contracts/**`、`apps/service`、UI、`packages/eda-adapter/src/index.ts`、`scripts/build.mjs`、`packages/eda-adapter/src/power.ts`、`packages/eda-adapter/src/power-read.js`、其它 worker 的 closed-loop 文件。








