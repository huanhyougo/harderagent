# Harder Power EDA / ngspice / MATLAB 集成能力审计

- 日期：2026-12-05
- 范围：嘉立创EDA专业版 CLI 与扩展 API、真实网表/引脚/保存回读路径、ngspice、MATLAB/Simulink/Simscape。
- 边界：未打开、读取、修改或关闭任何用户 EDA 工程；未读取用户设计内容；未安装任何软件；未修改产品代码/测试/包文件。唯一写入提交树的文件是本报告；探针仅写入 `.harder-validation/integration-audit/`。
- 结论级别：EDA 为**静态 API + 本机 CLI 可用性**；MATLAB 为**真实启动 + 真实产品/库加载**；**没有执行任何 EDA 工程读取、Buck 仿真或 ngspice 仿真**。

## 0. 结论摘要

1. 本机 EDA 为 **4.1.126**，安装版 CLI 可用；`--help`、`doc --help`、`doc api ...` 均能在当前环境正常返回。早前“CLI 无输出/退出 1”是旧 workspace-write 沙箱的 stdio/进程限制，不是客户端能力结论。
2. EDA 的 JLCEDA 网表实际结构与官方 `doc` 注释存在冲突：**注释写 `components[].pins`，4.1.126 的 4.1.109 原理图生成器实际输出 `components` 对象 + `pinInfoMap`**。当前新桥接的解析器按数组实现，已用真实结构 fixture 复现为 **0 个器件、0 个引脚**。
3. 新桥接还有一个确定性缺陷：`power-read.js` 调用 `waitForDocumentReady()` 未传文档参数；安装版 API 对空参数直接抛 `INVALID_PARAM`，该调用未被捕获，读取会中止。
4. MATLAB **确实已安装且可用**：`24.2.0.3070828 (R2024b) Update 7`，`-batch` 成功，Simulink/Simscape/Simscape Electrical/Stateflow 等 112 个产品可见。早前 `File system inconsistency` 是旧沙箱产物，不成立。
5. 已用真实 `load_system`/`get_param` 验证 Simscape 模板路径；`fl_lib` 路径为单行精确路径，`nesl_utility` 与 `ee_lib` 的路径在安装库中含换行，必须按实际名称处理。
6. ngspice **未安装/未找到**；没有运行 RC。外部 ngspice 与 MATLAB/Simulink 的四格“模拟/数字”仿真均标记为 **NOT RUN**，环境可用不等于仿真通过。

## 1. 方法、命令与历史误判更正

### 1.1 当前实际执行的检查

| 检查 | 命令/方式 | 实际结果 |
| --- | --- | --- |
| EDA 版本 | `Get-Item 'D:\Program Files\lceda-pro\lceda-pro.exe'` | `ProductVersion=4.1.126` |
| EDA CLI 根帮助 | 清除子进程 `ELECTRON_RUN_AS_NODE` 后 `lceda-pro --help` | 退出 0，3717 bytes，头部 `JLCEDA Pro 4.1.126.e878aa07` |
| EDA 文档帮助 | `lceda-pro doc --help` | 退出 0，列出 `doc api/external/format` |
| EDA API 文档 | `lceda-pro doc api --class-name ... --method-name ...` | 退出 0，返回 JSON；用于本报告的签名均来自此命令或安装版 `api-types.d.ts` |
| EDA 网表生成器 | 静态检查 `assets/pro-sch/4.1.109.bf66508e/js/sch-main.js` 的 `YI()` 与 `api.js` 的 `SCH_Netlist.getNetlist` | 得到实际 JSON 结构；见 §3.1 |
| 新解析器复现 | `node --import tsx .harder-validation/integration-audit/jlcnetlist-probe.mts` | `components.length=0; pins.size=0`；数组形状对照为 `1/1` |
| ngspice 存在性 | `Get-Command *spice*`、标准目录、注册表卸载项、EDA/MATLAB 目录内 `ngspice*.exe` | 全部为空；未安装 |
| MATLAB 版本/产品 | `matlab.exe -batch "...version(); ver..."`，TEMP/PREF 隔离到 `.harder-validation/integration-audit/` | 退出 0；`24.2.0.3070828 (R2024b) Update 7`；112 个产品 |
| MATLAB 许可证探测 | 同一 batch 中 `license('test','Simulink')` / `'Simscape'` / `'Simscape_Electrical'` | `1` / `1` / `0`；第三项是猜测的 feature 名，不能据此判定未授权 |
| Simscape 块路径 | `load_system('fl_lib','nesl_utility','ee_lib','simulink')` + `get_param` | 精确路径见 §6.2；未创建/保存模型 |
| 用户 EDA 会话 | 仅用 `Get-Process` 观察到已存在的用户会话 | **未读取、未列出、未 invoke、未关闭**任何用户工程 |

### 1.2 旧沙箱结果与当前结果的区别

在旧的 `workspace-write` 沙箱中曾观察到：

- EDA `--help` 只有 2 bytes 换行；`doc --help` 退出 1 且 stdout/stderr 为空；
- `node --import tsx` 因 esbuild 子进程 `spawn EPERM` 失败；
- MATLAB `-batch` 报 `Fatal Startup Error ... System Error: File system inconsistency`。

当前环境重新执行后：EDA help/doc 正常、tsx 探针正常、MATLAB `-batch` 正常。因此这些旧结果均**作废**，不应写成“客户端/引擎不可用”。唯一仍然成立的是 ngspice 不存在。

### 1.3 EDA 进程环境注意

当前环境含 `ELECTRON_RUN_AS_NODE=1`。启动 EDA CLI 的**子进程**必须先清除该变量，否则 Electron 入口会走错模式。本次探针通过 `.cmd` 中 `set ELECTRON_RUN_AS_NODE=` 实现，未修改 DSH 启动器或全局配置。另：EDA CLI 帮助明确提示 PowerShell 直接 `& exe ... > file` 可能得到空文件，必须用管道 `| Out-String` 或 `Start-Process -RedirectStandardOutput`。

## 2. EDA 安装与 CLI 事实

- 可执行文件：`D:\Program Files\lceda-pro\lceda-pro.exe`
- 版本：`4.1.126`（CLI 头部 `4.1.126.e878aa07`）
- 本地官方文档：`D:\Program Files\lceda-pro\docs\cli-for-ai.md`、`easyeda-cli.md`、`easyeda-format.md`
- 官方 CLI 文档要求：**v4.1.70 及以上**；当前 4.1.126 满足。
- 代码常量 `packages/eda-adapter/src/index.ts:11,18` 仍写 **4.1.60**。这不会阻断 4.1.126，但会错误地接受 4.1.60–4.1.69 客户端，属于版本门限陈旧。
- 本机已存在多个用户 EDA 会话/窗口。为避免触碰用户工程与焦点，本次**没有**执行 `session list`、`invoke` 或任何工程读取；因此 CLI 的 bridge/session 级行为仍未做端到端验证。

## 3. 官方 API 事实（安装版 doc + 类型定义）

以下签名均来自安装版 `doc api` 与 `api-types.d.ts`（pro-api 0.3.99）。

### 3.1 网表读取/导入

| API | 精确签名/行为 |
| --- | --- |
| `SCH_Netlist.getNetlist` | `getNetlist(type?: ESYS_NetlistType): Promise<string>`；默认 `'JLCEDA'`；返回的是**网表文本**，不是对象。官方 doc 将其标为 deprecated，推荐 `SCH_ManufactureData.getNetlistFile`。 |
| `SCH_ManufactureData.getNetlistFile` | `getNetlistFile(fileName?: string, netlistType?: ESYS_NetlistType): Promise<File \| undefined>`；依赖画布重建，Source 写入后要先 `SCH_Document.waitForAllDocsConsistent`。 |
| `SCH_Netlist.setNetlist` | `setNetlist(type: ESYS_NetlistType \| undefined, netlist: string, netType?: ESCH_NetlistImportNetType): Promise<boolean>`；beta；会直接走“应用修改”写回画布；受只读、他人签出、其它窗口占用、Unique ID 重复等守卫。 |
| `SCH_ManufactureData.getSimulationNetlistFile` | `getSimulationNetlistFile(fileName?: string, netlistType?: ESCH_SimulationNetlistType): Promise<File \| undefined>`；用于导出 Ngspice 仿真网表。 |
| `SCH_SourceNetlist.getNetlistInRegion` | `getNetlistInRegion(options): Promise<TSCH_SourceResult<...>>`；**当前实现未完成，调用抛 `UNSUPPORTED`**。不要把它当作结构化连通性入口。 |

`ESYS_NetlistType` 的枚举值：`Allegro`、`PADS`、`Protel2`、`JLCEDA`、`EasyEDA`、`DISA`、`DSNET`。`'JLCEDA_PRO'` 是成员名，不是值；传入会抛 `INVALID_PARAM`。

#### 3.1.1 实际 JLCEDA JSON 结构（关键）

安装版 4.1.109 原理图 bundle 的 `YI()` 生成器实际构造：

```json
{
  "version": "2.0.0",
  "projectId": "...",
  "components": {
    "<Unique ID 或位号或实例路径>": {
      "props": {
        "Designator": "U1",
        "Unique ID": "gge41",
        "DeviceName": "...",
        "FootprintName": "...",
        "GroupId": "...",
        "ChannelId": "...",
        "ReuseBlock": "..."
      },
      "altLibs": { "...": [] },
      "pinInfoMap": {
        "<pinNumber>": {
          "name": "VIN",
          "number": "1",
          "net": "VIN",
          "pinClass": "",
          "pinDifferentialPairClass": "",
          "props": { "...": "..." }
        }
      }
    }
  },
  "designRule": {},
  "differentialPair": {},
  "netClass": {},
  "equalLengthNetGroup": {},
  "differentialPairGroups": {}
}
```

要点：

- `components` 是**对象**，不是数组；键是 Unique ID / 位号 / 实例路径，器件位号在 `props.Designator`，不在顶层 `designator`。
- 引脚在 `pinInfoMap`，键是引脚号；引脚对象含 `name`、`number`、`net`、`pinClass`、`pinDifferentialPairClass`、`props`。
- `net` 是字符串；未连接为 **空字符串**，不是 `null`。
- 该结构由 `YI()` 直接 `JSON.stringify` 成文件文本；`api.js` 的 `SCH_Netlist.getNetlist` 只是 `SCH_ManufactureData.getNetlistFile` 后 `.text()`，中间没有改成 `components[]` 的转换。

**冲突必须记录**：安装版 `doc` 的 `SCH_Netlist.getNetlist` 注释写“连接关系在 `components[].pins` 里”。这与 4.1.109 生成器实现冲突。当前可确认的是生成器/实现；正式接入前仍应在一个**一次性测试工程**上抓一份真实 `.enet` 样本做最终确认，不能只按注释写解析器。

### 3.2 器件、引脚、图元 ID 与复合 ID

| 概念 | 来源/签名 | 用途与边界 |
| --- | --- | --- |
| `primitiveId` | `ISCH_PrimitiveComponent.getState_PrimitiveId(): string`；`ISCH_SourcePrimitiveComponentDetail.primitiveId` | 单个已放置图元的 ID；`getAll/get/modify`、Source `get/update/remove` 用它定位。 |
| `pinId` | `ISCH_SourcePrimitiveComponentPinItem.pinId`，形如 `<器件图元 ID>-<模板引脚 ID>`（多 Part 还带 partId 段） | 复合 ID；可直接传给 `SCH_SourcePrimitiveWire.removePinWires`。**不是**网表里的引脚号。 |
| `pinNumber` | `getState_PinNumber(): string`；`pinInfoMap` 的键 | 原理图引脚号；网表按它索引。 |
| `Unique ID` | 器件 `props["Unique ID"]`，Source add 分配 `gge<N>` | 网表 components 的键；跨 PCB 的器件身份；**不是** `primitiveId`。删除后重建会换号，破坏 PCB 关联。 |
| 库对象 ID | `getState_Component(): ISCH_LibraryObjectInfo`，仅 `{libraryUuid, uuid, name?}` | 器件所属库/器件 UUID；**不包含** symbol/footprint UUID。 |
| 适配器 `hostId` | `power.ts` 中 `${page.uuid}:${componentId}` | 内部快照键，不是 EDA 的 Unique ID 或 primitiveId。 |

组件/引脚读取签名：

- `SCH_PrimitiveComponent.getAll(componentType?: ESCH_PrimitiveComponentType, allSchematicPages?: boolean): Promise<Array<ISCH_PrimitiveComponent>>`
- `SCH_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId: string): Promise<Array<ISCH_PrimitiveComponentPin> | undefined>`
- `ISCH_PrimitiveComponent.getAllPins(): Promise<Array<ISCH_PrimitiveComponentPin> | undefined>`
- 器件引脚只允许改 `pinNumber`、`noConnected`；`pinName`、坐标、旋转、长度等只读。
- `SCH_PrimitiveComponent.getState_Component()` 只有 `libraryUuid/uuid/name`；因此当前桥接把 `ref.symbolUuid`、`ref.footprintUuid` 永远置空。符号/封装映射仍需额外的库查询，不能声称已验证。
- `getAll` 未传 `componentType` 时，API 未承诺只返回普通器件；netflag/netport/短接标识等也在同一枚举中。只取普通器件应使用 `getAll('part', false)` 或按 `getState_ComponentType() === 'part'` 过滤。

### 3.3 参数修改、保存、落盘与回读

**画布路径（需要激活图页）**

1. `SCH_PrimitiveComponent.modify(primitiveId: string | ISCH_PrimitiveComponent, property: ISCH_PrimitiveComponentModifyOptions): Promise<ISCH_PrimitiveComponent | undefined>`
   - `property` 支持 `x/y/rotation/mirror/designator/name/uniqueId/manufacturer/.../otherProperty`；未传字段保持原值；仅 `COMPONENT` 类型可改。
   - `otherProperty` 是自定义属性键值，只覆盖显式传入的键。
2. `SCH_Document.save(): Promise<boolean>`：保存当前激活原理图；官方明确警告 **headless 下可能返回 `true` 但实际未落盘**，必须用文件系统或回读核验。
3. `SCH_PrimitiveComponent.get(id)` 重新读取画布对象；网表回读前应确保画布一致性。

**Source 路径（推荐给后续安全参数编辑；不依赖已打开图页）**

- `SCH_SourcePrimitiveComponent.get(options: { projectId; schematicName; pageName; primitiveId?; designator? }): Promise<TSCH_SourceResult<ISCH_SourcePrimitiveComponentDetail>>`
  - `primitiveId` 与 `designator` 二选一；同时给出返回 `PARAM_CONFLICT`。
  - 返回 `primitiveId`、`designator`、`properties`、`pins[]`（含 `pinId`、`pinNumber`、`pinName`、`x/y`）。
- `SCH_SourcePrimitiveComponent.update(options: ISCH_SourcePrimitiveComponentUpdateOptions): Promise<...>`
  - 选项 = `ISCH_SourceIdentity` + `primitiveId` + `designator?/x?/y?/rotation?/mirror?/properties?`。
  - **`properties` 是整表覆盖式写入，且只接受字符串值**；省略或 `null` 表示不改；`{}` 表示清空全部业务属性。
  - `Symbol`/`SymbolName`/`Device`/`DeviceName`/`Devices`/`Footprint`/`FootprintName`/`Footprints`/`Unique ID` 是结构保留键；出现在 `properties` 中会整次 `PARAM_INVALID`。因此安全做法是：先 `get()` 读当前 properties → 合并要改的键 → 删除保留键 → 再 `update()`。
- `SCH_SourcePrimitiveComponent.updateAttribute(...)`：只调整某条属性的显示/位置，不改属性值；不能拿它改 Value。
- `SCH_SourcePrimitiveComponent.replace(options)`：改型号必须用它；`remove + add` 会换 `Unique ID`，破坏 PCB 关联。
- `SCH_SourceDocument.waitForPersistReady(options: { projectId; docIds?: string[]; timeoutMs?: number })`：
  - 等磁盘落盘；非 folder/云端工程返回 `{notApplicable: true}`，属成功。
- `SCH_Document.waitForAllDocsConsistent({ timeoutMs?: number })`：
  - 等画布重建；读网表/DRC/区域查询前必须先等它；仅在原理图编辑器激活时可用。
- **返回值形状**：Source 系列（`SCH_SourcePrimitiveComponent`、`SCH_SourceDocument` 等）返回 `TSCH_SourceResult` 信封（`{ok:true,value}` 或 `{ok:false,error}`），画布 API 返回直接值/`undefined`；桥接必须显式拆信封并检查 `ok`，不能把信封当对象字段读。
- `SCH_Netlist.setNetlist(...)` 可以导入网表，但属于 beta 写回，受只读/他人签出/窗口占用/Unique ID 重复等守卫；不应作为“安全参数编辑”的主路径。

推荐的安全写回/回读顺序：

```text
Source get -> 合并 properties（剔除保留键） -> Source update
  -> await SCH_SourceDocument.waitForPersistReady({ projectId })
  -> await SCH_Document.waitForAllDocsConsistent({ timeoutMs })
  -> Source get + SCH_Netlist.getNetlist('JLCEDA') 回读
  -> 需要时再核验磁盘工程文件
```

画布路径则是：

```text
openDocument -> waitForDocumentReady(tab) -> modify -> sch_Document.save
  -> 重新 get/网表回读；headless 下另核验磁盘
```

## 4. 当前 adapter / bridge 的具体缺陷

以下按当前工作树文件（2026-12-05）记录；若其他 worker 继续改动，以新文件为准。

### P0：`waitForDocumentReady()` 调用缺参，读取会中止

- 位置：`packages/eda-adapter/src/power-read.js:48`
- 现状：`await eda.dmt_EditorControl.waitForDocumentReady();`
- 官方签名：`waitForDocumentReady(documentUuidOrTabId: string, timeoutMs?: number): Promise<boolean>`；`documentUuidOrTabId` 必填。
- 安装版 `api.js` 实现：非字符串或空字符串直接抛 `INVALID_PARAM`（`documentUuidOrTabId 必须为非空字符串`）。
- 影响：该调用在 `try` 块中且未捕获，`read` 会在第一页就抛错；后续网表/器件读取不会发生。修复应传 `tab`（`openDocument` 的返回值）并检查布尔结果。

### P0：JLCEDA 网表解析器按数组实现，真实结构是对象 + `pinInfoMap`

- 位置：`packages/eda-adapter/src/power.ts:39-70`
- 现状：`visit()` 只收集数组；`components` 只有在 `Array.isArray(child)` 时才收集；器件引脚只读 `component.pins`。
- 真实结构：`components` 是对象，器件引脚在 `pinInfoMap`，位号在 `props.Designator`。
- 复现：用真实结构 fixture 调用当前 `parseJlcNetlist`，得到 `components.length=0`、`pins.size=0`；数组近似形状的对照为 `1/1`。
- 影响：即使 `getNetlist('JLCEDA')` 成功，所有 `net` 都会落成 `null`，连通性等于空白；这是最严重的静默错误。

### P1：解析失败/空网表不是 fail-closed

- 位置：`packages/eda-adapter/src/power.ts:40,79-80`
- 空字符串直接返回空 map；非 JSON 会抛错，但 `buildSnapshot` 捕获后只 push warning，然后继续构造 snapshot。
- 影响：会生成一个“所有 net 为 null”的 `eda_live` 快照；下游若只看 snapshot，容易把未读取/未解析当成真实未连接。应在网表为空、解析失败、器件/引脚缺失时拒绝导入，或至少把整份快照标为不可用于连通性判断。

### P1：`getState_Component()` 的符号/封装字段不存在

- 位置：`power-read.js:69-74`
- `ISCH_LibraryObjectInfo` 只有 `libraryUuid`、`uuid`、`name?`；没有 `symbolUuid`、`footprintUuid`。
- 影响：snapshot 的 `library.symbolUuid`/`footprintUuid` 永远为 `null`；可接受为“未核验”，但不能声称映射完成。如需映射，应通过库器件查询（`LIB_Device.get` 等）另取。
- 当前桥接也完全没有使用网表 `props` 中的 `Unique ID`、`DeviceName`、`FootprintName`；即使解析器修好，也应合并这些字段以保留器件身份与库线索。

### P1：`getAll(undefined, false)` 未过滤普通器件

- 位置：`power-read.js:58`
- `getAll` 未限定类型时可能包含 netflag/netport/短接标识等；这些对象的位号/属性可能污染组件列表。
- 建议：`getAll('part', false)`，或按 `getState_ComponentType() === 'part'` 过滤。

### P2：SVG 导出没有 `waitForDocumentReady`

- 位置：`packages/eda-adapter/src/schematic-read.js:24-34`
- 现状：`openDocument` 后只轮询 `getCurrentDocumentInfo` 最多 15×100ms，然后直接 `getSvgFile`；未等待文档数据就绪。
- 官方要求：画布 API 前先 `openDocument` + `waitForDocumentReady(tab)`。
- 影响：复杂图页可能导出空/旧 SVG；`getSvgFile` 多图页返回 zip 的问题已由 server 的 `unpackSchematic` 处理，但 adapter 本身仍应等待。

### P2：版本门限仍是 4.1.60

- 位置：`packages/eda-adapter/src/index.ts:11,18`
- 安装版官方文档要求 4.1.70+；4.1.60–4.1.69 会被错误接受。

### 观察项：网表作用域与逐页重复

- `YI()` 以 schematic ID 为输入，生成的是**整张原理图**的网表，不是单页；当前 `power-read.js` 对每个 page 各调用一次 `getNetlist`，会重复读取同一份 schematic 网表。
- 若同一 schematic 多页，按 `refdes:pin` 合并通常仍可用，但会放大耗时/日志；建议只读一次 schematic 网表，再按 `source.pageId`/`pageUuid` 归属器件。该项需要一次性测试工程实测确认 page 归属字段。

## 5. ngspice 结论

检查方式：

- `Get-Command *spice*`：无结果；
- `where.exe ngspice`：无结果；
- 标准路径（`C:\Program Files\ngspice`、`C:\Spice64`、`D:\ngspice`、Scoop/Chocolatey 常见路径等）：不存在；
- 注册表卸载项中 `DisplayName` 匹配 `ngspice|spice`：无结果；
- `D:\Program Files\lceda-pro` 与 `D:\MATLAB\R2024b` 下 `ngspice*.exe`：无结果。

因此：

- **ngspice 不可用**；没有创建/运行 RC 网表；没有安装任何东西。
- EDA 自身可导出 Ngspice 仿真网表（`SCH_ManufactureData.getSimulationNetlistFile`），但这不等于外部 ngspice 可执行文件可用，也未执行。
- 若后续要跑外部 ngspice，需要用户提供安装路径或安装授权；本报告不把“网表能导出”写成“ngspice 已跑通”。

## 6. MATLAB / Simulink / Simscape 结论

### 6.1 实际版本与产品

- 可执行文件：`D:\MATLAB\R2024b\bin\matlab.exe`，ProductVersion `24.2.0.2651190`
- `version()`：`24.2.0.3070828 (R2024b) Update 7`
- `ver`：112 个产品，均为 24.2；关键项包括：
  - MATLAB、Simulink、Stateflow
  - Simscape、Simscape Electrical、Simscape Battery、Simscape Driveline、Simscape Fluids、Simscape Multibody
  - Simulink Control Design、Simulink Test、Simulink Check、Simulink Coverage、Simulink Coder、Embedded Coder
- 许可证探测：`license('test','Simulink')=1`、`license('test','Simscape')=1`；`license('test','Simscape_Electrical')=0`。第三项是**猜测的 feature 名称**，不能据此判定 Simscape Electrical 未授权；产品已安装且 `ee_lib` 可加载。真正的仿真 checkout 仍需用一次实际 `sim` 验证。
- 旧沙箱的 `File system inconsistency` 已复现为沙箱产物；当前隔离 TEMP/PREF 的 `-batch` 正常退出 0。

### 6.2 已用 `get_param` 验证的精确模板路径

`load_system('fl_lib','nesl_utility','ee_lib','simulink')` 后逐条 `get_param(path,'BlockType')` 成功：

| 用途 | 精确路径（安装版实际名称） | BlockType |
| --- | --- | --- |
| 电阻 | `fl_lib/Electrical/Electrical Elements/Resistor` | `SimscapeBlock` |
| 电容 | `fl_lib/Electrical/Electrical Elements/Capacitor` | `SimscapeBlock` |
| 电感 | `fl_lib/Electrical/Electrical Elements/Inductor` | `SimscapeBlock` |
| 二极管 | `fl_lib/Electrical/Electrical Elements/Diode` | `SimscapeBlock` |
| 理想开关 | `fl_lib/Electrical/Electrical Elements/Switch` | `SimscapeBlock` |
| 电气参考 | `fl_lib/Electrical/Electrical Elements/Electrical Reference` | `SimscapeBlock` |
| 直流电压源 | `fl_lib/Electrical/Electrical Sources/DC Voltage Source` | `SimscapeBlock` |
| 电压传感器 | `fl_lib/Electrical/Electrical Sensors/Voltage Sensor` | `SimscapeBlock` |
| 脉冲源 | `simulink/Sources/Pulse Generator` | `DiscretePulseGenerator` |
| Simulink→PS | `nesl_utility/Simulink-PS\nConverter`（名称含换行） | `SubSystem` |
| PS→Simulink | `nesl_utility/PS-Simulink\nConverter`（名称含换行） | `SubSystem` |
| 求解器配置 | `nesl_utility/Solver\nConfiguration`（名称含换行） | `SubSystem` |
| MOSFET（可选） | `ee_lib/Semiconductors &\nConverters/N-Channel MOSFET` | `SimscapeBlock` |
| 二极管（可选） | `ee_lib/Semiconductors &\nConverters/Diode` | `SimscapeBlock` |

注意：

- `fl_lib` 的路径是单行、可直接 `add_block` 的精确路径，是构建有界 Buck 的首选。
- `nesl_utility`/`ee_lib` 的安装库名称中含实际换行；MATLAB 里用 `sprintf('nesl_utility/Solver\nConfiguration')` 这类真实换行字符串才能 `get_param` 成功；用空格替代会失败。不要凭记忆写空格版本。
- 明确**不要**使用 `Specialized Power Systems`（安装目录 `toolbox/physmod/sps`、`toolbox/physmod/powersys`）作为新模型主路径；它们是旧 SPS/专用电力系统库。上表的 `fl_lib` 与 `ee_lib`（非 Specialized Power Systems）是原生 Simscape/Simscape Electrical 路径。
- `ee_lib` 的 `Semiconductors &\nConverters/Converters` 分类下另有高层 Buck/Average-Value 模块；它们适合系统级平均模型，不适合本任务的开关波形/器件应力验证，未纳入推荐路径。

### 6.3 有界 Buck 模板（仅路径建议，未构建、未仿真）

可用以下组合构建一个最小开关 Buck：

```text
DC Voltage Source (fl_lib) ── 高边 Switch (fl_lib) ── L (fl_lib) ── 输出节点
                                 │                              ├─ C (fl_lib) ── R_load (fl_lib) ── Electrical Reference
                                 └─ Diode (fl_lib，阴极接开关节点) ── Electrical Reference

Pulse Generator (simulink) -> Simulink-PS Converter (nesl_utility) -> Switch 控制端
输出节点 -> Voltage Sensor (fl_lib) -> PS-Simulink Converter -> To Workspace / Scope
Solver Configuration (nesl_utility) 接电气网络；Electrical Reference 接地
```

若要用 MOSFET 变体，把 `Switch` 换为 `ee_lib/Semiconductors &\nConverters/N-Channel MOSFET`；但路径含换行，且需要栅极驱动/体二极管配置，必须单独验证。以上仅为路径级建议，**没有创建模型、没有调用 `sim`、没有产生任何 Buck 波形**。

## 7. 四格“模拟/数字 × 引擎”状态

按“是否真实执行过对应仿真”独立标记，不把环境可用当成仿真通过。下表四格定义为 **ngspice/MATLAB × analog/digital**；EDA 本体另列补充。

| 引擎 | 模拟（analog） | 数字（digital） |
| --- | --- | --- |
| ngspice | **NOT RUN** — 可执行文件不存在；未运行 RC | **NOT RUN** — 可执行文件不存在；未尝试数字/XSPICE 网表 |
| MATLAB/Simulink | **NOT RUN** — 仅完成 `-batch`/`ver`/`load_system` 环境验证；未运行任何模拟模型 | **NOT RUN** — 仅完成环境验证；未运行 Stateflow/数字控制模型 |
| EDA 本体（补充） | **NOT RUN** — 未触碰用户工程，未做原理图/仿真读取 | **NOT RUN** — 同上 |

可明确标记为 **RUN** 的只有：EDA CLI help/doc、JLCEDA 生成器静态检查、当前解析器 fixture 复现、ngspice 存在性检查、MATLAB `-batch`/`ver`、MATLAB 库加载与路径检查。它们都不是电路仿真。

## 8. 已执行/未执行清单

| 项目 | 状态 |
| --- | --- |
| EDA 4.1.126 版本、根帮助、`doc` 帮助、`doc api` | 已执行（真实 CLI） |
| EDA `session list` / `invoke` / 工程读取 | 未执行（保护用户工程与焦点） |
| JLCEDA 网表生成器静态核对 | 已执行 |
| 当前 `parseJlcNetlist` 真实结构复现 | 已执行（0/0） |
| `waitForDocumentReady` 缺参缺陷 | 已静态确认；未在用户工程上跑 |
| SVG 导出链路 | 未在用户工程上跑；仅静态审查 |
| ngspice 存在性 | 已执行（不存在） |
| ngspice RC | 未执行（无 ngspice） |
| MATLAB `-batch`、`ver`、`load_system`/`get_param` | 已执行 |
| MATLAB/Simulink/Simscape Buck 或 RC 仿真 | 未执行 |
| 用户工程/设计内容读取 | 无 |

## 9. 剩余前置条件与建议

1. **先修新桥接的两个 P0**：`waitForDocumentReady(tab)` 传参并检查布尔值；按真实 JLCEDA 结构（`components` 对象 + `pinInfoMap` + `props.Designator`）重写解析器。修复后用一次性测试工程抓真实 `.enet` 样本回归，覆盖空网表、无位号、重复引脚号、多页 schematic。
2. **fail-closed**：网表为空/非 JSON/关键器件无引脚时拒绝导入，或在 snapshot 上明确标记“不可用于连通性”；不要生成全 `null` 网表后仍标 `eda_live`。
3. **过滤与映射**：`getAll('part', false)`；库符号/封装 UUID 通过库查询单独获取；不要用 `getState_Component()` 猜 symbol/footprint。
4. **安全写回**：优先 Source API；`properties` 整表覆盖 + 字符串限制 + 保留键拒绝，必须先 merge；型号替换用 `replace`，不要 `remove+add`。写后 `waitForPersistReady` + `waitForAllDocsConsistent`，再 `get`/网表回读，并核验磁盘工程文件。
5. **EDA 端到端验证**：需要用户明确允许一个一次性测试工程/会话，或提供不触碰真实工程的测试路径；验证 `session list`、`invoke`、焦点恢复、`getNetlist` 实际样本和 `setNetlist` 守卫。当前不能把 adapter 代码存在写成“真实 EDA 导入已通过”。
6. **MATLAB 仿真**：环境与路径已具备；下一步应在 `.harder-validation/integration-audit/` 内创建有界 Buck/RC 模型，实际 `sim` 并记录波形/误差；同时用实际仿真确认 Simscape Electrical 的 license checkout（不要用 `license('test','Simscape_Electrical')=0` 直接下结论）。
7. **ngspice**：需要用户提供安装路径或安装授权；安装后先跑最小 RC，再考虑与 EDA 导出的 Ngspice 网表对齐。禁止在未安装时伪造 RC 结果。

## 10. 证据文件（均在 `.harder-validation/integration-audit/`）

- `eda-help.txt`：EDA 根帮助原始输出。
- `eda-doc-netlist.json` / `eda-doc-waitready.json`：安装版 `doc api` 对网表与文档就绪方法的原始 JSON。
- `cli-out.txt` / `cli-err.txt` / `cli-exit.txt`：EDA CLI 探针输出（会被后续 `run-cli.cmd` 覆盖）。
- `matlab-ver2.log`：MATLAB `-batch` 的 `version`、`ver`、许可证探测输出。
- `matlab-blocks.log` / `matlab-blocks2.log` / `matlab-blocks3.log`：Simscape 库加载与 `get_param` 路径验证输出。
- `jlcnetlist-probe.mts`：当前 `parseJlcNetlist` 的真实结构 fixture 复现脚本；运行结果 `components.length=0; pins.size=0`。
- 旧沙箱的 `help.stdout.txt` 等仅保留为历史对照，不代表当前能力。
