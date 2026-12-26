# WorkBuddy Executor 社区版版本说明

## v1.0.0 候选

此候选集成派工预检和恢复、分轮检查与返工、项目记忆、阶段计划和串行队列、交叉审查和候选比较、场景证据、模型推荐、版本化工作流和模板改进建议。重新生成的阶段交接草稿分别标明运行、审查、采纳和交接编号，既有草稿沿用原格式。

本地验收包包括独立网关、带网关的 Windows 桌面预览、WorkBuddy 技能及独立 DSH 技能。升级前核对归档校验文件、运行版本与任务库状态。生产环境使用已验收的版本。

## v0.9.1

本版修复独立 DeepSeek Harness（DSH）MCP 的模型绑定。首次派工和原会话返工都会把用户确认的来源、模型和推理档位交给原生桥接核对。升级时请更新网关，重新加载 MCP 客户端，并用 `deepseek_health` 确认运行版本。仅更新技能包无法更新发送接口。

[版本说明与下载](https://github.com/shenmiqinvzi/workbuddy-executor-community/releases/tag/v0.9.1) · [社区版 Windows 安装](INSTALL_WINDOWS.md)

## 上游 Agent Hub v0.7.0 发布记录（历史版本）

不同项目可通过工作台、HTTP、JavaScript SDK、CLI 或统一 MCP 调用真实桌面 WorkBuddy，自动准备项目目录对应的原生会话，不必由 Codex 逐步指挥，也无需 Computer Use 或手动为每个项目新开聊天。

- 持久任务队列、幂等提交、全局并发与同目录串行，重启后恢复原任务，不确定派工不自动重放。
- 文本、JSON 和文件结果；分轮次结果、原会话返工、协作取消，以及独立内容验收记录。
- 本机回环服务和用户级常驻服务，保留既有 WorkBuddy 默认绑定与旧 MCP 任务。
- WorkBuddy 执行官 Skill 新任务优先走 Agent Hub；已有直连任务继续用原编号恢复。
- 独立 DeepSeek Harness 桥接及 Skill 保留，尚未加入聚合接口；qodex 尚未接入。

本机构建与157项自动化测试通过。真实 WorkBuddy 已验证 CSV 月度汇总、原会话返工、任务领取后的平台重启，以及自动目录中的独立文本任务；业务结果经实际内容检查。

积分余额、逐任务消耗及免费积分扣减归属尚未知；模型沿用 WorkBuddy 原生设置。当前是 macOS 本机单用户服务，未实现多账号或公网访问。完整使用条件与验证边界见 README、docs/AGENT_HUB.md 和 docs/USER_ACCEPTANCE.md。

下载选择：

- `codex-workbuddy-gateway-v0.7.0.zip`：完整项目，首次安装或升级平台使用。
- `workbuddy-executor-v0.7.0.zip`：仅含 WorkBuddy 操作 Skill，需要已有兼容平台或 MCP。
- `deepseek-executor-v0.7.0.zip`：保留的独立 Harness 操作 Skill，需要已有 MCP 与原生插件。
- 对应 `.sha256` 和完整项目 manifest 用于核对包内容。所有包排除 `.env`、私有令牌、任务库、会话记录及本机成果。
