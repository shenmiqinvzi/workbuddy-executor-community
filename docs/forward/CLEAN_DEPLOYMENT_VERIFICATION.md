# Windows 干净检出与部署验证

验收起点为远端功能分支 `9b38083`。原提交在干净检出时的快照检查退出 1，漏列 30 个已跟踪文件。候选改动应用到独立检出后，520 个文件通过哈希和完整性校验。

使用 Windows、Node 24.19.0、npm 11.17.0 和 .NET SDK 10.0.401。源码检出及 ZIP 安装均使用独立目录，路径覆盖空格、中文和 `#`。首次验证使用独立 npm 缓存和 NuGet 包目录。依赖、任务库、模拟原生配置和技能安装演练均落在临时路径。

| 检查 | 退出码 | 实际结果 |
| --- | ---: | --- |
| `node verify-snapshot.mjs` | 0 | 520 / 520，`manifestCompleteness: "checked"` |
| `npm ci`、`npm run build`、`npm run typecheck:task-view` | 均为 0 | 干净检出完成安装、编译和类型检查 |
| `npm run test:workbench` | 0 | 178 通过、0 失败、0 跳过 |
| `node scripts/workbench-smoke.mjs` | 0 | 25 步全部通过 |
| `npm test` | 0 | 1763 例，1751 通过、0 失败、12 跳过、0 取消 |
| `npm run desktop:build` | 0 | 锁定 NuGet 依赖，生成 Windows 桌面外壳 |
| `npm run desktop:test` | 0 | 158 通过、0 失败、1 跳过。程序把 symlink 权限跳过计入 159 条输出 |
| `npm run package`、`npm run desktop:package` | 均为 0 | 生成网关、桌面和两个独立技能 ZIP |
| `node scripts/verify-pairing.mjs` | 0 | 873 个共用文件逐字节一致 |
| 网关及桌面 ZIP 完整性检查 | 均为 0 | 网关 873 项、桌面 882 项哈希匹配 |
| 两个 ZIP 各自执行 `bootstrap --apply` | 均为 0 | 每个包运行一次 `npm ci --omit=dev`，使用自带的编译产物 |
| 源码、网关和桌面宿主启动探针 | 均为 0 | 各自初始化 25 张表、拒绝重复建库、注册 28 个 MCP 工具，读取空任务库及工作台静态资源 |
| `npm audit --omit=dev` | 0 | 生产依赖从 8 项降为 0 项已报告问题 |
| `candidate-installation.mjs drill --apply` | 0 | 预览、首次安装、幂等重装和卸载通过。卸载保留配置并清除临时技能副本 |
| `node scripts/check-acceptance-matrix.mjs` | 0 | 53 项结构校验，31 个原任务完成映射 |

首次后端全量运行共 1763 例，1747 通过、4 失败、12 跳过。定位到测试路径解码、Zod 错误文案断言、演练检出中的技能换行，以及并发压力下的一次 Windows ACL 工具超时。路径与错误码专项复验通过，重新检出已规范化的技能文件后仓库副本一致。

修复包含 Node 24 的统一门槛、Windows 路径的 URL 编解码、桌面编译源文件和 schema 诊断入口的打包遗漏，以及锁文件中的依赖更新。Zod 4 保持严格校验，HTTP 测试改以状态码和公开错误码核对拒绝结果。仓库技能副本的字节核对通过。本机已安装技能仍有版本漂移。

实际 Git 提交的干净检出又暴露了两处技能副本的 CRLF 差异，已统一为 LF 并重新同步，相关技能测试 13/13 通过。最终配对包与解包实测版本的网关和桌面运行文件逐字节一致。包内差异仅为安装指南、一个 HTTP 测试文件和两份技能文件的换行。

隔离安装演练需要一个预先创建的目录。生产 ZIP 的启动验证只安装生产依赖，桌面部分验证了外壳编译、策略测试和解包后的桌面宿主。WebView2 实窗、真实 WorkBuddy/DSH 派工及第二台 Windows 机器仍待验收。
