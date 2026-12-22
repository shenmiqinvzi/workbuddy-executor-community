# 执行、进度与证据

正常任务以 claim 返回的绝对路径和原样命令为准，不自行猜租约或会话。规范随每轮 prompt 重新给出，返工保留 taskId/sessionId 和原失败历史。

文件范围按派工前冻结的基线与scope检查，原有用户改动、Git控制状态和链接别名不能修改。停止后的一次显式get_task/wait同步会保存程序范围检查，纯get_task_projection/HTTP GET只读已存workspaceScope。检查为failed/checker_error、缺失原基线或来源不匹配时不可凭人工note绕过验收；先核对实际问题，保留原失败，不回填白名单。库存不覆盖完整进程文件系统，未知shell外写不能宣称已全面阻止；这类检查是约定加外部哈希，不是操作系统沙箱。

## Worker 执行约定

自行定位、实现和相关验证；范围内代码或测试失败，本轮最多两次针对性修正后复验，无进展或到期如实回报。业务执行遇服务或权限错误停止相关动作，不排障网关、改权限或换 shell。小修改用最小有效检查，不默认完整构建、清理 dist 或安装依赖。

## 有界验证

测试和浏览器样本使用领取契约的 `exec --claim-file ... --command-file ...`。command-file 为 UTF-8 JSON，executable 使用本次安装的真实 Node 路径，下面只是占位示例：

```json
{"executable":"C:/Program Files/nodejs/node.exe","args":["--test","sample.test.mjs"],"cwd":"E:/example","timeoutSeconds":60,"inputs":["sample.mjs"]}
```

按实际运行时间设上限，不统一把长任务裁成短任务。外层上限不能替代样本内部正确退出条件；浏览器样本自身也要设置页面等待/观察时限并关闭自建资源。exec 会限制到本轮 reportBy，报告预留期不再开命令。

Windows 执行器在进程仍挂起时把它加入独立 Job Object，再恢复执行；结束、超时或取消时清理该 Job 中的子进程，不根据进程名推断归属。其他系统使用独立进程组。124 表示超时、130 表示取消；125 或 cleanupConfirmed=false 表示执行监督/清理失败，不能报通过。记录在本轮 commands 目录：实际参数、开始/结束时间、退出码、归属方式、清理结果、stdout/stderr 路径及 inputs 源码前后哈希。

嵌套命令的外层结束可能使内层来不及写最终记录。Windows 下监督器会核对本轮唯一 spec 文件、直接创建的监督进程 PID/命令行与实际系统进程表；仅精确 Job 所有者已退出时记录句柄关闭所证明的清理。实际退出码仍未知，记125，不能当作通过的验证；无法证明归属或退出时仍为 stop_unconfirmed。此过程只补监督证据，不提交 worker 报告，也不清理其他进程。

## 进度与回报

阶段变化或约60秒有意义进展时写 progress-file，再执行契约里的 update 命令：

```json
{"stage":"验证","completed":"入口与异常分支已修正","running":"本地浏览器退出样本，外层上限90秒","blocker":""}
```

lastMeaningfulAt 只随内容变化前进；重复心跳不伪装进展。不修改文件的长测试、等待用户输入、工具超时和会话失联是不同状态，不靠无文件变更自动判死。

最迟 reportBy 开始整理回报（默认预留预算10%，最少5秒、最多120秒）。deadline 是绝对期限，休眠/失联不延长。来不及完成时报告实际部分结果、未验项与阻塞。源码检查、Mock、本地浏览器和真实环境分别标注；报告通常500字内，完整日志用 artifacts 引用。附本次实际命令、退出码、证据和遗留问题。

WorkBuddy 自己用 Write 在 reporting.resultFile 写 UTF-8 JSON，例如：

```json
{"status":"completed","text":"实际结果、修改文件、实际验证和遗留问题","artifacts":["真实成果绝对路径"],"validationRecords":["本轮 commands 目录内的实际通过记录绝对路径"]}
```

status 按实际选 completed、blocked 或 failed。validationRecords 可选，仅引用本轮真实通过的验证；记录中的 inputs 应覆盖被验证源码。未运行的检查不能报通过。网关检查引用的退出码、清理状态与源码哈希；没有引用、inputs 为空或遗漏依赖时，不代表已验证这些源码，覆盖是否足够仍由 Codex 判断。

新版在认证回报中保留引用与记录摘要，finish 和 accept 都复核；回报后修改源码、改写或删除引用记录会阻止验收。旧轮次没有保存引用时不能补称已获此保障。T6 必需命令没有可核验记录时为 unknown，不能凭文字证据补成通过；历史无认证或无基线任务不迁移成 T6 审查。

写完后原样执行 reporting.command，凭据由 helper 读取，不自行拼接。领取后的 prompt 也带同一回报契约。提交失败仅原命令原样重试一次；仍失败保留文件并结束。成功回报或空队列后结束，不循环 claim。已认证迟到报告保留为 blocked，不能覆盖截止结论或作为成功验收。

## 监督和统计

正常使用增量 brief 和45–55秒 wait；查证才请求 full/历史 attempt。重连复用 task/attempt/session，传 sinceEventSeq 延续游标。brief 不是验收证据，仍须真实认证报告、原生停止证明、Codex 独立检查。

受控验收记录每次监督工具名称、耗时、返回字节数，单列 worker 最终报告字节数、从派发到停止的耗时、人工纠错/终止次数。预定 cancel/返工与异常人工干预分开统计。网关内部泵轮询不是 Codex 监督调用；不要混算或据此估算 token 节省。


### 不确定操作恢复（T4B）

先用 `workbuddy_get_operation_recovery({operationId})` 查看原证据与审计；需要收集原来源事件时显式调用 `workbuddy_observe_operation_recovery`。恢复查询不授权派工，找不到回执不能重发。人工处置通过本地 `node dist/recovery-cli.js show|observe|reconcile|close` 控制台，先展示原绑定与影响，再实际确认。reconcile 保留容量；close 需要可靠停止或无 attempt 的未派工证明，不接受报告、不虚构停止。历史缺证继续阻塞，不删除记录、不换身份或模型。部署与真实模型操作仍需原有授权。

### 自动决定的观察

自动政策派出的任务，记录里多一条决定：`policyId`/`policyRevision`/`policyVersion`、`taskId`、`planId`、`operationId`、`status`、`evaluation`（含 `blocks`、`candidates`、`cost`、`rounds`、`history`）与审计。派工前它已被写进持久意图，所以能解释“为什么这一个任务被派、当时看的是什么证据”。

观察顺序：先 `automation.mjs decisions --limit 20` 或面板「自动政策」页看决定现状；`dispatched` 就走正常的 `wait`/`get_task` 与独立验收，`blocked` 只读阻塞码，不重试同样的请求。`executing` 或 `outcome_unknown` 时用决定里的 `operationId` 查原操作凭证（get_operation，或决定记录的 `effectOperation`），核对原生是否已收到提示，再决定是否需要人工恢复；不做“再派一次”“换个执行器再试”或按 TTL 释放占用。

决定不是验收证据，也不替代报告、停止证明和独立检查。撤回或到期只影响之后的任务：之前已派出的任务仍按原任务政策与当前限制核对，缺证据照旧阻塞。审计只追加，不修改历史记录。

T6 的 check_task / record_inspection / review_task / accept_task 都是显式写操作，必须带稳定 operationId 与当前 expectedRevision/expectedAttemptId。每次成功后读取返回的新 revision。程序批次只由后端生成；worker 的自报不具备 independent_reviewer 身份。完整语义检查必须使用原约定中声明的 semantic 项；非契约 acceptanceCommands 只作命令要求，不推测自然语言属于语义检查。源码、报告、停止/执行绑定或证据变动后重新检查并新增 review；不改旧记录。GET 与 get_reviews 只读已有事实。

## 报告认证与原生停止字段

仅 needs_review、认证报告与绑定本轮的原生停止证据都存在时验收。核对 taskId、attemptId、sessionId、runtimeSource 与契约执行器一致，以及 executionStatus 的 remoteStopped=true。WorkBuddy 的停止证据是 nativeStoppedAt 且 nativeStopSource 为 `native_idle`（原生会话经检查确认空闲后写入）或 `not_dispatched`（从未被原生领取，含领取前取消）；原生失败路径还须有 nativeFailure 到 stopControl 的完整时间链和至少两次空闲观察。worker 报告的 end_turn/blocked/failed/cancelled 只结束本轮租约，队列取消与 cancellationRequested 只是请求，都不能单独证明停止。DSH 要核对绑定原请求的终态事件：requestId 与 attemptId、sessionId、hostId 三者与快照一致，terminal 带 seq 与时间，rawType 为 `turn/end` 或 type=cancelled 且 rawType=`agent/inbox/spliced`，且 nativeStoppedAt 与该事件时间相等、nativeStopSource=`dsh_terminal_event`；只认事件名称不算。结果文件存在、进程消失或面板显示停止都不算。Codex 不代领、代写或代交成功报告。

检查本次实际增量与相关边界，区分源码检查、Mock、本地浏览器样本和真实环境。基线检查不替代改动后验证；核对命令退出码、证据与当前源码。修改后重跑受影响检查，可信且对应当前修改的验证无需整套重跑。网关能检查所引用记录的状态和哈希，验证覆盖是否足够、功能是否正确仍由 Codex 判断。
