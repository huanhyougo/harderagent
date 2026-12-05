# Harder Power 分支闭环 + 数字控制 + MATLAB 原生模型集成证据

- 日期：2026-12-05
- 范围：`apps/server/src/power/closed-loop/` 的单源分支 DAG、ngspice 连续/采样 PI、原生 Simulink/Simscape 生成器尝试、测试与原始产物。
- 结论：**ngspice analog 与 ngspice digital 实际跑通分支 fixture；MATLAB analog/digital 未跑通，明确保持 unsupported。四组合不是 4/4 通过，本文不把 .slx 生成成功当成仿真通过。**

## 1. 组合状态

| 组合 | 状态 | 证据 |
| --- | --- | --- |
| `ngspice:analog` | `completed`（分支 fixture，baseline/candidate） | 实际 ngspice-47 trace、metrics、SHA256 |
| `ngspice:digital` | `completed`，但为 **bounded aperture approximation**，不是 exact-discrete | 实际 ngspice trace；隔离递推最大误差 `2.709e-6` duty |
| `matlab:analog` | `unsupported` | 原生 `.slx`/workspace 已生成；Simulink 在 `3.707e-5 s` 停止于真实代数环，无完整 trace |
| `matlab:digital` | `unsupported` | 同一个未通过的 Simulink 网络；无完整 trace |

`CLOSED_LOOP_CAPABILITIES` 因此只有：

```text
ngspice:analog   supported
ngspice:digital  supported_approximate
matlab:analog    unsupported
matlab:digital   unsupported
```

## 2. 分支 DAG

- 恰好一个 `external_input`；每个转换级一个父轨、一个子轨；同一父轨可有多个 Buck/LDO/load-switch 子级。
- 每个子轨只能有一个驱动级；多驱动/电源合并、环、孤立级、树外负载全部 `unsupported`。
- 父轨 KCL 同时包含：本地负载、所有子级输入电流、该轨 shunt 电容支路。没有把负载取 `max` 或把子级电流漏掉。
- 所有使用轨必须有显式 metric、去耦；所有 load 必须有显式 path/mode；未知负载/未知器件阻断完整验证。
- 电容保持每颗独立 `L_esl → R_esr → C_eff → return`；同一轨多颗不同 ESR/ESL 电容不折叠，ESR 不进入 DC 串联路径。
- 分支 fixture：12 V → U1 Buck 5 V → U2 LDO 3.3 V；U2 同时驱动 U3 load-switch 3.3 V_SW 和 U4 LDO 1.8 V；R2/R3/R4/R5 负载；VOUT_5 上 C3+C6 两颗不同 ESR/ESL 电容。

## 3. 数字控制规则（两端）

### 3.1 显式模板

```ts
digital: {
  sampleTimeS: number;
  firstSampleS: number;
  sampleApertureS: number;
  integrator: 'current_error_update_then_output';
  antiWindup: 'clamp';
  computationDelaySamples: 0;
  outputHold: 'zoh';
}
```

### 3.2 递推

```text
e_n = referenceV - vout(t_n)
x_n = clamp(x_{n-1} + enable_n * ki * Ts * e_n, dutyMin, dutyMax)
d_n = clamp(kp * e_n + x_n, dutyMin, dutyMax)
duty(t) = d_n, t ∈ [t_n, t_{n+1})
x_{-1} = initialIntegrator
```

- **current-error update-then-output**；不是先用旧状态输出、再更新。
- integrator clamp 到 `[dutyMin,dutyMax]`；不是 conditional freeze，也不是 back-calculation。
- stage enable 同时进入积分递推和 duty/plant 乘法；两端一致。
- 零计算延迟、ZOH；首采样由 `firstSampleS` 明确。
- ngspice 使用非重叠 `oldState` / `error sample` / `newState` 三相，`oldState` 通过理想缓冲采样，避免采样孔径内把新状态反馈到旧状态。
- 有限孔径是 **bounded approximation**：隔离恒误差测试 per-sample 误差约 `2.7e-6` duty；没有声称与瞬时 Simulink 采样无条件等价。

### 3.3 隔离递推证据

- 脚本：`.harder-validation/closed-loop/recurrence-probe.mts`
- 网表：`.harder-validation/closed-loop/recurrence/recurrence.cir`
- 原始 trace：`.harder-validation/closed-loop/recurrence/recurrence-trace.csv`
- JSON：`.harder-validation/closed-loop/recurrence/recurrence-review.json`
- 结果：固定 `e=0.1`、`Ts=2us`、`aperture=0.2us`，`x` 每拍增加约 `ki*Ts*e`，最大误差 `2.708666e-6`；负误差、首采样和饱和退出在 `tests/power-closed-loop.test.ts` 中覆盖。

## 4. ngspice 分支实测

证据目录：

- 汇总 JSON：`.harder-validation/closed-loop/integration-evidence/branch-comparison.json`
- 基线 trace：`.harder-validation/closed-loop/integration-evidence/closed-loop/1355bdac-0ec1-4b47-b3a6-35a69c802553/trace.csv`
- 候选 trace：`.harder-validation/closed-loop/integration-evidence/closed-loop/723ef2f6-7d2d-49a2-a946-11090056d77d/trace.csv`
- 数字 trace：`.harder-validation/closed-loop/integration-evidence/closed-loop/a71930e0-ee77-45f0-8a55-7655b2b3c9a9/trace.csv`

基线/C4 22 µF 候选（同 fixture、同场景、同阈值）：

| 指标 | 基线 | 候选 | 数字基线（独立模板） |
| --- | --- | --- | --- |
| R3 droop | `0.17523433 V` | `0.16626945 V` | `0.17632693 V` |
| R3 overshoot | `0.03571032 V` | `0.02654624 V` | `0.03630933 V` |
| R3 recovery | `0.11214266 ms` | `0.11943177 ms` | `0.11120696 ms` |
| R5 droop | `0.0936059 V` | `0.09360342 V` | `0.09341903 V` |
| 1.8 V 稳态均值 | `1.794 V` | `1.794 V` | `1.794 V` |
| 5 V 稳态均值 | `5.00013690 V` | `5.00016654 V` | `5.00267900 V` |
| 源 min | `11.8825706 V` | `11.8991097 V` | `11.9673623 V` |
| 源峰值电流 | `1.15136312 A` | `1.05687579 A` | `0.768625445 A` |
| 启动峰值电流 | `27.2100865 A` | `27.2100865 A` | `27.2388732 A` |

解释（只限该 fixture）：

- C4 改变使 R3 droop 约下降 5.1%，overshoot 下降约 25.7%；R3 recovery 略变长，未写成全面改善。
- R5/1.8 V 支路几乎不变，不能把上游改动外推到所有支路。
- 源峰值电流下降约 8.2%；启动峰值不变，说明存在上游/启动侧副作用。
- 两轨稳态均值接近 nominal 不代表整板验证；平均残差不是开关纹波。

关键文件 SHA256：

- 基线 `netlist.cir`：`fbed76200a0aab6c9c114d4bbf834d7a3c1463b2ede8de230ce9857cd9c5b606`
- 基线 `trace.csv`：`dd745ec49cc084807086a8d4bfba3518e1f1ec20711cbf8b1e27f49c56645e71`
- 候选 `netlist.cir`：`0de75dd58fb1ac62fead77b46301a62b9d95ccba775dc717db883e64f83a802a`
- 候选 `trace.csv`：`698c2433bfc02ed600db4e1efe8f3e60684c291eb8991c03e71aa8927bb77ee1`
- 数字 `netlist.cir`：`b38c7b8cc73576656b173cee894739c41ee37b96d8b7ebb1497ebe5a4d22abe3`
- 数字 `trace.csv`：`38e16e17f49953f63596925287cbb7393ddab9dd2107ea4b1252cb9e6c8ad728`
- 汇总 JSON：`EF407EAF92B734663E48EA68A476E98C7E1301F7E2F65F061225AFABCE2AF4DC`

## 5. MATLAB 原生模型尝试

已生成真实可编辑模型与 workspace：

- 模型：`.harder-validation/closed-loop/native-artifacts/closed-loop/b7c00777-055f-40eb-ae35-179ff6a74927/harder_closed_loop_native.slx`
- workspace：同目录 `harder_closed_loop_native_workspace.mat`
- 生成脚本：`apps/server/src/power/closed-loop/matlab/build_native_closed_loop.m`
- 模型哈希：`.slx` `620AF09ACEE758034059C9827D8B8E2CE4C54924D4A1DD6C042C4AB52A77B3F7`；`.mat` `222C98D58263FCD24AFA672869E34DDD286AFEEA90A5DA821C6E5BFC76B98F96`
- `.slx` 使用原生 Simulink/Simscape 块：DC 源、R/L/C、受控源、电压/电流传感器、Transfer Fcn、Sum/Gain/Saturation、离散 Unit Delay/ZOH；不是 S-function 或外部 `ode15s` 包壳。
- workspace 保存 enable/load 波形，并设置 `PreLoadFcn` 加载 `.mat`；重开模型不需手工 `assignin`。

**真实失败**：Simulink 在 `3.707e-5 s` 停止，报告 `LdoSat4`/`LdoNonNeg4`/`LdoIin4`/`Vstage`/`IinProd` 等代数环无法收敛；同时有代数环不连续警告。没有生成 `trace.csv`。因此 MATLAB 组合保持 `unsupported`，没有伪造四组合通过。

未完成原因：由理想受控源和传感器构成的 Simscape 网络在 LDO/load-switch 多分支上仍有代数环；没有用隐藏诊断、S-function、外部 ODE 或普通 RC smoke 绕过并冒称通过。

## 6. 测试

实际执行：

```text
node --import tsx --test tests/power-closed-loop.test.ts
# 9 tests, 9 pass, 0 fail

npm run typecheck
# exit 0

npm test
# 124 tests, 124 pass, 0 fail
```

覆盖：

- 分支 DAG：4 个转换级/5 条轨，U4 与 U3 同父；同轨 C3+C6 两颗不同 ESR/ESL 电容并联，netlist 分支数断言。
- 相关负载错峰：R3 先跃迁，R5 偏移后跃迁；按各自波形相加，不取 max。
- 未知器件 U99 接 VOUT_5 但不在 loads/stages/decoupling → `unsupported`；不只测 synthetic unknown。
- 数字恒误差递推、负误差、首采样、饱和进入/退出。
- 现有 cap ESR DC、严格 trace、时间积分、recovery 边界、取消/超时/独立 TEMP 保留。

## 7. 未覆盖/不可声明

- 多源、电源合并、环、悬浮回流、完整板级拓扑仍不支持。
- ngspice digital 是有限孔径近似，不能称 exact-discrete；MATLAB 无完整离散 trace。
- 平均残差不是 switching ripple；平均电感峰值/RMS 不含 switching ripple，不能判磁饱和通过。
- 阶跃不产生精确 phase margin；LDO vendor loop、load-switch 反向阻断、热、EMI、PCB 传输线未建模。
- 无 EN/PGOOD 动态，仅显式 stage start/soft-start 时序假设；不是完整时序验证。
- 没有对整板/所有轨做通过判定，也没有提交、安装或修改共享契约/service/UI。




