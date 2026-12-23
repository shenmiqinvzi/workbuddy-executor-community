# Codex → DeepSeek Harness

Codex 通过 `deepseek` MCP 派工和验收；原生 Harness App 或网页 Host 中的专用会话使用自己的模型、工具和 Skill 执行。DeepSeek 任务库与现有 WorkBuddy 任务库分开保存。

开发版支持 [U4 派工预检](../../docs/U4_DISPATCH_PREFLIGHT.md)。调用 `deepseek_preflight` 只核对已选宿主、会话、目录、模型和检查输入。确认报告的 `ready` 为真后，在首次派工时附上同一份 `preflightFingerprint`。

连接中断时参考 [U5 故障恢复助手](../../docs/U5_RECOVERY.md)。先用 `deepseek_list_tasks` 传原 `taskId` 和 `detail="recovery"` 只查本地回执。需要同步才用相同参数调用 `deepseek_get_task`，核对原生请求和前后状态。客户端超时期间原任务可能仍在运行，不另发任务。

## 组成

- `skills/deepseek-executor/`：Codex 的派工、监督、返工和验收流程。
- `src/deepseek-*.ts`：本地 MCP、连接客户端、持久任务管理和事件同步。
- `deepseek-plugin/`：装入真实 Harness Host 的插件，通过本用户的私有 Unix socket 提供有限接口。
- `bin/deepseek-gateway`：Codex MCP 启动入口。

插件连接当前 Host 的原生会话控制器，不另起模型执行进程。Skill 单独安装不能建立连接。App 和网页使用不同 profile 时，模型、工具和 Skill 也可能不同。

这里复用了 WorkBuddy 项目的监督方法：稳定任务编号、持久记录、同一会话返工、精简回报、独立验收，以及断线后先恢复再决定下一步。Harness 提供原生插件和会话控制器，因此连接层单独实现，不需要复用 WorkBuddy 的桌面唤醒与领取队列。

## 本机安装

在项目目录运行构建与检查：

```sh
npm ci
npm run build
npm test
npm run deepseek:plugin:test
node scripts/install-deepseek-skill.mjs
node scripts/install-deepseek-plugin.mjs --profile desktop
```

Harness 插件的安装与加载步骤见 [插件说明](../deepseek-plugin/README.md)。安装器使用目标 App 自带的运行时管理 `desktop` profile；不能用另一版本的全局 `dsh` 代替。它先备份 profile 文件，再添加本机插件依赖和 bundle，保留原有模型、凭据和其他插件。等原生任务空闲后重新加载 profile。

注册 Codex MCP：

```sh
codex mcp add deepseek -- /absolute/path/to/project/bin/deepseek-gateway
```

桌面进程没有正确 Node PATH 时，在注册命令前使用 `--env DEEPSEEK_NODE_BIN=/absolute/path/to/node`。不要覆盖其他 MCP。默认数据库为项目 `data/deepseek/tasks.sqlite`，可用 `DEEPSEEK_DB_FILE` 指定；注册目录可用 `DEEPSEEK_BRIDGE_REGISTRY_DIR` 指定。重新加载 MCP 或打开新 Codex 对话后使用：

```text
使用 $deepseek-executor，让本机 DeepSeek Harness 执行这项任务。
你负责派工、检查真实成果和原会话返工。
```

在当前 Codex 对话尚未重载工具时，可用真实 MCP 客户端检查连接：

```sh
node scripts/deepseek-call.mjs deepseek_health
node scripts/deepseek-call.mjs deepseek_list_sessions
node scripts/deepseek-call.mjs deepseek_list_models
```

该客户端也接受第二个参数作为 JSON 或 `@arguments.json`，用于调用明确指定的 DeepSeek 工具；不会自动创建或派发测试任务。

## 选择模型并绑定任务

先调用 `deepseek_health` 和 `deepseek_list_sessions`，确认 Host、工作目录和专用会话。新任务先调用 `deepseek_list_models`，向用户列出该 Host 的来源、精确模型、推理档位和费用。价格未知时说明可能计费，得到用户本次选择和确认后，才将其填入 `deepseek_send_task` 的 `expectedSelection`。下面的占位符需换成目录里的实际值。

```json
{
  "taskId": "<新任务编号>",
  "hostId": "<已核对的宿主>",
  "sessionId": "<已核对的空闲会话>",
  "workspace": "<会话工作目录的绝对路径>",
  "expectedSelection": {
    "providerId": "<来源>",
    "modelId": "<精确模型 ID>",
    "reasoningEffort": "<推理档位>"
  },
  "objective": "按约定范围执行并自检"
}
```

只有目录的 `reasoningEfforts` 为空时，才填写 JSON 值 `null`。会话当前的选项不能代替用户确认。网关会先保留任务和会话，再准备、回读并提交绑定。每条 `acceptanceCommands` 必须是包含 `executable`、`args`、`cwd`、`timeoutSeconds`、`inputs` 的 JSON 字符串。验收人仍需独立运行约定检查。

任务回读中的 `expectedSelection` 表示授权选择，`modelEvidence` 表示本轮原生请求头或桥接认证的复用请求头。证据缺失或不符时不得验收。续派沿用原绑定，若会话模型变化，先核实并恢复原选择。旧版任务可继续查询，首次续派缺少历史绑定时需显式提交经确认的选择。遇到 `dispatchState=uncertain` 时只同步原任务，禁止重发。

## 任务闭环

先检查 Host 并选择专用会话，核对工作目录后再派工。稳定保存 taskId、attemptId、原生 requestId、Host 与 sessionId。消息受理不等于执行完成，本轮结束进入 `needs_review`，Codex 独立检查后才记录 `accepted`。

重连先同步已有任务，不重复派发。返工回原 Host 的同一会话；Host 断线、版本不兼容或发送结果不确定时保留阻塞原因，不静默切换到隐藏 CLI 或另一个会话。取消请求和执行停止分别记录。

日常监督用 `brief`，核对原生工具执行用 `deepseek_get_task({taskId, detail: "evidence"})`。证据视图保留请求/轮次、工具参数、工具结果及完成原因，过滤系统提示和模型流；每个长字段最多2000字符，显式标注截断。`full` 保留原始诊断记录；证据视图与文件内容检查共同用于验收。

返工验收要求默认追加。若旧要求已明确作废，传 `acceptanceMode: "replace"` 及完整、非空的新 `acceptanceCommands`，原目标、授权修改范围与历史轮次仍保留。等待输入时，普通进度日志不会清除阻塞；原生新执行步骤或轮次结束才改变对应状态。

插件注册信息带本机连接凭据，只有本用户可读；不把它们纳入交付、版本库或日志回报。无需读取或复制 Harness 的模型密钥。

## 验证范围

2026-10-11 在本机 macOS 的 **DeepSeek Harness App 0.2.0-rc.2 / desktop profile** 完成真实闭环；会话沿用 Harness 已配置的 `glm-5.2` 模型。验证内容如下：

| 检查 | 实际结果 |
| --- | --- |
| 创建专用会话、派工 | 原生专用会话创建成功；Harness 自己调用 Write、Read 创建并读回文件 |
| MCP 断开后恢复 | 派工、等待、读取和验收分别使用独立 MCP 子进程；恢复到原 request 与 turn |
| App 正常退出、重开 | 退出后注册消失；重开后 PID 改变，逻辑 Host ID 和原会话保留 |
| 同一会话返工 | 第二轮原生 Read → Edit → Read，将 `phase: initial` 改为 `phase: revised`；匹配本轮 `turn/end completed` |
| 重复提交 | 原 taskId 再次提交返回 `created:false`，未增加派发或轮次 |
| 独立验收 | Codex 实际读取文件，精确核对两行、末尾换行与53字节，随后记录 `accepted` |
| 真实取消 | 第三轮收到取消后出现匹配请求及轮次的原生 `turn/end aborted`，记录 `cancelled`；已验收文件保持不变 |

具体会话编号、文件路径和原始日志只保留本机，不纳入分享包。Codex 只创建测试目录和派工参数，验收文件由 Harness 实际写入及返工。

构建与 Skill 校验通过；项目121项测试及插件26项测试全部通过。自动化测试覆盖身份、幂等、断线恢复、取消、权限阻塞、分页和任务锁等边界，使用模拟服务或本地 socket，不替代上面的 App 实测。

目前只兼容 **0.2.0-rc.2**；App 升级后要重新核对原生接口。网页 Host 使用相同适配接口，但本轮没有启动或实测独立网页 profile。复杂长任务、系统重启和用户登出未测。App 关闭时需正常重开，桥接不会另起隐藏 Host；权限和输入在 Harness 原生界面处理。单条原生日志超过8MiB时会明确阻塞并保留任务锁，不重发任务。

### 2026-10-11 Skill 复测与修复（MCP 0.1.1）

复测发现并修复等待输入被普通日志清除、返工验收要求无法替换旧条件的问题；增加 `evidence` 视图，并补齐“当前 Codex 对话未加载 MCP 工具时使用已注册服务的 SDK 客户端”的恢复指引。已更新并重新安装全局 Skill。

本轮未调用 Computer Use。派工、状态读取、返工、验收和取消全部通过真实 MCP 与 Harness 原生会话控制器完成；Codex 只准备输入数据、修改桥接实现并独立验收。此前首轮安装验证用过 Computer Use 正常退出/重开 App 与打开验收会话，没有通过 UI 代发业务任务。

- 使用新建专用会话和独立任务编号；具体编号只保留本机。
- 中文含空格目录中，Harness 读取3笔订单并写入汇总：金额57、件数7、记录数3。原生工具记录包含 Read、Write、Read、Bash 核对。
- 同会话返工明确替换旧验收要求，实际通过 Read、Edit、Bash JSON解析核对，将版本从1改为2并新增 `currency: CNY`。Codex 独立解析成果并比对输入未变，记录 `accepted`。
- 另派只读等待输入测试，原生 `ask_user_question` 被识别为 `blocked / waiting_input / runOpen:true`；随后通过 MCP 取消，匹配请求与轮次的 `turn/end aborted` 确认 `cancelled / runOpen:false`。没有替用户回答测试问题或修改权限。
- 同一首轮记录的 MCP JSON 返回量：原始 `full` 为334536字节，`evidence` 为9873字节；两者使用相同80条事件上限。这是返回体积测量，不代表整个任务的 token 节省比例。

当前构建、Skill 校验、项目127项测试和插件26项测试全部通过。回归用例覆盖上述两处已复现问题、新验收列表非空约束及真实 MCP 证据视图；未扩大为网页或复杂长任务验证。测试成果和原始执行历史仅保留本机。

## 独立 DSH 对照检查

使用候选网关的 `dist/check-cli.js`。`DEEPSEEK_DB_FILE` 必须指向与原 MCP 一致的绝对路径。请求文件放在项目之外，仅交给本地命令。先核对本次模型、命令和执行范围。

```json
{
  "taskId": "task-example",
  "stage": "before",
  "checkId": "check-1",
  "operationId": "baseline-example",
  "workspace": "<本次实际工作区>",
  "spec": {
    "executable": "<node 的绝对路径>",
    "args": ["--test", "--test-reporter=tap", "checks/acceptance.test.mjs"],
    "cwd": "<本次实际工作区>",
    "timeoutSeconds": 30,
    "inputs": ["src/paid-summary.mjs", "checks/acceptance.test.mjs"]
  }
}
```

派工前运行 `node dist/check-cli.js dsh --run-copy request.json`。将示例换成本次已确认的值，`spec` 要与派工时的五字段命令一致。按 `acceptanceCommands` 的顺序使用 `check-1`、`check-2` 等。未允许执行时用 `--skip` 记录原因。副本以外仍受本机进程权限影响，只运行可信命令。

本轮到达 `needs_review` 且已停止后，`stage` 改成 `after`，新增本轮 `attemptId`，为本次检查指定新 `operationId`，其他字段不变，再运行相同命令。退出码 0 为通过，1 为检查失败，2 为未执行、操作错误或证据不足。同一操作可重复查询，不能用新编号重复未知操作。通过 `deepseek_get_task` 的 `evidence` 或 `full` 查看 `checkComparisons`。独立 DSH 不执行项目采纳。

已登记任一阶段的任务要求当前轮全部命令独立通过。验收时重新核对输入、环境、程序和输出证据。未登记阶段的旧流程保留由协调者独立检查后登记验收的方式。

## 只读返工草稿

在可用工具清单中确认 `deepseek_list_tasks` 支持 `detail: "draft"`，`deepseek_continue_task` 支持 `expectedDraftId`。使用原任务执行以下步骤。

1. 在原生停止并完成独立检查后以 `{"taskId":"<原任务编号>","detail":"draft"}` 调用 `deepseek_list_tasks`。结果来自本机记录。重复读取不会同步、切换模型、派工或运行命令。`reworkDraft` 为空时核对轮次和已有证据，不能推断通过。
2. 对照 `items` 和 `recheck` 检查失败原因、复现步骤和全部复验项。`scope` 保留原约束的文本，实际范围由协调者核对。检查名只作标签。`paused` 时先解决缺证、环境变化、会话占用或重复无进展等问题。`review` 仍需人工审阅。
3. 已获准返工时，`deepseek_continue_task` 传原 `taskId`、原 `expectedSelection`、人工核对后的 `feedback` 和本次 `expectedDraftId`，其值取自 `reworkDraft.draftId`。检查定义保持不变。草稿编号只校验本轮证据，不是许可。原会话、模型、检查、输入或运行环境变化时暂停。`DRAFT_STALE` 或 `CHECK_STAGE_STALE` 时核对原任务与证据，不去掉编号重试。
4. 新轮停止后用新 `attemptId` 独立复验全部命令，核对文件和写入范围。仅凭草稿消失不能登记验收。未使用草稿的历史任务仍可沿原有手工流程处理。
