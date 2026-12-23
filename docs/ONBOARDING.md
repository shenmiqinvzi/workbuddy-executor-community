# 新接手者上手指引（一页版）

本文只提供**跑起来、改代码、做验证**所需的最小信息。架构与历史过程文档按需再看 [README.md](../README.md) 和 [ACCEPTANCE_MATRIX.md](forward/ACCEPTANCE_MATRIX.md)。

## 1. 环境要求

- **操作系统**：Windows（唯一支持目标）
- **Node.js**：`>= 24.0.0`（网关依赖内置 `node:sqlite`）
- **PowerShell**：5.1+
- **可选（桌面）**：从源码构建或运行策略测试需要 .NET SDK 10。运行桌面窗口需要 .NET Desktop Runtime 10 和 WebView2 Runtime。

## 2. 从源码启动

检出要部署的分支或标签后，在仓库根目录执行。

```powershell
cd gateway
node verify-snapshot.mjs
npm ci
npm run build
npm run workbench
```

在浏览器打开 [本地工作台](http://127.0.0.1:18493/workbench/)。首次启动可以查看空任务库。连接真实 WorkBuddy、注册 MCP、使用桌面窗口或安装 ZIP 时，按 [Windows 安装手册](../gateway/docs/INSTALL_WINDOWS.md) 操作。

常用验证：

```powershell
npm run typecheck:task-view
npm run test:workbench          # 工作台前端测试
node scripts/workbench-smoke.mjs # 只读 HTTP 与 28 个 MCP 工具注册冒烟
npm run desktop:test            # .NET 桌面确认策略测试（需 dotnet）
npm test                        # 全量后端测试套件
npx --no-install tsx --test test/skill-copies.test.ts # 仓库技能副本一致性
node scripts/check-acceptance-matrix.mjs   # 53 项验收矩阵结构校验
node verify-snapshot.mjs                   # 已跟踪文件快照哈希校验
```

如果已安装技能，使用 `npm run skill:check` 核对本机安装副本。全新检出用上面的仓库副本测试即可。

## 3. 核心目录地图

| 路径 | 职责 |
| --- | --- |
| `SKILL.md` / `references/` / `agents/` | 技能唯一源文件（修改后需同步到 `gateway/skills/`） |
| `gateway/src/server.ts` | MCP 服务入口，注册全部 `workbuddy_*` 工具 |
| `gateway/src/task-store.ts` / `task-application-service.ts` | 任务持久化、状态机、准入与独立审查 |
| `gateway/src/command-spec.ts` / `bounded-command.ts` | 五键 JSON 验收命令校验与 Windows Job Object 执行监督 |
| `gateway/src/workspace-protection.ts` | 工作区范围与符号链接/既有改动保护 |
| `gateway/src/workbench-http.ts` / `gateway/workbench/` | 本地只读 HTTP 工作台（默认 `127.0.0.1:18493`） |
| `gateway/src/token-store.ts` | 本地令牌存取（Windows 下通过 `icacls` 收紧为当前用户 ACL） |
| `gateway/test/support/isolated-env.ts` | 统一测试环境隔离 helper（避免受本机 `gateway/data/` 污染） |

## 4. 改代码前必须知道的 4 条约定

1. **快照校验（CI 第一步）**：`forward-gate.yml` 和 `windows-gateway.yml` 都会跑 `node gateway/verify-snapshot.mjs`。只要新增、删除或修改了 `gateway/` 下**已跟踪**的文件，提交前必须运行：
   ```powershell
   node gateway/scripts/generate-snapshot-manifest.mjs
   ```
2. **换行符与技能同步**：仓库根目录 `.gitattributes` 统一代码与文档为 LF、`*.ps1`/`*.cmd`/`*.bat` 为 CRLF。改了 `SKILL.md` 或 `references/*.md` 后运行 `npm run skill:sync`。
3. **测试隔离**：新写的测试若会调用 `loadConfig()` / `TaskStore`，请使用 `test/support/isolated-env.ts` 显式隔离 `WORKBUDDY_SERVICE_CONFIG` 等环境变量，避免读到本机遗留的 `gateway/data/persistent-service.json`。
4. **已知协议边界**：
   - DSH 返工时核对本轮原生请求头，或桥接为该请求保存的模型证据。缺少两者时，完成报告仍为 `blocked`。不要借用上一轮的模型选择或重派来绕过检查。
   - 自动派工默认关闭，仅 `per_task_confirmed` 模式生效；费用未知一律保持 `unknown`。

## 5. 安装与验收核对

首次安装或升级后，在目标网关目录执行 `node scripts/doctor.mjs --versions`。按 [Windows 安装指南](../gateway/docs/INSTALL_WINDOWS.md) 对比网关进程、桌面工作台和已安装技能。两个入口都可能返回 `accepted`，只有 `acceptanceSource` 为 `gateway_review` 的记录计入网关独立验收通过数。
