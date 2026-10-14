# 嘉立创原理图预览真实联调

2026-10-14，用户要求提交当前项目，并直接联调嘉立创验证右侧原理图显示。

结论：真实联调通过。当前客户端 `4.1.71.7a7261be` 的 doctor 显示连接、版本和结果通道正常；从已有工程导出单页 SVG 和 4 页 ZIP，右侧面板实际加载图像。所有 4 页均成功显示，缩放、拖动平移、适配、刷新恢复及 390px 布局检查通过。读取前后宿主焦点一致，均为原有 PCB。没有调用模型、创建/修改/保存电路或关闭用户会话。

## 实现与来源核对

- 后端新增工程图纸快照、来源会话/工程/图页标识与本机修订；读取过程中修订变化不能替换当前结果。
- 固定 [导出脚本](../../packages/eda-adapter/src/schematic-read.js) 通过官方 API 读取工程与图页，明确激活目标页、核对焦点，再调用 `sch_ManufactureData.getSvgFile`。导出前后焦点不一致时丢弃结果；恢复原焦点时避免覆盖用户的新导航。
- CLI 参数数组调用，沿用全局串行队列。单页与 ZIP 解包按内容检测，限制原始/展开大小和页数；SVG 尺寸与图页名校验后保存。
- 前端通过 `<img>` 渲染工程隔离的 SVG URL，不向页面注入宿主 SVG；预览响应包含 CSP sandbox 与 nosniff。用户图纸不进入源码目录。
- 界面显示宿主工程、图页、读取时间、修订及「网络与封装尚未检查」。快照不改变工作台设计阶段，也不将已有图纸认作新需求已实现。

代码：[契约](../../packages/contracts/src/schematic.ts)、[CLI 适配器](../../packages/eda-adapter/src/schematic.ts)、[图纸存储](../../apps/server/src/schematics.ts)、[右侧预览](../../apps/web/src/SchematicWorkspace.tsx)。

## 实际验证

| 检查 | 结果 |
|---|---|
| `npm test` | 23/23 通过；新增 4 项图纸行为测试 |
| `npm run build` | 类型检查、前端与后端构建通过 |
| `npm run test:browser` | 原 8 个基础浏览器场景通过 |
| `npm run test:research-browser` | 原 6 个研究场景通过 |
| `python tests/schematic_live_browser.py --url http://127.0.0.1:3001` | 6 个真实联调场景通过，无浏览器运行错误 |

新增后端测试：[schematic.test.ts](../../tests/schematic.test.ts)。覆盖多页压缩包、来源绑定、实际文件持久化/重启、跨工程 404、JSON 不能作为图纸、无效/过大 SVG 拒绝、并发读取拒绝、修订变化不覆盖旧快照，以及固定宿主脚本恢复焦点/不抢占用户导航。这里使用的宿主替身与下面的真实测试分别记录。

真实浏览器检查：[schematic_live_browser.py](../../tests/schematic_live_browser.py)，实际在正常本机服务中运行。单页导出 115637 字节；多页导出 ZIP 619206 字节，包含 4 张 SVG；所选 `llc` 页 236428 字节。浏览器图片自然尺寸均非零，读取的图像 URL 返回 HTTP 200 和 SVG 内容，各图页 UUID 与所选页匹配。随后实际执行切页、放大、拖动、适配、刷新、390px 检查，并核对嘉立创仍回到原 PCB。

截图复核时发现缓存图像的加载事件可能早于状态重置，导致图片已显示而加载提示仍在。改为按图纸 artifact ID 记录加载状态，并补充单页、多页切换、刷新及窄屏中的加载提示消失断言；重建并重启服务后，6 个真实场景再次全部通过。

实际原理图及浏览器截图保留在本机 Git 忽略目录：

```text
data/eda-preview-verification/
  first-export.bin
  multi-export.bin
  LIVE_PREVIEW_RESULT.json
  LIVE_SCHEMATIC_SINGLE.png
  LIVE_SCHEMATIC_MULTI.png
  LIVE_SCHEMATIC_MOBILE.png
  LIVE_SCHEMATIC_ZOOMED.png
```

本机工作台「嘉立创原理图联调」记录保存 4 张真实图纸及来源，可在 `http://127.0.0.1:3001` 打开，进入右侧「原理图」查看；若想看更大，可放大或把双栏分隔线向左拖。源码 Git 提交不包含这些用户图纸。

## 限制与 Git

此次只验证已有图纸读取/显示，没有生成新电路、执行网表/DRC、符号—焊盘映射或仿真。导出是快照，宿主修改后需手动重新读取；选中的原理图有多页时官方接口导出整份 ZIP。完整 P0、自动绘图和硬件验收仍未完成。

用户要求的当前项目先提交为 `757d32d`（P1/P2 初始实现），预览实现另作后续提交。仓库位于 `C:/Users/ffggf/Desktop/harderagent`，本地分支 `main`。没有配置远程 URL，因此未执行推送。
