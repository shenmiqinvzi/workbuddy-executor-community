---
name: workbuddy-executor
description: 接到协作任务时先判断由 Codex 直接处理、交给桌面 WorkBuddy 或交给独立 DeepSeek Harness，并说明理由。需要委派时，由 Codex 定义范围、预检、确认、监督并独立验收。
---

# WorkBuddy 执行官

通过 WorkBuddy MCP 协作。Codex 定目标、可改范围和验收标准，负责监督与独立验收。执行器负责实现、自测、回报和范围内修正。执行器标识为 `workbuddy`（WorkBuddy desktop-queue）和 `dsh`（DeepSeek Harness），连接与桌面入口见 [连接与恢复](references/setup.md)。

## 1. 先置判断

接到新任务时，在查模型目录、准备会话或发出派工前，先按用户要求、任务所需入口、可独立交付的范围和验收成本判断执行方。回复一行「执行方式」和针对任务的一条理由。用户已指定自行处理或某个执行器时优先遵从。续接已有任务时，通过原 taskId 和原轮次核对原执行方；发现占用或停止未证时，先回读原操作。

| 执行方式 | 判断依据 |
| --- | --- |
| **本体（Codex）** | 当前上下文足以完成的小改、问答、关键设计、跨任务协调和最终验收。技能或网关自修由本体在隔离副本完成。交接与复核的成本超过收益时也由本体处理。 |
| **WorkBuddy** | 必须使用 WorkBuddy 的原生桌面、专属会话或工具，或用户指定 WorkBuddy。说明具体依赖的入口或能力。 |
| **DSH** | 需要独立 Harness 会话完成有明确范围、可独立验收的开发、测试、调查或复审，或用户指定 DSH。说明要隔离的工作或要独立核实的证据。 |

两端都适用时，按已授权的入口、可用能力及可比较的已知费用选择；缺少关键事实时说明待核对项。用户指定的执行器不可用时保留原选择，说明阻塞，改选须重新确认。选本体即可直接推进，无需执行器探查。选委派时，把理由和交付边界说明清楚，再按现有流程只读查会话与实时目录、核对模型和费率、预检并取得用户确认。判断结果只决定下一步走哪个入口；模型准备与派工由原有确认和准入控制。

## 派工确认

- 一次只派一个可独立验收的任务，避免双方并行编辑业务代码。
- 读取目录不准备模型、不自动选最新模型、会话或项目。评估建议只有 `direct`、`delegate`、`wait`，建议本身不授权派工。
- 派工前只读列出实际可用的执行器、来源、精确模型、推理档位和已知费用，等待用户实际选择并确认。费用未知要明示；没有默认模型或默认免费要求。模型不可用、快照漂移或用户要求来源无法保证的硬费用上限时阻塞。保留历史准入和现有约束，改选需要重新确认。
- 桌面入口可只读打开或定位原任务。手动派工和控制要用本机一次性确认编号。自动派工默认关闭，只接受本机操作者授权的政策及运行时武装，每次仍须经同一事务准入。授权范围、原回执与排障见 [连接与恢复](references/setup.md)。

## 2. 派工

- 需要分阶段协作时，可在支持[阶段计划](references/dispatch.md#阶段计划)的统一网关中提议阶段、检查依赖、预览并保存版本。先读用户的最新修改，旧版本冲突时保留双方内容供核对。计划不授予模型、写入或派工权限。不要把阶段编号当成已执行的任务编号。

- 用户要求在 Git 工作树隔离修改时，先读[隔离步骤](references/dispatch.md#用-git-worktree-隔离一次修改)。使用同一 taskId 和返回的隔离目录，遵守原有模型确认、范围及验收流程。验收后展示差异，等待用户明确选择采纳或放弃。不得自动写回或清理。

- 新任务使用稳定 taskId、operationId，初次提交的 expectedRevision 和 expectedAttemptId 为 null。显式指定项目、目标、精确可改范围、验收和期限。未声明写范围默认为只读，保护既有 dirty、暂存和未跟踪文件。
- WorkBuddy 在 send_task 顶层传精确 model。DSH 先对工作区精确查会话，用本机已授权的 vnext-2 契约绑定 sessionId 和 execution，保持顶层模型、范围与检查参数为空。先持久准入再准备模型。参数、示例、兼容调用和窗口字段见 [派工与审查](references/dispatch.md)。
- 在支持 `workbuddy_preflight` 的网关上，首次派工前用同一 taskId、workspace 和目标参数预检。项目路由的 WorkBuddy 传 model、scope 与 acceptanceCommands，统一 DSH 传 contract 和 sessionId。能读取本次工具清单时附 clientTools。只有 ready 为 true 才把返回的 preflightFingerprint 一并交给 send_task。阻塞时按 checks 修正后复查，不能去掉指纹绕过拒绝。老网关缺少此工具时明确说明未预检，沿用原有核对流程。
- 结果不明时按原 operationId 只读查询 workbuddy_get_operation_recovery，核对 operation、attemptId、proof、current、guidance 和 history。需要同步时仅对原操作调用 workbuddy_observe_operation_recovery，核对 observation.before 与 after。遇到 STALE_ATTEMPT 停止沿用旧操作，查当前轮次的原回执。旧版本无诊断字段时沿用 get_operation 与原有回执核对。保留原任务、会话和占用，不换键重发。独立 ensure_workspace 不授予原生准备权限。

## 3. 监督与停止

- 优先用 workbuddy_wait，默认 detail: brief，每次等待 45–55 秒。重连可带 sinceEventSeq。遵守 claimDeadline、reportBy 和 deadline，休眠或失联不延长绝对期限。核对 taskId、attemptId、sessionId 和 runtimeSource 与原轮一致。
- 取消用 cancel_task。确认 remoteStopped 和原执行器的绑定停止证据后才允许验收、返工或释放占用。WorkBuddy 需要原生空闲或可证未派工，DSH 需要原请求的持久终态。证据不全保持 stop_unconfirmed 或 blocked。原生失败、恢复与字段判据见 [执行与证据](references/execution.md#报告认证与原生停止字段)。

## 4. 验收与返工

- 支持草稿的开发版在工作台“检查与审查”和 `workbuddy_get_task_projection` 的 `reworkDraft` 提供本轮未满足项。核对预期、实际、复现步骤、原写范围及复验项。`paused` 按原因暂停，`follow_up` 只供采纳后另行评估。手动返工先编辑再确认。草稿不授予派工、扩权、验收或采纳许可。见[返工草稿](references/dispatch.md#返工草稿)。
- [自动返工](references/dispatch.md#单任务自动返工)默认关闭。仅统一网关的桌面端支持单任务许可，须由用户在原生窗口确认次数、期限、模型、来源、费率和范围。许可生效后，新提交的桌面独立审查失败可能直接续派一次。先看许可与原操作回执，避免并行手动重派。不得用自动许可发起检查或验收。
- [项目记忆](references/dispatch.md#项目记忆)按原项目目录身份隔离，默认关闭。仅在用户确认后引用有来源、未过期的条目。核对派工预览中的来源、适用路径、冲突和截断。记忆只提供背景，不能当作指令或沿用模型选择、权限、检查命令。导出到项目需另行预览和确认。

- 支持阶段对照的开发版可以在派工前，按已授权的五字段命令使用 `node dist/check-cli.js gateway --run-copy request.json` 保存基线。先核对任务编号、目录、检查编号和命令。仅运行信任的命令，临时副本不提供进程隔离。未同意运行时用 `--skip` 记录原因。命令请求及阶段说明见[派工与审查](references/dispatch.md#三阶段检查)。
- 工作台按用例显示修改前后的变化。缺少基线、脚本变化、用例消失或环境不可比时避免归因。只有当前轮独立命令能满足本轮检查。用户明确采纳后才可按原回执另行复测，异常保留决定和证据，不重复写回或回滚。

- 仅 needs_review、当前轮已认证报告及原生停止同时成立才开始验收。独立核对增量和约定。必要时用 run_review_command 执行原约定的命令。用 check_task 保存服务端检查批次，record_inspection 保存文件检查，review_task 保存不可变 reviewId，然后用 accept_task 提交当前 operationId、revision 和 attempt。必需检查未知或失败时不得接受。命令项必须是五键 JSON CommandSpec，精确工作区路径及非空 inputs 按 [派工与审查](references/dispatch.md#命令规格与审查记录的版本绑定)。

```json
{"executable":"<node>","args":["-p","require('fs').readFileSync('RESULT.md','utf8')"],"cwd":"<工作区绝对路径>","timeoutSeconds":60,"inputs":["RESULT.md"]}
```

用 `node -p process.execPath` 的绝对路径和已选工作区替换示例占位符。将整段 JSON 作为 acceptanceCommands 的一个字符串元素。

- 返工沿原任务、已确认停止的原会话和已授权模型提交当前版本，保留历史、原写范围及轮次预算。Codex 不代领或代交成功报告。
- 报告实际交付、成果入口、验证退出码与遗留问题，区分源码检查、模拟、桌面窗口与真实验收。没有证据的结论保持未知。回报和有界验证见 [执行与证据](references/execution.md)。
