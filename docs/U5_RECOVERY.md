# U5 故障恢复助手

[开发计划](DEVELOPMENT_PLAN_V1.md#u5--p0--故障恢复助手) · v0.9.2 开发项 · 接续 [U4 派工预检](U4_DISPATCH_PREFLIGHT.md)

派工后客户端失联时，先找回原任务。保留原任务库、项目、执行器、操作编号和会话。不要换编号、切换来源或创建另一份请求来试探上一次是否成功。

## 在工作台处理故障

在派工回执、任务详情或隔离修改页查看已知事实、缺失证据、下一步和操作限制。默认读取已保存的记录。桌面上的「更新执行状态」会显式同步原轮次。普通浏览器只读，读取失败时不要用旧页面确认。

| 看到的情况 | 先核对什么 | 可以继续的条件 |
| --- | --- | --- |
| 准备过程被中断，尚无轮次 | 原操作、预留会话和原生历史是否可读 | 只观察预留会话。证据足以证明未派出时，才能在本机确认关闭 |
| 已发送但客户端没收到回复 | 先查原操作或本地回执，再显式同步同一请求 | 收到原轮结果，核对会话、请求、轮次和停止证明 |
| 有报告但执行器仍忙，或已超时 | 查看原生停止记录、后台工具与清理情况 | 停止已证后再检查报告、范围和审查资格。超时不能释放名额 |
| 检查器异常、审查已过期 | 本轮检查项、输入和审查对应的任务版本 | 修复检查环境，按本轮重新检查。检查器异常不能判作业务失败或成功 |
| 目标文件冲突 | 原项目本地改动、Git 基线和完整差异 | 保留冲突文件，处理后刷新预览，由用户决定是否采纳 |
| 写回结果未知 | 查工作树回执和两个目录，勿仅凭任务已验收推断写回成功 | 回执未明前不重复写回、不清理 |
| 已采纳但目录仍占用 | 核对原决定和第一次采纳时间，确认没有需要保留的新文件 | 释放目录后只重试清理，保留原采纳回执 |

## 按原身份查询

**统一网关**　使用原 `operationId` 调用 `workbuddy_get_operation_recovery`。`current` 给出任务状态、版本、轮次及占用情况。`guidance` 给出诊断代码、能否观察、缺失项、建议和限制。`proof`、`available` 和 `history` 是原始证据、可在本机确认的决定和历史记录。

需要补充证据时，对同一操作调用 `workbuddy_observe_operation_recovery`。核对 `observation.before` 与 `after` 的轮次、状态和证据引用。若出现 `STALE_ATTEMPT`，按当前轮次找对应操作。历史操作不能引用新轮次的回执来关闭任务。人工对账和关闭仍由[本机恢复入口](../gateway/src/recovery-console.ts)确认，新决定中的 `transition` 记录执行前后的任务状态及占用。历史决定没有这个字段时不补造数据。对账不重发，人工停止声明与原生停止证据分别显示。

**独立 DSH**　原 `taskId` 是查找起点，必须使用原库。开发版用以下两个调用区分是否接触执行器。

1. `deepseek_list_tasks({taskId, detail:"recovery"})` 只查本地。`tasks[0].recovery` 给出 `facts`、`missing`、`next` 和 `forbidden`。空列表只代表当前库查不到。回执中会话占用仅反映该库，不能据此推断其他实例空闲。
2. `deepseek_get_task({taskId, detail:"recovery"})` 对仍未结束的原请求显式同步。对照 `task.recovery.observation` 中的前后记录和 `sameAttempt`。如果轮次不同，返回本地回执重新核对。诊断引用限最近 64 条事件。需要独立验收时再用 `detail:"evidence"` 查看工具证据和匹配的结束事件。

旧客户端缺少恢复详情时，保留原身份，按[原有同步方式](../gateway/docs/DEEPSEEK.md)核对已有记录。若原库、宿主或操作不明，保留现场。

## 逐项验收

2026-12-24 · Windows · 基线 [U4 提交](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/cc4a221c4b25e4ad23efc44ec610fe8ea15333c5) · 首轮 JS 构建摘要 `895fd372d85245ceb17732932d6a5fb44e01d50fb1ef4ece8097eb71048fb6c6` · 修正后 `18f915daec11c5359b385b323787b3db7831426fd2690a194a59acc2eb9a8384`

| 编号 | 验证与实测结果 | 证据 |
| --- | --- | --- |
| U5.1 | 统一队列用模拟执行器完成一次交接，调用方放弃首次返回值，再用两个新连接同步。原会话、轮次相同，仅一份队列请求和一个有效报告。独立 DSH 另测实际关闭客户端、丢弃回复和两个进程恢复 | [统一队列](../gateway/test/desktop-queue.test.ts)、[独立 DSH](../gateway/test/deepseek-coordinator.test.ts)、[真实任务](#独立-dsh-真实任务) |
| U5.2 | 注入准备中断、报告已到但原生仍忙、超时、异轮终止和迟到事件。缺少停止证明时保留占用，不允许验收或返工。原轮停止后恢复适用操作。新一轮开始后，旧操作无法观察或关闭新轮次 | [准备阶段](../gateway/test/t4c-preparation-observation.test.ts)、[任务详情](../gateway/workbench/test/task-panel-recovery.test.mjs)、[回执](../gateway/workbench/test/dispatch-project.test.mjs)、[DSH MCP](../gateway/test/deepseek-server.test.ts) |
| U5.3 | 真实临时 Git 项目分别触发同名冲突、补丁已应用但写回回执未落库、目录锁定。未知时拒绝再次应用和清理。解锁后只重试清理，第一次采纳时间、原文件摘要与索引不变 | [文件与回执](../gateway/test/desktop-worktrees.test.ts)、[界面](../gateway/workbench/test/worktrees.test.mjs) |
| U5.4 | 两个进程争用同一恢复决定，只有一次关闭事件和一份确认生效。分别在释放容量后、写审计前、消费确认后注入异常。另一连接读到任务、事件、占用、审计和确认状态均回滚，原确认仍可正常使用 | [R02、R10、R12](../gateway/test/t4b-operation-recovery.test.ts) |

### 双进程复验中发现的问题

在[桌面端到端用例](../gateway/test/desktop-dispatch-e2e.test.ts)丢弃调用方返回值，等队列完成交接，重启桌面服务，再从两个独立进程同步。首次复现两种 `READ_CONFLICT`。WorkBuddy 端的另一窗口已保存文件范围检查，统一 DSH 端的另一窗口已推进事件游标。

修正后，文件范围检查只在原任务、轮次、会话、业务状态及停止条件仍匹配时重新计算一次。DSH 在原请求、宿主、会话、轮次与执行记录均已核对且该页已处理时读取已存结果。没有重发、重复取消或改用旧轮次授权。两个入口的重启测试和完整相关回归均通过，两个窗口看到同一待验收任务，模拟原生调用计数各为 1。

### 独立 DSH 真实任务

**首轮**　通过独立 MCP 验证客户端丢失回复后可从原任务恢复。

1. 从[样本生成器](../gateway/scripts/live-acceptance-fixture.mjs)建立新的临时 Git 项目，加入另一个模块、既有修改和未跟踪文件。订单汇总基线 5/7 通过。使用本轮构建、新任务库与 Harness 桌面宿主 `0.2.1-rc.2` 上的专用会话。按已确认选择预检，价格未知。
2. 发送一次修复任务。在测试客户端的 MCP 传输层丢弃首次回复并关闭连接，保留原生宿主运行。重新启动客户端，按原任务编号只查本地。回执显示 `working`、原生停止未确认、仍占用会话，未读取到原生事件。
3. 两个独立 MCP 进程并行调用显式同步，均由 `working` 进入 `needs_review`，仅缺独立验收。核对任务库，只有 1 个任务、1 个轮次，所记录的 45 条原生事件仅对应 1 个请求和 1 个执行轮次。核实请求头选择匹配，`turn/start` 与 `turn/end completed` 对应相同请求，`runOpen=false`。
4. 读取实际差异，只有 `src/paid-summary.mjs` 的筛选改成严格匹配 `paid`。独立复跑 `node --test --test-reporter=tap checks/acceptance.test.mjs` 退出 0，7/7 通过。额外 27 个订单状态组合全部正确。既有改动、未跟踪文件、测试、Git HEAD 与索引摘要不变。记录验收后，另起客户端只读查询得到 `accepted`、`missing=[]`。

**修正后复验**　新建另一份临时项目、任务库和专用会话，用修正后的构建重新执行上述流程。客户端丢弃发送回复。两个进程在执行中同时同步两次，均保留会话占用并提示缺少停止证明。收到匹配的结束事件后，两端均读取到同一个待验收结果。81 条持久事件只涉及 1 个请求、1 个轮次、1 个有效终态。诊断提示摘要已截断，另用执行证据和本地事件计数独立核对。复跑 7/7 及额外 27/27 通过，修改范围及受保护文件核对通过。记录验收后重启查询得到 `accepted`。

**覆盖边界**　真实故障注入位置在客户端接收回复时，未中断用户的原生应用。两个进程模拟两个观察窗口。统一网关用模拟原生边界验证，工作台用 DOM 和桌面策略测试，尚未进行 WorkBuddy 桌面队列真实派工或原生窗口人工验收。本次没有安装、切换配置或发布。

### CI 失败与范围检查复验

[首次 U5 完整回归](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51389020155)的后端串行套件有 1 项失败，发生在统一 DSH 隔离派工重启后的双进程观察。原测试在本地第二次运行时复现。错误栈指向保存工作区检查时的 `SQLITE_BUSY`。两个连接先读同一版本，随后同时尝试写入。[双连接回归测试](../gateway/test/workspace-protection.test.ts)在版本复核与插入之间让另一连接提交，旧实现稳定报 `SQLITE_BUSY_SNAPSHOT`。

修复后通过 [TaskStore](../gateway/src/task-store.ts) 共用事务方法。顶层事务在复核版本前用 `BEGIN IMMEDIATE` 取得写锁，嵌套写入仍用保存点。文件盘点和 Git 检查留在短事务外。另一个观察者若读到新版本，仍按原条件重算一次。新增用例核实竞争写入被挡住，外层事务失败也会撤销检查、事件和版本变更。

**2026-12-24 真实复验**　构建 `4acad75e8749125ca3da332130719f0f343b46f7d7b142a1bfb3fb7a8d0becd8`。在新项目、专用会话和新任务库上使用已经选定的来源、模型及推理档位，价格未知。

1. 派工前用本轮 [WorkspaceProtection](../gateway/src/workspace-protection.ts) 在独立验收库记录工作区基线和唯一可改文件。通过独立 DSH MCP 实际发送一次，丢弃回复，重连两个进程。执行中两端均保留占用，结束后均看到相同待验收结果。76 条事件对应 1 个请求、1 个执行轮次、1 个结束事件，原生请求头匹配。
2. 在独立验收库中让两个进程完成真实工作区盘点，等两端都读完旧记录再同时保存。一个进程写入，另一个按最新版本复核。两个进程均通过，只保存 1 份检查和 1 条检查事件。再次核验当前文件与检查摘要一致。这里单独调用了范围检查组件，统一网关的整条派工链路仍以模拟宿主测试。
3. 仅 `src/paid-summary.mjs` 的筛选条件变化。订单测试从 5/7 提升至 7/7，另测 27 组均通过，测试文件、已有修改、未跟踪文件、Git HEAD 和索引摘要均未改变。登记验收后换进程查询为 `accepted`，无缺失项。

## 回归记录

在 `gateway/` 下构建本轮候选后执行。以下记录仅汇总相关套件。桌面策略复用同一份已构建的 Release 测试程序集，本轮未改 C#。

```powershell
npm run build
npm run typecheck:task-view
npm run acceptance:check
node --import tsx --test --test-concurrency=1 --test-reporter=spec test/preflight-capabilities.test.ts test/project-preflight.test.ts test/deepseek-preflight.test.ts test/deepseek-model-stdio.test.ts test/dispatch-preflight.test.ts test/desktop-preflight-template.test.ts test/mcp-entry.test.ts test/desktop-queue.test.ts test/t4b-operation-recovery.test.ts test/t4c-preparation-observation.test.ts test/t7d-native-stop-declaration.test.ts test/desktop-worktrees.test.ts test/deepseek-coordinator.test.ts test/deepseek-server.test.ts test/dsh-adapter.test.ts test/task-application-service.test.ts test/desktop-dispatch-e2e.test.ts test/skill-copies.test.ts test/skill-sync.test.ts test/workspace-protection.test.ts test/task-store.test.ts test/task-reviews.test.ts
npm run test:workbench
dotnet desktop/test/bin/Release/net10.0-windows/PolicyTests.dll
npm run skill:check
```

首次推送前，后端 19 个相关文件合计 199 通过、1 项 POSIX 专用用例跳过。修复 SQLite 竞争后按上方命令串行复测 22 个后端文件，271 通过、1 项 POSIX 专用用例跳过。工作台 204 通过，桌面策略 310 通过。构建、TaskView 类型、验收矩阵和源码快照校验均通过。

`skill:check` 在首次推送前返回 1，仓库主技能和内置副本一致，本机安装的两份技能文档落后于开发版。安装和版本交付另行核对。
