# WorkBuddy Executor 与 DeepSeek Executor 开发交接

**2026-12-26，Windows 本机。** 当前工作树沿用原目录，独立集成测试分支 `feat/v1-integration-test`。用户已确认计划范围内的独立 DSH 桌面端、`wb-proxy`、`deepseek-v4.1-flash`、`max`，费率未知，可能计费。另已分别确认以下三份补丁各一轮原生 WorkBuddy 只读审查，来源 `workbuddy-native`，精确模型 `deepseek-v4.1-flash`，推理沿用原生默认，仅限 `x0.00`。后续计划内的模型选择已委托协调端，沿用上述来源和组合，不重复询问。每次仍核对当前策略、价格和任务范围。三份只读审查均已用完各自的一轮。不改安装，不代替用户采纳、放弃或清理。

## 当前集成进度

### 执行官先置判断

项目入口、两份候选技能和 WorkBuddy 快捷提示现在先说明由本体、WorkBuddy 或 DSH 执行的理由。委派继续使用原预检、选型、费用核对和确认流程。续接沿原任务和轮次核对。已从候选技能包回读规则并由独立 DSH 完成一次真实验收，核对五个案例、唯一原生轮次及本地报告。本机证据在同级 `local-executor-routing-acceptance`。本次使用 DSH 实测委派，WorkBuddy 路由的判定通过案例核对，当前实例原生端口未监听。

### 2026-12-27 接管复核

- 本轮接手时，本地和远端集成分支均为 `27cb62c8ce22`。31 个 U4–U15 开发分支的实时远端顶端与本地跟踪一致，均已进入集成历史。40 条编号验收标准中完成 39 条，待验项为 U10.3。[完整回归](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/52049758572)及[制品配对](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/52049758438)均核对为该提交成功。
- 重新核对四份 1.0.0 ZIP 的校验值、网关和桌面 1,291 个共用文件、639 个编译产物及两份技能的 8 个文件。网关运行摘要为 `04b12b32d4cc`。独立 DSH 已在同一构建上完成只读归档验收，详见[候选归档验收](V1_INTEGRATION.md#独立-dsh-候选归档验收)。
- 用当前网关归档 `3f4625f32687` 和公开 v0.9.1 发布包完成隔离升级及回退。回退后全部 914 个受管文件精确匹配旧包，真实 DSH 验收库原件和副本均通过摘要核对。见[迁移与回退记录](V1_MIGRATION.md#使用公开发布包的隔离升级和回退)。
- 12 月 27 日 10:07 启动的 WorkBuddy 5.13.4 仅监听 18488，两个调试目标查询均返回 HTTP 404。17 条历史 `active` 记录最近活动早于此次启动，四个网关任务均已验收。用户确认内容已保存且空闲后，经托盘正常退出，由签名有效的官方启动器携带本次进程的端口变量正常启动。12:21 启动的新实例仅在本机监听 18491，两轮实时观察均为 17 条历史会话和 4 个登记工作器空闲。目录 42 项，现有政策只准入 `workbuddy-native / deepseek-v4.1-flash / 原生默认 / x0.00`。未变更安装或持久连接配置。
- **U10.3 已通过，40 条编号标准全部完成。** 独立样本 `dd835c4d65f7` 获得真实复审、另存 `a998ae878eb5` 和清理回执。DSH 按同一基线重建补丁 `001dccf49b07`，WorkBuddy 再次独立只读复审，新裁决 `7a759c402cf6` 可回读。旧裁决只供回溯，新补丁保留一项页面接入待核实，未写回。原漏判样本 `e740b797d60d` 的另存回执仍为 `29bdf684b1ea`，原隔离树依用户选择保留。见[真实处置和重建](U10_CROSS_REVIEW.md#独立样本真实处置与同仓重建)。
- **原六阶段真实验收完成 6/6。** 用户亲自在原工作台确认后端 `8660c539a384` 和前端 `88e03a51a1f7`，两份回执和隔离树清理均核实。联调及终验从原队列串行完成，原项目基线 `8366115b1270`。重新核对六个任务、八轮停止、两份早期失败审查、两份采纳回执、前端及联调六张通过截图和四份归档。终验交接记有部署实证边界。见[原六阶段真实验收](V1_INTEGRATION.md#原六阶段真实验收完成)。

- **两份 1.0.0 技能隔离升级通过。** 以公开 v0.9.1 包为起点，候选 WorkBuddy 6 个文件和 DSH 2 个文件与独立 ZIP 一致。旧版及本地注释可从备份完整读回，重复安装和配置保留均已核对。实际安装保持原状。见[技能升级记录](V1_INTEGRATION.md#两份技能的隔离升级与备份)。

- **1.0.0 候选重开 U10 待审材料通过。** 独立漏判样本的补丁、快照、草稿和登记身份与原记录一致。未确认预检在查询模型目录前停止，新任务及新操作均为 0。原生端口仍未监听，复审待执行。代码候选 `a996ea5` 的远端回归与归档配对均已通过，桌面实窗验收记录 `26b179a` 已推送。见[U10 续接](U10_CROSS_REVIEW.md#100-候选重开待审材料)和[候选门禁](V1_INTEGRATION.md#100-候选的交付门禁复核)。

- **现行 1.0.0 工作台实窗已核对两份真实差异。** 原第三阶段补丁 `2d59a86f65ea` 显示一处可用的「核对并采纳」。原 U10 漏判补丁 `e740b797d60d` 显示一项已证实阻断，无采纳按钮。两次只打开和关闭详情，原库、运行证据和工作树摘要一致。原交付仍为 2/6。见[桌面证据](V1_INTEGRATION.md#现行候选的两个桌面差异状态)。

- **现行候选的交付门禁复核。** `06b1902` 的 Linux Unix 套接字、启动器及独立 DSH 工作流两组加回退回归共 58 项通过。Windows 的归档 HTTP/MCP 检查 25 项通过。31 个本地跟踪开发分支的顶端均在集成历史内，远端全量查询仍受连接重置影响。原六阶段 2/6，U10.3 仍待完成。见[逐项复核](V1_INTEGRATION.md#100-候选的交付门禁复核)。

- **1.0.0 旧库副本上的手动派工已实测。** 独立 DSH 原桌面宿主恢复后，使用候选 `04b12b32d4cc` 的统一 MCP 入口完成一次真实手动任务。边界测试 7/8 到 8/8，原已验收记录、项目现有编辑及 Git 索引均核对一致。关闭后重新用含新旧任务的库做公开 v0.9.1 回退预览，库摘要一致。见[手动流程复验](V1_INTEGRATION.md#100-历史库上的手动流程复验)。

- **回退预览已核对停止前置条件。** 1.0.0 归档 `04b12b32d4cc` 用公开 v0.9.1 和真实任务库副本复验。待验收、无原生停止凭据和常驻服务登记三种情况均拒绝回退，已关闭样本仍给出清单。WorkBuddy 当前实例的 17 条 `active` 记录均未记录本次启动后的活动，四个网关工作器均报空闲。原生端口 `18491` 未监听，实时状态仍未核实。见[隔离回退记录](V1_MIGRATION.md#使用公开发布包的隔离升级和回退)。

- **公开 v0.9.1 到 1.0.0 的隔离升级和回退通过。** 真实发布包与候选网关 `56194a84f7f` 在临时根切换。回退预览读取安装回执，拦截有本地改动的托管技能和 MCP 配置。干净副本回退后匹配旧包 914 个文件，已关闭真实任务的库副本及 `.env` 摘要一致。见[发布包演练](V1_MIGRATION.md#使用公开发布包的隔离升级和回退)。

- **可访问页面已独立实测。** v1.0.0 候选 `cb0d39d` 在从第三阶段已审补丁校验复制的独立项目中派出一次真实 DSH。待取数和提醒数区分后，Chromium 三态从 2/3 到 3/3，六张截图按本轮回读，后端回归 8/8。同像素去掉状态角色的副本三态均被拦截。原计划的改进预览已核对，原交付仍为 2/6。见[页面实测与续接](V1_INTEGRATION.md#可访问页面证据与原计划续接)。

- **v1.0.0 候选已打包。** 网关、桌面、两份技能 ZIP 均通过配对和校验，实窗内网关及桌面均报 1.0.0。对同一候选复验历史库和回退保护。阶段交接为新草稿标明运行、审查、采纳和交接编号，本轮真实 DSH 正确引用两份采纳凭据和联调审查。独立样本仍缺可访问状态的渲染证据。原六阶段 2/6，原工作树及任务库保持原状。见[候选与实测](V1_INTEGRATION.md#v100-候选版本及具名交接)。

- **2026-12-26，回退保护候选复验。** `faeb03c` 的网关和桌面归档共用 1,291 项一致，实际工作台启动和原六阶段详情通过，仍为 2/6。相同网关的 12 份任务库与 6 份阶段库副本通过升级、重启、重复升级和旧版只读回退。见[归档与实窗](V1_INTEGRATION.md#回退保护候选的归档与实窗)及[迁移](V1_MIGRATION.md)。

- **最终验收引用已补齐。** 修订预览显式关联两份采纳回执及联调审查，仍保留原六阶段的前三份草稿，未保存到原库。独立项目以三项已验收真实任务为输入再跑一次 DSH 终验。八项行为通过，报告误引两份采纳凭据且缺少可访问状态的渲染证据，独立审查记录为失败，完成数保持 3/4。见[终验引用与实测](V1_INTEGRATION.md#最终验收的引用与真实只读复核)。

- [回退预览保护本地文件](V1_MIGRATION.md#发布包回退预览保留本地文件)已用真实候选包和已关闭的真实任务库副本复现并修复。候选 `4227246187fe` 拒绝覆盖与两个发布包都不同的本地文件，标准文件仍可替换，已是目标版本的文件原样保留。同一构建在 WSL 的 Linux x86_64 定向回归 101 项通过，0 失败、0 跳过。实际 macOS 桌面待验。

- [原六阶段续接准备](V1_INTEGRATION.md#第四与第五阶段的页面验收准备)已核对第三阶段实际回执状态，当前仍待本人采纳。修复后的归档网关 `f90d4abfd095` 在普通桌面读到同一补丁和 2/6 队列，后三阶段仍等待依赖。第四、五阶段的页面检查及计划修订完成离线预览，原库和计划未写入。已实测第三阶段补丁修复错误提示，前端阶段仍须区分待取 3 单与需提醒 1 单。证据与续接检查在同级 `local-v1-resume-20261226`。

- **前后阶段修改同一文件的联调阻断已修复。** 候选 `f90d4abfd095` 在独立临时项目完成后端、前端、联调三次真实 DSH 任务。两份采纳回执、最终文件摘要及原任务引用都能重开核对。旧候选对同一组真实回执返回 `STAGE_INPUT_STALE`。原六阶段验收仍为 2/6，第三阶段等待用户采纳。见[交叠路径复验](V1_INTEGRATION.md#前后阶段修改同一文件)。
- [历史库复验](V1_MIGRATION.md)以先前归档 `240647d8c5b3` 为候选，12 份任务库与 6 份阶段库逐行核对通过。Windows CI 的两项缺快照用例已补测通过。

- **2026-12-26。** 普通桌面的归档 EXE 启动、状态查询及第三阶段审查详情已复验通过。独立 DSH 通过已安装的原生应用恢复原宿主，完成新的 U10.3 历史行为复现。新补丁 `dd835c4d65f7` 的复审材料已准备。当前 WorkBuddy 5.13.4 实例于当天 19:35 启动，18491 未监听。其 18488 本机端口不提供调试目标，现有会话没有原生实时回读，未退出该实例或派审。此前恢复和 17 条空闲记录属于 12 月 25 日的实例。见[新增样本](U10_CROSS_REVIEW.md#新建独立样本的真实历史行为复现)。

- **[U10.1 已通过](U10_CROSS_REVIEW.md#原始补丁的双端审查)。** 候选网关 `240647d8c5b3` 已对原始 DSH 漏判实现完成 WorkBuddy 独立审查。补丁 `e740b797d60d`，报告证据 `d2ca70da237e`，裁决 `0a2225c28abd`，确认阻断 1 项、驳回 1 项、待核实 1 项。旧树受保护。两份原始请求与验收回读保存在同级 `local-wb-connection-20261225`。不要重派、重录或补写历史登记。
- **原生状态核对。** 用户确认已保存且空闲后正常退出旧版，官方启动器完成待激活更新。已核实 5.13.4 发布者、端口属主与本机监听。17 条数据库 `active` 记录在两轮实时观察中均为 `idle`。已装网关与集成候选均读到 42 个目录条目，安装策略只允许上述型号和零倍率。详见本机同级 `local-wb-connection-20261225/原生连接复核.md`。持续使用既有运行实例，不能根据数据库标签批量改状态或强行退出。
- **U10.3 已真实另存，用户要求保留原树。** 按预览 `cfaba7f334a1` 另存原始漏判补丁 `e740b797d60d` 和实现文件，回执 `29bdf684b1ea` 已重开核验。仍为 `open`，没有放弃、清理、采纳或同仓重建授权。另存记录与修复草稿都不能替代这些决定。六阶段的 `2d59a86f65ea` 属于另一份原库，见[三份补丁与交接记录](V1_INTEGRATION.md#三份补丁与交接记录)。
- [集成提交 298d04e](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/298d04e667ccf5b06227d41ba80fc0f0bab38e95) 已推送并核实远端。[归档配对](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51693613759)和[完整回归](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51693613815)均通过。后端 2,216 项通过、14 项跳过、0 失败。仓内技能镜像、710 条快照、53 个场景映射和类型检查通过。当前安装的两份技能说明与仓库不同，`skill:check` 报差异。未更新安装。
- **[历史同仓修复样本已独立审查](U10_CROSS_REVIEW.md#历史同仓修复样本的复审登记)。** 真实 DSH 修复补丁 `43073703af17`，原生 WorkBuddy 报告 `21643609fa72`，裁决 `b9b8c820c0ad` 无发现。证明 `ba7f212fa7e9`，没有采纳。原处置为自动化测试，不能替代前述真实样本。续接见同级 `local-wb-connection-20261225/link-*.json` 和 `local-acceptance-u8-location-20261224/u10l-a-fixture.json`。
- [本轮归档和实窗](V1_INTEGRATION.md#真实审查后的桌面复核)以 `1718f2b` 为构建来源。两份验收库副本分别显示阻断和已完成裁决，原库和项目未变。归档共用文件 1,291/1,291，工作台 296/296，桌面策略 796/796，HTTP 25/25。证据在同级 `local-v1-review-package-20261225` 和 `local-v1-review-window-20261225`。
- 集成候选 `104bf799921c` 的[两项远端检查](V1_INTEGRATION.md#构建回归和归档)均已通过。[工作台实窗和键盘操作](V1_INTEGRATION.md#工作台实窗和键盘操作)已在托管入口和离线浏览器补测。私有桌面早期启动限制单独保留。普通桌面上已用归档 EXE 验证启动、两个状态入口及第三阶段审查详情，原库和项目未变。现场结果见同级 `local-v1-e2e-20261224/集成验收续接.md` 和 `local-v1-window-20261224`。

- [第三阶段独立审查](V1_INTEGRATION.md#第三阶段独立审查)已关闭。原生 DSH 两项只读任务及一次两轮隔离实现均已关闭。实际交付 2/6，返工后的清单 `fc174d787ac1` 已由 WorkBuddy 另行审查，裁决 `04a642557905` 无发现。状态 `ready`，须用户在桌面核对并决定是否采纳。没有采纳和基线核对前不启动后继阶段。
- [预检修复](U10_CROSS_REVIEW.md#旧输入预检修正实测)的候选网关为 `1819dfb16a27`。缺登记、校验失败或已派出的材料不再获得新报价。另一份构造实现由独立 DSH 实际审查，裁决 `a513e17020da` 确认一条阻断，不代替同一补丁上的双端演练。另在独立样例[验证手动流程与 U12 绑定截图](V1_INTEGRATION.md#手动派工和-u12-同轮截图)，2/3 → 3/3，验收后六张图均可回读。本轮共五个真实 DSH 任务、六个轮次。
- 本地新证据放在仓库同级 `local-v1-e2e-20261224`、`local-v1-roster-20261224`、`local-v1-migration-20261224`、`local-v1-u10-fix-20261224` 和 `local-v1-u10-package-20261224`。仅在本机按任务和回执核对，勿提交整库或重跑已有脚本。

- 已核对交接提交 `730cf329fd55` 和功能提交 `96a438700b64`。交接时未提交的文件只有 `docs/STABILITY_PRIORITIES.md`，继续留在原处。两次 DSH 审查均已关闭，原生请求和停止各一次。48 小时目录版本失效，24 小时核验摘要仍为 `e8faca82549f`，均无处置回执。四组早期 DSH 实现的原项目、隔离树文件与留存摘要一致。旧材料不自动补登记。
- 远端 31 个 U4–U15 开发分支与同名本地提交逐一相符。按 SHA 重查下表 30 个历史顶端的推送，两项 CI 全部成功。另查交接提交的 [Release pairing](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51605561775) 已通过，[Forward gate](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51605561963) 已通过。后端 2,211 项通过，跳过 14 项，工作台 296 项、桌面 796 项通过。跳过的 6 项 POSIX 和 6 项 macOS 用例依赖相应平台，另两项缺历史快照，已在本机副本补跑。
- 集成提交 `43dde9f2f5c4` 的两个父提交为 `730cf329fd55` 和 `d034f9a800f2`。全部 31 个顶端都在历史内。对交接提交的净差异仅为补回 [U14 短路径复测](U14_WORKFLOWS.md#windows-短路径复测) 4 行，未重复应用已在 U15 的路径修正。未改主线或包版本。
- [历史库副本升级、重启、重复升级和只读回退](V1_MIGRATION.md)已核对。工作台 296 项、桌面策略 796 项通过，快照 709 个文件一致，矩阵结构 53 项通过。仓库技能同步，已安装两份技能与源码有差异，`skill:check` 未通过。不要自动安装。
- **接管前完成 39 条编号标准。** 下方快照保存了当时的阻塞。已经补齐的编号标准以本节开头的接管复核为准，v1.0.0 的整体验收则以原六阶段队列为准。

## 上轮交接快照

- 唯一续接工作树是 `E:\javaproject\workbuddy-forward-20261107\R-executor-plan-20261111`，当前开发分支 `feat/u10-review-readiness`。最后一笔功能提交为 [`96a438700b64`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/96a438700b642c6c851bb58516603ddb6562149c)，父提交 `706db763d3a1`。本交接文档单独提交，紧接功能提交。用 `git log -2 --oneline` 核对两笔，避免从主线或旧工作树重新开始。
- 原始需求位于 `E:\javaproject\workbuddy-forward-20261107\R-executor-plan-20261111\docs\DEVELOPMENT_PLAN_V1.md`。先看[路线与每轮完成条件](DEVELOPMENT_PLAN_V1.md#每轮改进的完成条件)、[实测与交付记录](DEVELOPMENT_PLAN_V1.md#实测与交付记录)、[仓库规则](../AGENTS.md)和[派工说明](../references/dispatch.md)。较早的“下一步”保留了当时进度，当前状态以下表和最新记录为准。
- 计划共 40 条编号标准，38 条已勾选。剩余 **U10.1、U10.3**。U10.2 只验收防护条件。双端串行、真实用户处置以及 v1.0 整体验收尚未完成。各版本号均为规划目标。当前包仍为 `0.9.1`，未合并、未发布、未改用户安装。
- 最后一组暂停前启动的交叉审查回归已退出，57 项通过，失败、跳过均为 0。两次最新 DSH 审查均有停止和独立验收记录，回读时两个会话的 `busy` 和 `running` 均为 `false`，DSH 列表中运行或忙碌会话为 0。WorkBuddy 持久服务回报 `persistent_service_idle`，未报告本轮在执行的任务。该状态不能证明原生模型目录可用。没有等待客户端继续发送的本轮请求。
- 本次收尾没有新增功能、派工或测试。仅汇总既有结果、核对当前状态、提交和普通推送。开发分支推送按仓库配置自动产生远端 CI。

## 原始长期目标

按 [DEVELOPMENT_PLAN_V1.md](DEVELOPMENT_PLAN_V1.md) 的优先级、版本和依赖持续改进两个执行器技能，从补齐 v0.9.2 U4 真实任务开始，推进 U5 至 U15。每轮功能改进或修复，都要在对应候选代码上完成至少一项能覆盖改动的真实任务。落实执行器、来源、模型、推理强度、费用与范围的用户确认，独立检查产物，逐项验收并在项目文档中保存脱敏证据。模拟测试不能替代实测。失败后修复并重新实测，缺少授权或环境时记录具体缺口。

达到可独立审查的稳定节点后，核对回归、差异、快照和敏感信息，分批提交并普通推送到 `origin` 的开发分支，核实远端提交，记录 CI、进度和下一步。遵循用户最新指示和仓库规则，不自动合并、发版、改安装或覆盖用户工作。暂停指令优先于上述持续开发安排。

## 功能进度和真实任务证据

“通过”列只统计计划中已勾选的编号项。每行链接是可公开的脱敏记录。构建摘要标识实际执行的代码，Git 提交号见后面的分支表，二者用途不同。

| 版本及功能 | 通过 | 已实现和真实验收情况 | 仍需留意 |
| --- | --- | --- | --- |
| v0.9.2 · P0 [U4 派工预检](U4_DISPATCH_PREFLIGHT.md) | 3/3 | 工具能力、会话绑定、目录、输入、费用与模型漂移检查，直接和隔离草稿。独立 DSH 先挡住旧清单和缺输入，修正后订单统计 5/7 → 7/7，额外 27 组通过 | 原生 WorkBuddy 和真实桌面窗口仍待覆盖 |
| v0.9.2 · P0 [U5 故障恢复](U5_RECOVERY.md) | 4/4 | 故障分类、原操作对账、停止证据和清理重试。DSH 丢回复后重连，双进程核对只有一个请求、一个终态。修正 SQLite 并发后重新实测 | 统一网关模拟与独立 DSH 实测分列。未用原生 WorkBuddy 队列重复这套断线实验 |
| v0.10.0 · P0 [U6 对照验收与返工](U6_CHECK_COMPARISON.md) | 5/5 | 逐用例对照、人工草稿、可撤销的单任务自动返工、采纳复测。真实 DSH 分步修复 5/8 → 6/8 → 8/8。模拟时区变化能识别环境不可比，原采纳记录保留 | 真实原生窗口点击及 WorkBuddy 执行路径需分别验证 |
| v0.11.0 · P1 [U7 项目记忆](U7_PROJECT_MEMORY.md) | 3/3 | 只复用经核对的项目知识，支持禁用、撤销、过期和目录改名。两轮真实任务均 5/8 → 8/8，各加 27 组。改配置后旧草稿失效 | 记忆不授予写权限。保留跨项目隔离 |
| v0.12.0 · P0 [U8 阶段计划](U8_STAGE_PLANS.md) | 4/4 | 六阶段拆解、版本、并发修订、交接、基线和目录可见性。调查 3/3，后端隔离树、采纳后原目录及新树各 11/11，再测 24 种组合 | Windows 目录别名已修正。新隔离树需重新核对已提交基线 |
| v0.12.0 · P0 [U9 串行队列](U9_STAGE_QUEUE.md) | 3/3 | 双进程只派一次，第四阶段 16/16。运行中暂停并重启后仅同步原任务。失败分支关闭后独立分支继续，再修订汇合，计划 3/3 | 部分原生失败终态用模拟宿主覆盖。取消不计完成 |
| v0.13.0 · P1 [U10 交叉审查](U10_CROSS_REVIEW.md) | 1/3 | 质量模式、只读材料、跨端草稿、派审、恢复、逐项裁决、修复追溯、调研对照及桌面采纳条件已实现。真实 DSH 分段跑过实现、修复和审查 | 同一补丁的两个真实执行器及用户真实处置仍缺。详见下节 |
| v0.13.0 · P2 [U11 两候选比较](U11_ISOLATED_CANDIDATES.md) | 3/3 | 同基线、串行、独立证据、互斥决定。真实 A 6/8，关闭后 B 8/8。另两份均 8/8，桌面协议与 MCP 竞选只有一条采纳回执 | 全部放弃、断电及部分冲突用临时夹具验证 |
| v0.14.0 · P1 [U12 场景证据](U12_SCENARIO_EVIDENCE.md) | 3/3 | 真实页面错误提示 2/3 → 3/3，接口 500 → 200，区分截图超时和结构变化。受控本地预览 3/4 → 4/4，替换证据被拒，原服务保留 | 首版只支持静态单页。采集异常不能计为业务通过 |
| v1.0.0 · P1 [U13 历史推荐](U13_REVIEWED_HISTORY.md) | 3/3 | 只读推荐不派工。真实任务 3/4 → 4/4，验收后首轮通过 1/1、返工 0/1。十条构造样本为 7/10 和 3/10 | 真实样本量不足以评价排序效果，费用未知 |
| v1.0.0 · P1 [U14 版本化工作流](U14_WORKFLOWS.md) | 3/3 | 两项目复用、实例化零派工、任务身份独立、版本固定和回退。v1 首阶段真实执行 3/4 → 4/4，v2 修改、v3 回退后原记录仍绑 v1。Windows 8.3 短路径已复验 | 原生确认由测试驱动，未代替用户实际点击 |
| v1.0.0 · P2 [U15 模板建议](U15_TEMPLATE_FEEDBACK.md) | 3/3 | 构造 3/10 同因命中，v2 真实修复子模块。v1/v2/v3 重跑 4/5、5/5、4/5，回退前后 31 张表不变。短路径修正后独立重验 | 复发观察仅 0/1，尚无长期收益数据 |

## U10 现场、阻塞与下一步（历史快照）

以下六项保留原生恢复前的现场记录。接续开发时请先读[当前集成进度](#当前集成进度)，不要据此重派。

1. **优先补 U10.1。** 用漏判临界时间的实现，在同一补丁上先后运行真实 WorkBuddy 与真实 DSH。当前已有 DSH 实现和用构造实现做输入的真实 DSH 审查。另有一次真实 DSH 修复产生待 WorkBuddy 复审的新补丁。两侧使用同一执行器的不同会话不构成双端验证。需核实文件和复现步骤，独立区分缺陷与误报，并比对业务仓库、实现树前后摘要。
2. **当前阻塞。** WorkBuddy 上次读取原生模型目录时仍提示等待已有任务结束后再启用持久端口。即使服务空闲，也要在恢复后重新只读查询目录和实际会话。现有用户选择只覆盖独立 DSH 的指定组合。原生 WorkBuddy 端缺少对应确认时保留待审材料。不要替换模型、改端口、重启用户应用或操作其他会话。
3. **随后补 U10.3。** [同仓关联修复](U10_CROSS_REVIEW.md#同仓关联修复真实验收)真实重建从 388/389 到 389/389。旧任务、另存和旧树处置来自夹具。旧意见只能追溯，新输入不继承旧裁决。[两份只读调研](U10_CROSS_REVIEW.md#只读调研对照真实验收)已验收，720 种排列，写回 0 次。仍需有真实用户选择的另存、处置与新补丁独立复审。未收到决定前保持原树和材料不动。
4. **U10.2 已核对的边界。** [采纳条件真实验收](U10_CROSS_REVIEW.md#采纳条件真实验收)使用网关 `4e7fb480a492`、工作台 `f669f4339f38`。48 小时和 24 小时样例各独立执行 778 例，全部通过。两份报告均为真实 DSH 只读审查，实现方是夹具。第一次报告的补丁行号误引已在裁决中校正。验收脚本添加再移除标记使目录版本变化，第一份现为 `stale`，切勿手工恢复摘要。第二份重开两次均为 `ready`，核验摘要 `e8faca82549f`，未采纳。越界工具事件仅注入独立库副本。旧阻断裁决可追溯，未登记的旧审查无法自动放行。
5. **保护用户决定。** 打开质量树详情时核实全部已派审查，当前读取保护上限为八份。`missing`、`pending`、`stale`、`unresolved`、`blocked` 均不允许采纳。`ready` 仍需用户在原生桌面核对完整补丁并单独确认。MCP 拒绝直接采纳，`adoptionAuthorized` 仍为 `false`。自动化临时库的确认、写回和清理不构成真实用户授权。
6. **最后做版本验收。** 补原生 WorkBuddy 与实际桌面窗口覆盖、旧库副本升级与重复升级及回退。按[版本交付条件](DEVELOPMENT_PLAN_V1.md#版本交付条件)用双模块、含既有改动和未跟踪文件的临时项目跑 v1.0 超时提醒流程，依次验证 U14 草稿、U13 推荐、逐项确认、U5 断线恢复、U6 返工、U10 跨端、U12 页面、用户采纳与回执。启用 U11、U15 时补互斥采纳和模板回退。

## 代码、工作树与远端 CI

`origin` 对应 [shenmiqinvzi/workbuddy-executor-community](https://github.com/shenmiqinvzi/workbuddy-executor-community)。收尾前只读核对 `origin/main` 为 `3f25ee25a3df`。本轮没有合并到主线、创建发布或改写远端历史。

### 交接分支

| 分支 | 稳定功能提交 | 直接父提交 | 推送和 CI |
| --- | --- | --- | --- |
| `feat/u10-review-readiness` | `96a438700b642c6c851bb58516603ddb6562149c` | `706db763d3a1` | 功能提交与紧接的本交接文档一次普通推送。CI 由文档所在的分支顶端提交触发。编写时尚无结论，[查看该分支的运行记录](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions?query=branch%3Afeat%2Fu10-review-readiness) |

当前功能提交包含 25 个文件。`cross-review-roster.ts` 保存反向关联，`cross-review-readiness.ts` 汇总并复核每份证据。`task-worktrees.ts`、`desktop-worktrees.ts` 与桌面只读适配器负责预览、单独确认和写回前复查。其余变动包括派审和裁决接入、工作台、测试、文档、仓库技能副本和快照。交接提交只增加 `docs/DEVELOPMENT_HANDOFF.md`。可用 `git log -1 --format=%H -- docs/DEVELOPMENT_HANDOFF.md` 从仓库根目录取文档提交号。按该 SHA 核对 CI，不能沿用父提交结果。

**未提交内容**　本次核对没有遗留未提交的功能代码。`docs/STABILITY_PRIORITIES.md` 是原有的未跟踪稳定性需求与优先级文档，未修改、未暂存、未推送。换机器或重新克隆不会带上它。原位置保留了验收材料、未处置的工作树及本机记录。不得批量清理或执行 `git add .`。

**其他工作树**　同级 `u14-ci-native-20261224` 和 `u15-ci-native-20261224` 分别停留在 U14、U15 的远端分支顶端，核对时没有改动。另有较早的 `workbuddy-backend-integration-20261023` 工作树，未处理。`feat/u10-review-dispatch` 只是本地旧分支，停在 `e85eeb6`，未独立推送，内容已在当前历史内。不要将它当作交接分支。

### 依赖和已推送分支

功能上，U4、U5 支撑 U6，U7 复用 U6 证据，U8、U9 依赖 U5 和 U6。U10、U11 依赖 U6、U9 与隔离工作树。U12 依赖 U6。U13 至 U15 复用 U6、U8、U9 的统计、模板和队列。U10 后半段是在 U15 之后继续开发，恢复时以最新交接分支为准。

下表为收尾时对 `origin` 核对过的 30 个历史分支顶端。每一行均按提交号查询推送事件，两列链接对应独立 CI 记录。父提交栏使用 Git 直接父提交的短号，可能是分支内部的中间提交。

| 节点 | 远端分支名 | 顶端提交 | 直接父提交 | Forward gate | Release pairing |
| --- | --- | --- | --- | --- | --- |
| U4 预检 | `feat/u4-dispatch-preflight` | [`cc4a221c4b25`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/cc4a221c4b25e4ad23efc44ec610fe8ea15333c5) | `3f25ee2` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51384280265) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51384280261) |
| U5 断线恢复及并发修正 | `feat/u5-recovery-assistant` | [`478bc0192e11`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/478bc0192e11cf66ab7b4caa8b200599caad99ac) | `c2340df` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51395341181) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51395341606) |
| U6 检查对照 | `feat/u6-check-comparison` | [`6566a87c8d0f`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/6566a87c8d0f097c5356adee0f76d1bb230e7d3b) | `478bc01` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51452129165) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51452129072) |
| U6 人工返工草稿 | `feat/u6-rework-draft` | [`f7e604d17ee1`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/f7e604d17ee1c0df4ffae6e3026dbd4f275d7b00) | `5bd7302` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51461285124) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51461285179) |
| U6 单任务许可 | `feat/u6-rework-permission` | [`a86756ebe124`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/a86756ebe124b2c46d45197f88e1f230212b1a1d) | `f7e604d` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51467456098) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51467455678) |
| U6 采纳复测 | `feat/u6-adoption-verification` | [`eb3c62c30ce0`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/eb3c62c30ce03c81f986d42ca88e75a4ba719283) | `a86756e` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51468592727) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51468591696) |
| U7 项目记忆 | `feat/u7-project-memory` | [`00ef0e4bc43a`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/00ef0e4bc43a7a1bd2d6ec46299c0abeda43d1f4) | `eb3c62c` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51476845643) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51476845419) |
| U8 拆解及路径修正 | `feat/u8-stage-plans` | [`ee8a4105d34c`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/ee8a4105d34c0496badb0ce46c1c49b515299155) | `b4e39a4` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51508914705) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51508914758) |
| U8 交接 | `feat/u8-stage-handoffs` | [`38c05b0f96cd`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/38c05b0f96cdc0dbb216ddb2902c172afe667083) | `ee8a410` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51512675241) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51512675331) |
| U9 串行派工 | `feat/u9-serial-stage-queue` | [`6e3b802a128e`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/6e3b802a128e60b7592dc057b4e0bc3264fbdb58) | `38c05b0` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51515530519) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51515530521) |
| U9 暂停恢复 | `feat/u9-pause-recovery` | [`1f71ce7e6b96`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/1f71ce7e6b9602fae1547ef81bfcecba5a04ed4a) | `6e3b802` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51517989397) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51517989340) |
| U9 分支恢复 | `feat/u9-branch-recovery` | [`6fcdd8a364f4`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/6fcdd8a364f48ae49a080e7d6641ca8198c2c805) | `1f71ce7` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51521341699) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51521341646) |
| U10 采纳保护 | `feat/u10-cross-review` | [`ed230ed3ac60`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/ed230ed3ac60d58cd7d0082d5a795a143c8cd131) | `6fcdd8a` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51523185664) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51523185674) |
| U10 审查材料 | `feat/u10-review-input` | [`777ae0b1b837`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/777ae0b1b837f0a833d2b825c8c5d6a878488565) | `84e5add` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51531390026) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51531390008) |
| U10 审查草稿 | `feat/u10-review-draft` | [`3970cef67ffe`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/3970cef67ffedd7e2ad7aeaa286e509412648ae2) | `777ae0b` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51534480556) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51534480530) |
| U11 两候选 | `feat/u11-isolated-candidates` | [`f6f43302198f`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/f6f43302198fbb1139a35b46d379b46d23129297) | `3970cef` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51543206210) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51543206262) |
| U11 证据对照 | `feat/u11-candidate-evidence` | [`db9306c4131c`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/db9306c4131ca0e80fb0be6a219c617399db8e16) | `f6f4330` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51546621062) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51546620573) |
| U11 唯一决定 | `feat/u11-exclusive-decision` | [`58fb2f752aec`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/58fb2f752aecf0b7deac767b2711ed8b7fb67469) | `db9306c` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51550089709) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51550089878) |
| U12 场景证据 | `feat/u12-scenario-evidence` | [`68f9ac268477`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/68f9ac268477053b9a26640e00173fefcb6869d3) | `58fb2f7` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51553969548) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51553969590) |
| U12 接口与结构变化 | `feat/u12-observations` | [`ca37fd0c92f3`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/ca37fd0c92f34e74cfef8e1de39c4dd3b2c4cc21) | `68f9ac2` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51557880516) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51557880560) |
| U12 本地预览 | `feat/u12-local-preview` | [`8713cd51fabd`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/8713cd51fabd779c306cbae6e98a84560596c262) | `ca37fd0` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51559299922) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51559300164) |
| U13 推荐排序 | `feat/u13-reviewed-history` | [`8e9daa9df909`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/8e9daa9df909e561ef6104b35056a70988cbbf22) | `8713cd5` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51571229314) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51571229631) |
| U14 工作流及独立修正 | `feat/u14-versioned-workflows` | [`d034f9a800f2`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/d034f9a800f276fb63685e0b9314b748c5c06270) | `34d5500` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51579750336) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51579750537) |
| U15 模板反馈及共用修正 | `feat/u15-template-feedback` | [`b3ca00d22387`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/b3ca00d22387c010b2be09280bfb9c6c496b14ea) | `e85eeb6` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51580200700) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51580200712) |
| U10 派审与回执 | `feat/u10-review-receipts` | [`fcd195b95eb9`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/fcd195b95eb98e30a10c34c5dfc94afcf2939312) | `b3ca00d` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51582953553) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51582953512) |
| U10 逐项裁决 | `feat/u10-finding-decisions` | [`7f00546cf664`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/7f00546cf6648bfbdf857a71baeadc18cf2ae394) | `fcd195b` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51586690542) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51586690530) |
| U10 修复草稿 | `feat/u10-review-repair-drafts` | [`4468e2758ec1`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/4468e2758ec1990a361abe143289ee9c60f29c39) | `7f00546` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51589189883) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51589189897) |
| U10 调研对照 | `feat/u10-research-comparison` | [`01dc36516817`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/01dc36516817284aedd842462df39f95a99b6bb8) | `4468e27` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51593613970) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51593614065) |
| U10 受控另存 | `feat/u10-controlled-repair-input` | [`d72c05b1824b`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/d72c05b1824bc121ed40954ec8c65f893c813ee3) | `01dc365` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51595656342) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51595656318) |
| U10 同仓重建追溯 | `feat/u10-linked-repair-review` | [`706db763d3a1`](https://github.com/shenmiqinvzi/workbuddy-executor-community/commit/706db763d3a183f06609ed1fe6d944d44ea6f20c) | `d72c05b` | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51598803610) | [通过](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51598803693) |

**分叉说明**　U14 初始提交 `34d5500` 后分两路。独立 U14 分支追加 `d034f9a`。U15 从 `34d5500` 经 `e85eeb6` 到 `b3ca00d`，后者带有相同的 Windows 临时目录路径测试修正，两支 `gateway/test/workflow-versions.test.ts` 内容一致。当前分支沿 U15 后继续，未将 `d034f9a` 合并为祖先，不要重复挑选该修正。

## 验证记录与本机证据

- **当前候选已完成的自动化**　暂停前启动的交叉审查主体 57/57、状态复核 1/1、索引与桌面工作树 13/13、工作台 296/296、包检查 15/15。编译、TaskView 和定向严格类型检查通过，矩阵核对 53 场景，源码快照 709 个文件一致，三个本地 ZIP 的校验值一致。矩阵命令只查结构。没有在本次收尾启动另一轮全量测试。
- **远端基线**　父提交 `706db76` 的 [Forward gate](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51598803610) 后端 2205 项通过、14 项跳过，工作台 293 项、桌面策略 796 项通过。[Release pairing](https://github.com/shenmiqinvzi/workbuddy-executor-community/actions/runs/51598803693) 通过。这些数字仅适用于父提交。
- **实测和页面**　[U10 逐项证据](U10_CROSS_REVIEW.md#采纳条件真实验收)包含两个报告和裁决的脱敏摘要。两个样例使用相同网关构建和不同 DSH 会话。最终工作台对两份真实详情及人为缺少摘要的响应分别验了 1440、390 像素，未触发写回。原生确认成功与失效重放仅在自动化临时仓库中执行。
- **本机目录**　相对仓库根目录的上一级，U4 至 U8 分散在 `local-acceptance-u4-20261224`、`local-acceptance-u5-20261224*`、`local-acceptance-u6*`、`local-acceptance-u7-20261224`、`local-acceptance-u8-20261224`。U8 后续及 U9 至 U15 的主要记录位于 `local-acceptance-u8-location-20261224`。目录命名沿用较早任务，不能按名字推断只有 U8。
- **最新文件**　以上最后一个目录中，`u10p-core.log`、`u10p-ready-final.log`、`u10p-desktop-full.log`、`u10p-ui-guard.log`、`u10p-package-tests.log` 是最终通过的结果。早期失败日志仍保留。`u10p-a-*` 对应 48 小时，`u10pui-a-*` 对应 24 小时，`u10pui-checked-*.png` 是最终页面。`u10l-a-*` 和 `u10link-a-*` 保留同仓修复关联，`u10research-comparison.html` 是双报告对照。旧文件中的通过摘要不能替代实时重读。
- **保密**　项目内仅保留脱敏说明。任务编号映射、会话、连接、本地数据库、原始报告、诊断日志、截图及配置均留本机，禁止整目录上传、贴入新对话或随源码提交。不要重跑旧验收脚本，它们可能创建任务、写入样例或消费一次性确认。

## 新对话的本机操作说明

用户已明确恢复，以下命令按当前集成分支的实际状态选用。

### 环境和命令

本机为 Windows，PowerShell 7.7.0、Git 2.54.0.windows.1、Node.js 24.19.0、npm 11.17.0、.NET SDK 10.0.401。网关要求 Node 24 或更新版本，使用内置 SQLite。桌面目标 `net10.0-windows`。浏览器记录曾使用 Edge 和无头 Chromium。DSH 桌面宿主最近一次实测版本 `0.2.1-rc.2`。仓库技能和本机已安装副本存在差异，未更新安装。

**恢复时先只读定位。** 从仓库根目录核实当前 SHA、上游、未提交内容和工作树。若用户已切换分支或远端前进，先核对差异，不能强推、自动重置或替换用户文件。

```powershell
Set-Location -LiteralPath 'E:\javaproject\workbuddy-forward-20261107\R-executor-plan-20261111'
git status --short --branch
git log -2 --format="%H %s"
git worktree list
git ls-remote --heads origin refs/heads/feat/u10-review-readiness
git rev-list --left-right --count 'HEAD...@{upstream}'
```

**仅在恢复开发后按改动选择命令。** 以下均在 `gateway` 下执行。已有依赖时无需重新安装。后端整套测试可用 `npm test`，共享配置和 SQLite 的场景优先采用下列与 CI 一致的串行方式，二者不必重复执行。

```powershell
Set-Location -LiteralPath 'E:\javaproject\workbuddy-forward-20261107\R-executor-plan-20261111\gateway'
npm run build
npm run typecheck:task-view
node --import tsx --test --test-concurrency=1 (Get-ChildItem test/cross-review-*.test.ts).FullName
npx tsx --test --test-concurrency=1 test/**/*.test.ts
npm run test:workbench
npm run desktop:test
npm run acceptance:check
npm run skill:check
node verify-snapshot.mjs
```

修改源技能说明后，`npm run skill:sync` 只同步仓库内副本。不要据此改本机安装。稳定节点先明确暂存新增源码和测试，再在 `gateway` 中用 `node scripts/generate-snapshot-manifest.mjs` 更新清单并核对。按需执行仓库打包流程，将产物置于源码树之外。提交前检查 `git diff --cached --check` 和暂存文件清单，普通推送后按 SHA 对照远端与两项 CI。

### 执行选择和真实任务方法

**用户已确认**　独立 DSH 桌面端，来源 `wb-proxy`，模型 `deepseek-v4.1-flash`，推理强度 `max`。费用未知，可能计费。用户明确提出不要重复询问相同选择。保留这一选择，不擅自换档、换来源或改用原生 WorkBuddy 队列。本授权适用于开发计划内的 DSH 真实验收。

恢复后结合[仓库规则](../AGENTS.md)核实授权适用的任务。展示实时可选项、价格、精确范围、工作区和验收方式，核对用户已经明确授权的内容。同一任务沿用有效确认，不重复询问。未覆盖的新任务、不同执行器或扩大范围不得自行授权。推荐、上一阶段或重启均不能代替本任务确认。真实采纳、另存、放弃、安装和发版各自需要明确决定。

1. **验证正在使用的代码。** 核对仓库、构建摘要、工具清单与宿主。候选入口分别是 `gateway/dist/deepseek-server.js` 和 `gateway/dist/server.js`。实测仅使用独立临时项目、专用任务库及运行目录，避免使用日常业务库或让旧安装代替候选。不得复制连接凭据到仓库。统一网关共享容量为 1。
2. **独立 DSH。** 依次使用 `deepseek_health`、`deepseek_list_sessions`、`deepseek_list_models`。工作区必须精确匹配且会话空闲，需要时用 `deepseek_create_session` 建专用会话。按实时接口用 `deepseek_preflight` 只读核对 `expectedSelection`、工作区、会话、范围及费用。确认后用 `deepseek_send_task` 绑定原预检摘要、唯一任务编号、目标、限制和验收命令。用 `deepseek_wait` 与 `deepseek_get_task` 读取同一任务，核实原生停止、模型和实际文件后，独立通过才调用 `deepseek_accept_task`。客户端超时不表示任务结束。
3. **统一网关。** 先看 `workbuddy_health`、`workbuddy_list_models` 和会话状态。按[派工说明](../references/dispatch.md)登记独立工作区、核对约定和授权，运行 `workbuddy_preflight` 后再用 `workbuddy_send_task`。用 `workbuddy_wait`、`workbuddy_get_task` 回读。同一操作结果不明时按 U5 查原任务、操作和轮次，禁止换号重发。按 U6 核对来源、范围和机器检查，独立记录检查、审查和验收。已验收不代表已采纳。
4. **U10 专用流程。** 只对新隔离任务明确选择 `crossReview: true`。先验收关闭实现，保留工作树。依次用 `workbuddy_preview_review_input`、`workbuddy_prepare_review_input`、`workbuddy_get_review_input` 核实正式需求与清单。再用 `workbuddy_draft_cross_review` 核对必需的另一执行器。取得独立确认后用 `workbuddy_preflight_cross_review`、`workbuddy_start_cross_review`，以 `workbuddy_get_cross_review` 回读。原任务恢复、验收和逐项复现后，先 `workbuddy_preview_review_decision`，按说明由本机协调者通过 `node dist/cross-review-decision-cli.js` 的标准输入记录裁决，最后 `workbuddy_get_review_decision` 和 `workbuddy_preview_worktree` 复读。不要对旧样例自动执行保存、放弃、写回或清理。
5. **记录和停止条件。** 只把脱敏结果追加到对应专题和计划。缺环境、授权或证据时记录缺口，不以另一模型、模拟结果或历史回执补齐。缺少原生停止证据时保留占用。WorkBuddy 缺少选择时保留材料，继续独立验收。
