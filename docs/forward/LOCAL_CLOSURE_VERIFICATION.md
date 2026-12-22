# 本地收口验证

分支 `feat/executor-plan-20261111`，基线 `9b38083` 加本地收口改动。验证环境为 Windows、Node 24.19.0、npm 11.17.0 和 .NET SDK 10.0.401。在仓库的 `gateway/` 执行下列命令。

| 命令 | 退出码 | 通过 / 失败 / 跳过 | 结果 |
| --- | ---: | --- | --- |
| `node scripts/generate-snapshot-manifest.mjs` | 0 | — | 清单包含 520 个文件 |
| `node verify-snapshot.mjs` | 0 | 520 / 0 / 0 | `hashesMatch: true`，`manifestCompleteness: "checked"` |
| `npm run build` | 0 | — | TypeScript 编译完成 |
| `npm run typecheck:task-view` | 0 | — | 任务视图类型检查完成 |
| `npm run test:workbench` | 0 | 178 / 0 / 0 | 工作台前端测试 |
| `node scripts/workbench-smoke.mjs` | 0 | 25 / 0 / 0 | 合成只读 HTTP 样本及 28 个编译后的 MCP 工具注册 |
| `npm run desktop:test` | 0 | 158 / 0 / 1 | 程序汇总 159 pass，其中一条记录标明缺少 symlink 权限并跳过 |
| `npm test`（首轮） | 1 | 1727 / 23 / 12 | 1762 例，0 取消。测试导入遗漏和技能契约内容迁移导致失败 |
| 相关 4 文件定向复验 | 0 | 29 / 0 / 0 | 覆盖修正后的可靠性夹具、决策约束和命令示例 |
| `npm test`（修正后） | 0 | 1750 / 0 / 12 | 1762 例，0 取消，约 523 秒 |
| 技能文案终校后的 3 文件定向复验 | 0 | 13 / 0 / 0 | 覆盖工具约束、仓库字节一致性及 CommandSpec 示例 |
| `npm run deepseek:plugin:test` | 0 | 30 / 0 / 1 | 合成事件及本地桥接传输。一项 Unix 目录用例在 Windows 跳过 |
| `npm run skill:sync` | 0 | — | 生成仓库技能副本 |
| `npm run skill:check` | 1 | — | 源码和 bundled 一致。已安装 WorkBuddy 技能有 4 个文件漂移 |
| `node scripts/sync-skill.mjs --check` | 1 | — | 同上。空的临时安装目录也会因安装副本缺失返回 1 |
| `node scripts/check-acceptance-matrix.mjs` | 0 | 53 / 0 / 0 | 结构校验另确认 31 个原任务均有映射 |

完整运行保留了本机已有的 `gateway/data/persistent-service.json`。校验前后比较该文件的 SHA-256，测试使用独立路径。P22 的四个用例改用生成的旧 schema 样本，独立于维护者的历史 SQLite 证据。

抽查 12 个应随网关交付的 CLI、工作台和测试文件，均在打包清单中。归档两份已由后续材料接替的日期报告，验证其本地链接和迁移后的引用可打开。技能检查范围包括仓库副本和本机安装副本，仓库字节比对通过。部署、真实模型运行、真实原生派工、远端 CI 和第二台机器均待单独验收。
