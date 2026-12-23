# U4 派工预检

[开发计划](DEVELOPMENT_PLAN_V1.md#v092-派工预检与故障恢复) · v0.9.2 开发项 · 基线 `5a9ac3e`

U4 在新任务提交前列出影响执行的条件。预检只读取当前状态，不创建工作树或会话，不准备模型，不发送任务，也不执行验收命令。它不授予模型、写入或费用权限。已经发出且结果不明的请求，仍按原任务和操作编号查询。

## 从桌面检查一份草稿

1. 打开「新建任务」，选择项目、执行器、来源、模型和推理档位。检查价格，未知费用可能计费。DSH 直接派工还需选择该项目的空闲会话。
2. 直接修改时选择「派工预检」。隔离模式先选「预测隔离影响」，查看当前 Git 提交、未提交文件和可能缺失的依赖。可以在检查项未填完时先做预测。确认创建后，按新目录和专属会话重新检查，预测不能用来确认派工。
3. 报告中每项列出来源、状态、影响和下一步。修正后可再次预检。「核对任务约定」也会自动复查。修改表单、切换来源或载入模板后，先前的报告不再用于确认。
4. 确认页显示绑定到该版本的实际报告。桌面提交和后台进程接手时都重新核对。必需项未知或被阻塞时，保留草稿并按提示修正。草稿已过期时创建新预览。结果不明时查原回执，不能新建任务重试。

| 现象 | 如何处理 |
| --- | --- |
| 磁盘版本或构建摘要与进程不符 | 先核对安装目录与运行进程。处理好原任务后重新加载对应服务，再复查。直接运行 TypeScript 时不声称已核实已构建的 JS |
| 客户端缺少工具或参数 | 查看逐项提示，刷新对应 MCP 的 `tools/list`。若仍是旧接口，核对网关版本并重载客户端。没有清单时客户端能力显示未知 |
| 会话忙、目录不符或任务仍占用执行名额 | 查看原任务、原生停止证据与关闭回执，核对项目和宿主。预检不会释放名额 |
| 隔离目录缺少输入 | 核实该文件是否已提交，核对工作目录、依赖和输入路径。预检不会安装依赖、复制本地修改或改成直接派工 |
| `PREFLIGHT_BLOCKED` 或 `PREFLIGHT_STALE` | 返回修改，核实原选择、项目、命令和输入，再核对新草稿。已消费的确认不能重复使用 |

目录快照包含目录身份和条目、可读取的 Git 基线与暂存状态、范围路径及已声明的检查输入。命令检查核对五字段格式、程序、工作目录和输入文件，人工检查保留原文。依赖提示覆盖显式路径和常见的 `node_modules`、`.venv`、`venv`、`vendor` 目录。任意脚本运行时按需加载的依赖和测试结果仍需执行阶段验证。

## 从 MCP 预检

使用与首次派工相同的工作目录和选择。用户确认本次模型后再传入对应选择。下面是请求字段示例，目录、编号和模型都要替换为本次实际值。

### 统一网关

调用 `workbuddy_preflight`。WorkBuddy 按项目路由的请求示例为

```json
{
  "taskId": "example-u4",
  "workspace": "C:/example/project",
  "model": "<confirmed-model-id>",
  "scope": { "allowedChanges": ["src/**"], "permittedMetadata": [] }
}
```

有命令检查时附 `acceptanceCommands`。使用统一 DSH 时传已登记并获授权的 vnext-2 `contract`、对应 `sessionId` 和 `workspace`，不要同时传顶层模型、范围或验收命令。已创建的隔离任务使用原任务编号和隔离目录。预检只读协作计划，不消费授权。

### 独立 DeepSeek Harness

调用 `deepseek_preflight`。用 `deepseek_list_models` 获取本次宿主上的选项。只有没有推理档位可选时才传 `null`。

```json
{
  "hostId": "<host-id>",
  "sessionId": "<idle-session-id>",
  "workspace": "C:/example/project",
  "expectedSelection": {
    "providerId": "<confirmed-provider-id>",
    "modelId": "<confirmed-model-id>",
    "reasoningEffort": "<confirmed-effort>"
  }
}
```

两个入口均支持可选 `clientTools`，传当前客户端实际读取的 `tools/list` 结果中的 `tools` 数组，或仅含 `name` 和 `parameters` 字段名数组的精简清单。不要用服务端声明的能力代替客户端观察。

- `ok` 表示调用是否成功。检查 `ready`、`observedAt` 和 `checks`，逐项查看 `source`、`status`、`required`、`message`、`next`。可选项目未知时不会承诺其可用。
- `ready` 为真才会返回可用的 `preflightFingerprint`。将它和原目标参数传给对应的 `workbuddy_send_task` 或 `deepseek_send_task`，同时保留派工本来需要的目标、操作身份、版本及其他约定。首次提交前重新观察，不匹配即拒绝。此字段在 MCP 接口上可选，以兼容原调用者。未传指纹的旧请求仍执行原有准入检查。
- 预检不代表已通过独立验收，也不能证明实际账单、运行时依赖或最终模型执行结果。

## 逐项验收记录

2026-12-24 · Windows 本地源码构建 · Node.js 24 · .NET 10

| 编号 | 操作和观测 | 结论与证据 |
| --- | --- | --- |
| U4.1 | 启动构建后的 MCP 进程，先提供缺少 `deepseek_list_models` 和 `expectedSelection` 的旧清单，再传入客户端本轮获得的完整清单。首次逐项提示刷新，第二次通过并返回指纹。预检期间模拟宿主选模、任务提示、任务记录均为 0。项目文件、Git 索引内容与修改时间未变，命令和过滤器的写入标记均不存在 | 通过。[版本与工具](../gateway/test/preflight-capabilities.test.ts)、[独立 MCP](../gateway/test/deepseek-model-stdio.test.ts)、[项目检查](../gateway/test/project-preflight.test.ts) |
| U4.2 | 分别模拟会话忙、工作目录不符、模型或档位变化、输入缺失、链接越界和源提交变化。多项故障能同时显示。恢复会话和模型、修正路径、补回输入后重查。旧工作树仍报基线变化，按新提交创建的测试工作树通过。未安装依赖、换模型或降级为直接写入 | 通过。[统一网关](../gateway/test/dispatch-preflight.test.ts)、[独立 DSH](../gateway/test/deepseek-preflight.test.ts)、[临时 Git 仓库](../gateway/test/project-preflight.test.ts) |
| U4.3 | 读取同一份持久化模板，分别创建直接与隔离草稿。核对两份 `cwd`、`inputs`、路径参数及不同任务编号。替换原项目目录、模型、模型目录或检查输入后，旧确认都未进入执行队列。无效报告、旧响应和编辑后的旧预览均不可确认 | 通过。[模板映射](../gateway/test/desktop-preflight-template.test.ts)、[确认与回执](../gateway/test/desktop-dispatch-e2e.test.ts)、[界面交互](../gateway/workbench/test/dispatch-project.test.mjs) |

**回归中修正的两处行为**

- 当已有任务占用名额时，新草稿在打开确认窗口前被阻塞。另测两个窗口提前取得各自确认的情况，只有一次派工到达模拟执行器。
- 文件缺失后原样补回，目录时间戳可能变化。现在按目录身份、条目和输入内容核对。原样恢复后可以重新确认，修改输入内容则拒绝旧指纹。

**验证范围**

| 验证 | 结果 |
| --- | --- |
| TypeScript 构建和 Windows 桌面 Release 构建 | 均通过，桌面构建 0 警告、0 错误 |
| 23 个后端相关测试文件 | 131 通过、0 失败，5 个 POSIX 专用用例在 Windows 跳过 |
| 补充缺失参数与修复后复查断言，再跑下列 7 个核心测试文件 | 18 通过、0 失败、0 跳过。与上行重叠，不重复相加 |
| 工作台自动化与 .NET 桌面策略 | 工作台 200 通过，桌面 310 通过。`dotnet run` 在摘要后显示 `can't open file for write !`，未指明文件。直接运行同一测试程序集复验仍为 310 通过，未复现提示。两次退出码均为 0 |
| 技能副本与同步逻辑 | 仓库内 10 项测试通过。`npm run skill:check` 对已安装副本返回 1，本机两份技能说明与源码不同，未覆盖安装 |
| 既有验收矩阵结构 | 53 个场景、31 项原任务映射通过 |

上述自动化测试使用真实临时文件、Git 工作树、SQLite、MCP 标准输入输出和桌面私有通道。执行器为模拟宿主，界面采用 DOM 和桌面策略测试。后续实测单独记录如下。

### 独立 DSH 真实任务

**2026-12-24 · 通过**　Windows，Node.js 24，DeepSeek Harness 桌面宿主 `0.2.1-rc.2`。从仓库构建启动独立 MCP，使用单独的任务库和新建专用会话。候选仍沿用基础包版本 `0.9.1`，本次运行的 JS 构建摘要为 `477c04ff122846de45d58128c243a0208844fa8aeeb352382eafd4cf65d4f340`。来源、模型及推理档位经单次确认，价格未知。

以[真实验收样本生成器](../gateway/scripts/live-acceptance-fixture.mjs)的已支付订单汇总为输入，复制到独立 Git 项目，加入第二个模块、既有本地改动及未跟踪文件。仅允许修复 `src/paid-summary.mjs`。检查文件、源码与 Git 索引在首次预检前取摘要。

| 阶段 | 实际观测 |
| --- | --- |
| 改前基线 | `node --test --test-reporter=tap checks/acceptance.test.mjs` 退出 1，5/7 通过。混合订单误报 3 笔、1100 分，预期 2 笔、200 分。没有已支付订单时也误计 42 分 |
| U4.1 客户端 | 提供当前旧客户端可见的工具与字段清单，报告分别缺少 `deepseek_list_models`、`expectedSelection` 和 `preflightFingerprint`，给出刷新建议。改用候选 MCP 客户端实际读取的 `tools/list` 后，这三项通过 |
| U4.2 输入 | 仅将输入替换成不存在的 `missing.mjs`，返回 `CHECK_INPUT_MISSING`，没有可用指纹。恢复为源码和验收文件后得到 `ready=true` 和指纹。本地改动、价格未知、选模待绑定三条提示仍可见 |
| 首次派工 | 每次预检后任务库均为空，项目文件和索引摘要未变。正式提交前复查指纹一致。使用相同参数和指纹发送一次，原生请求头中的来源、模型、推理档位与选择一致。回读工具事件包含两次读取、一次编辑、一次执行检查。原请求、轮次和 `turn/end completed` 匹配，`runOpen=false` |
| 独立验收 | 读取差异确认仅将统计条件改成严格匹配 `paid`。原命令退出 0，7/7 通过。再枚举三笔订单的三种状态组合，金额依次为 0、301、999 分，27/27 正确。核对原有改动、未跟踪文件、测试、Git HEAD 和索引未变，收到 `accepted` 回执 |

**复核范围**　本轮补跑 7 个核心文件，18/18 通过。TaskView 类型检查、既有验收矩阵和 556 个文件的快照校验均通过。实测覆盖独立 DSH 的首次派工路径，U4.3 的模板与失效确认仍为自动化证据。本机 WorkBuddy 模型目录查询超时，未对该入口派工。未操作原生工作台窗口、替换安装或发布版本。

**推送后核对**　[功能提交 cc4a221](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/cc4a221c4b25e4ad23efc44ec610fe8ea15333c5) 对应的 [Forward gate](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51384280265) 和 [Release pairing](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51384280261) 均通过。

### 自动化复验方法

在已安装依赖的 `gateway/` 目录执行。先构建网关，确保标准输入输出测试运行的是本轮代码。

```powershell
npm run build
dotnet build desktop/WorkBuddy.Workbench.csproj --configuration Release --no-restore
node --import tsx --test --test-concurrency=3 --test-reporter=spec test/preflight-capabilities.test.ts test/project-preflight.test.ts test/deepseek-preflight.test.ts test/deepseek-model-stdio.test.ts test/dispatch-preflight.test.ts test/desktop-preflight-template.test.ts test/mcp-entry.test.ts
npm run test:workbench
npm run desktop:test
node --import tsx --test test/skill-copies.test.ts test/skill-sync.test.ts
npm run acceptance:check
```

较大的回归组还覆盖命令格式、目录版本、项目模板、原生确认、桌面进程重启与独立 DSH 返工。

```powershell
node --import tsx --test --test-concurrency=3 --test-reporter=spec test/dispatch-preflight.test.ts test/preflight-capabilities.test.ts test/project-preflight.test.ts test/desktop-preflight-template.test.ts test/mcp-entry.test.ts test/command-spec.test.ts test/desktop-isolation.test.ts test/desktop-catalog-identity.test.ts test/desktop-catalog-diagnostics.test.ts test/desktop-dispatch.test.ts test/desktop-dispatch-command-check.test.ts test/desktop-dispatch-terms.test.ts test/desktop-command-template.test.ts test/desktop-template.test.ts test/desktop-confirmation.test.ts test/desktop-host-wiring.test.ts test/desktop-dispatch-e2e.test.ts test/desktop-worktree-host.test.ts test/deepseek-preflight.test.ts test/deepseek-model-stdio.test.ts test/deepseek-client.test.ts test/deepseek-server.test.ts test/deepseek-coordinator.test.ts
```
