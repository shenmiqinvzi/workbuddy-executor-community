# 双执行器入口

配置 JSON 需要四个绝对路径，分别为已有任务库 `database`、运行记录目录 `runs`、WorkBuddy 原生配置目录 `configDir` 和持久服务注册文件 `serviceConfig`。已有注册若指向另一任务库，入口会拒绝启动。

执行 `node scripts/dual-executor.mjs inspect <配置绝对路径>` 查看解析后的设置。`mcp` 和 `desktop` 使用同一配置，固定为 desktop-queue 并启用 DSH 适配器。Harness 在线和模型可用性仍需各自核对。桌面模式支持 `--status` 和 `--task-id ID`，用于查看状态或定位已有任务。

- `master <配置绝对路径> list` 读取此任务库关联的主任务。`master <配置绝对路径> save <输入 JSON>` 保存显式关联的任务、摘录和最终总结。
- `service <配置绝对路径> status` 核对现有注册和心跳。`service <配置绝对路径> start` 是本机操作者明确选择的服务启动动作。隔离服务使用选定的注册文件，启动结果以该进程的心跳为准。
- `plan`、`call` 和 `recovery` 将参数交给对应入口，继续遵守原入口的授权、模型选择和原生停止要求。
