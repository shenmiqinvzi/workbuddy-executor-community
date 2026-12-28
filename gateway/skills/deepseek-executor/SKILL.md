---
name: deepseek-executor
description: 协作任务先判断由 Codex 直接处理、交给 WorkBuddy 或交给 DeepSeek Harness，并说明理由。选择 DSH 时，通过 deepseek MCP 连接 Harness 原生 Host，按现有流程预检、派工、返工和验收。
---

# DeepSeek 执行官

Codex 负责派工、必要核对和返工；DeepSeek Harness 的原生会话使用该会话自己的模型、工具和 Skill 实际执行。模型由 Harness 会话配置决定，产品名不代表执行模型一定是 DeepSeek。

## 先置判断

接到新任务时，在查模型目录、准备会话或发出派工前，先按用户要求、任务所需入口、可独立交付的范围和验收成本判断执行方。回复一行「执行方式」和针对任务的一条理由。用户已指定自行处理或某个执行器时优先遵从。续接已有任务时，通过原 taskId 和原轮次核对原执行方；发现占用或停止未证时，先回读原操作。

| 执行方式 | 判断依据 |
| --- | --- |
| **本体（Codex）** | 当前上下文足以完成的小改、问答、关键设计、跨任务协调和最终验收。技能或网关自修由本体在隔离副本完成。交接与复核的成本超过收益时也由本体处理。 |
| **WorkBuddy** | 必须使用 WorkBuddy 的原生桌面、专属会话或工具，或用户指定 WorkBuddy。说明具体依赖的入口或能力。 |
| **DSH** | 需要独立 Harness 会话完成有明确范围、可独立验收的开发、测试、调查或复审，或用户指定 DSH。说明要隔离的工作或要独立核实的证据。 |

两端都适用时，按已授权的入口、可用能力及可比较的已知费用选择；缺少关键事实时说明待核对项。用户指定的执行器不可用时保留原选择，说明阻塞，改选须重新确认。选本体即可直接推进，无需执行器探查。选委派时，把理由和交付边界说明清楚，再按现有流程只读查会话与实时目录、核对模型和费率、预检并取得用户确认。判断结果只决定下一步走哪个入口；模型准备与派工由原有确认和准入控制。

## 连接与派工

- 使用 `deepseek` MCP。没有工具或连接失败时读 [安装与恢复](references/setup.md)；已安装的 MCP 暂未进入当前对话工具列表时，可使用项目自带的同一 MCP 客户端。Skill 本身不包含连接程序。
- 已知 taskId 时先用 `deepseek_list_tasks({taskId, detail:"recovery"})` 查看原任务的本地回执。若客户端不支持恢复详情，先查 `deepseek_list_tasks`，再核对原任务编号。本地的 `working` 不能证明宿主仍在线。首次连接用 `deepseek_health` 和 `deepseek_list_sessions` 核对 Host、profile、会话及工作目录。存在多个 Host 或会话时明确选择，不凭最新时间猜测。App 和网页可以使用不同 profile、工具与模型。
- 使用专用 Harness 会话。新建会话要给出真实工作目录；绑定后返工保留同一 Host 与 sessionId。当前会话执行中时等待，不重叠派工。
- 新任务先用 `deepseek_list_models({hostId})` 只读列出来源、模型、推理档位和费用，明确告知未知价格可能计费。用户确认本次选择后，向 `deepseek_send_task` 传入 `expectedSelection: {providerId, modelId, reasoningEffort}`。只有目录无推理选项时才传 `reasoningEffort: null`。不根据会话现状推断授权，不自动换用其他模型。
- 支持 `deepseek_preflight` 时，首次派工前用本次 hostId、sessionId、workspace、expectedSelection 和 acceptanceCommands 预检。能读取本次工具清单时附 clientTools。检查 ready 和每项提示，阻塞时修正后复查。将通过后返回的 preflightFingerprint 一并交给 deepseek_send_task，指纹失效不能删掉重送。旧版缺少该工具时说明未预检并沿用原有核对流程。
- `deepseek_send_task` 一次写清目标、允许修改的范围、真实输出路径、验收标准和合理期限。验收命令每项是含 executable、args、cwd、timeoutSeconds、inputs 的 JSON 字符串。保存 taskId，不因 MCP 断线或等待超时重新发送同一目标。
- 将下面的回报要求加入目标，并按任务调整：

> 使用本 Harness 会话自己的工具实际完成任务并自检；只修改授权范围，不改桥接插件、连接配置或自行写记忆。回报简短结果、实际成果的绝对路径、关键来源或测试证据、未解决问题和额外修改。执行历史由 Harness 和 Gateway 保存，只在任务要求时另写日志文件，不贴回长日志。

## 中断恢复

1. 默认只查本地。调用 `deepseek_list_tasks({taskId, detail:"recovery"})` 后查看 `tasks[0].recovery` 的 `facts`、`missing`、`next` 和 `forbidden`。不传 taskId 时返回最近的本地记录。空列表只表示当前任务库查不到，核对原任务库和编号，不能据此重新发送。
2. 需要同步时，显式调用 `deepseek_get_task({taskId, detail:"recovery"})`。它只为未结束的请求读取原宿主事件，可能更新本地任务记录。对照 `task.recovery.observation` 内的 `before`、`after` 及 `sameAttempt`。轮次变化就重新核对本地回执，旧轮证据不能用于新轮。事件引用仅覆盖最近 64 条，游标可包含其他请求的进度。
3. `facts.stop` 为 `unconfirmed` 时保留会话占用。助手已发消息、等待超时、连接丢失和收到取消请求都不能证明原轮已停。只在原宿主恢复连接或处理原会话输入，然后继续核对原任务。出现 `terminal_event` 时仍需核对执行结果和模型证据，`not_admitted` 表示明确未获准发送。恢复提示本身不授予派工或验收权限。

## 监督与返工

- 在支持返工草稿的开发版，原轮已结束且独立检查有失败时，调用 `deepseek_list_tasks`，带原 `taskId` 和 `detail: "draft"`。只读核对 `reworkDraft` 的轮次、范围、未满足项及暂停原因。约束是原文，人工核对实际差异。仅当状态为 `review` 并已确认同任务返工时，编辑反馈后通过 `deepseek_continue_task` 携带原 `taskId`、`expectedDraftId`（草稿的 `draftId`）、`feedback` 和原 `expectedSelection`。不得替换检查或绕过过期校验。已提交或结果未知时先回读原任务，勿再发一轮。`paused` 先解决原因。草稿不提供自动派工许可。

- 默认精简返回；完整事件保留本地。使用约40–50秒的有界 `deepseek_wait`，有新事件再处理，不反复读取全量历史或独立重做已交出的任务。
- 消息受理只表示进入会话；`working` 表示执行中，`needs_review` 表示本轮结束等待核对，`accepted` 表示已记录独立验收。没有成果或明确失败就如实报告。
- `blocked` 时同时检查 `runOpen` 与 `blockingKind`。仍在运行且等待输入或权限时，在原生 Harness 界面处理；不扩大执行权限、不自动批准未知操作。已结束且回报阻塞或失败时，按实际问题补充条件，再决定原会话返工。取消请求与实际停止分开判断，取消后确认原轮次停止再派下一轮。
- 断线先恢复原 Host 和任务，依据原生请求编号、轮次及事件游标核对状态；发送结果不确定时不盲目重发。执行中断后检查原会话和已有文件再决定恢复。
- Codex 不代写任务成果并归为 Harness 执行。必须接手时明确执行者和范围。

## 核对与交付

支持阶段对照的开发版可以在派工前对已授权的原命令运行 `node dist/check-cli.js dsh --run-copy request.json`，在项目副本保存基线。未授权的阶段用 `--skip` 留下记录。只执行信任的命令，副本不限制进程访问。启用对照后，本轮停止并进入 `needs_review` 时，在同一任务库按原命令逐项运行 `after`，用 `deepseek_get_task` 的 `evidence` 查看 `checkComparisons`。只有本轮各项独立通过且输入及证据仍匹配，才能登记验收。缺少基线只说明无法比较。未使用对照的历史任务沿用原验收方式。

1. 核对新任务的 `expectedSelection` 与本次请求的 `modelEvidence`。记录缺失或不符时不得验收。用 `deepseek_get_task(detail: "evidence")` 查看精简执行证据，核对 Host、sessionId、attemptId、工具调用和当前轮次结束；只用当前请求关联的结果判断完成。字段标记截断或有具体排查需要时再读 `detail: "full"`，不要将其中系统提示、推理流和私人历史贴回聊天。
2. 按任务读必要的实际成果：小文件看内容，代码看相关 diff 与测试，事实查询核对关键来源。简短回报和文件非空不能代替内容验收。
3. 不合格用 `deepseek_continue_task` 集中列出问题及改好标准，保留原目标、会话、模型绑定与修改范围。历史任务没有绑定时，首次续派要传入用户已确认的 `expectedSelection`。验收标准默认追加；要求明确改变且与旧标准冲突时，使用 `acceptanceMode: "replace"` 并给出完整、非空的新 `acceptanceCommands`，避免同时要求旧值与新值。等新轮次结束再核对。
4. 检查通过后用 `deepseek_accept_task` 保存具体 evidence 和真实 artifactPaths；该工具只记录验收，不代替检查。用户选择自己验收时，也先确认匹配轮次真实结束，再保留 `needs_review`。

最终给出完成状态、真实成果入口和影响使用的未解决问题。没有用量测量时不声称节省百分比。连接异常不自动降级为独立 Harness CLI、隐藏 Agent 或 UI 代发任务。
