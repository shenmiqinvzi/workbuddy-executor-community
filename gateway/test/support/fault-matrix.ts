/**
 * P06 fault matrix.
 *
 * Every row is one way the pair can be misused or can fail, what the gateway is
 * expected to answer, and which existing test already proves that answer. The
 * matrix exists so that "we handled the fault" can be read as a citation rather
 * than as a claim: each row names the exact line that rejects, the exact string
 * that has to appear there, and the titles of the tests that assert the refusal
 * together with the side effect it must not produce.
 *
 * `test/fault-matrix.test.ts` verifies the citations mechanically, so a renamed
 * test or a deleted guard breaks this file instead of quietly emptying it.
 */

export type FaultStatus = "covered" | "partial" | "unavailable";

export interface FaultCitation {
  /** Path relative to the `gateway/` directory. */
  file: string;
  /** Exact title of the test that asserts this refusal. */
  title: string;
}

export interface FaultRow {
  id: string;
  scenario: string;
  /** Stable key the plan names; used to prove the twelve listed cases are all here. */
  key: string;
  /** Refusal code, or the reason string when the answer is not an error. */
  code: string;
  /** `src/file.ts:line` — the line that decides this case. */
  enforcedAt: string;
  /** Literal that must still appear in the file named by `enforcedAt`. */
  symbol: string;
  /** What the operator should see. */
  expectation: string;
  /** The counter that must stay at zero (or the fact that must not change). */
  zeroEffect: string;
  citations: FaultCitation[];
  status: FaultStatus;
  note?: string;
}

export const FAULT_MATRIX: readonly FaultRow[] = [
  {
    id: "F01",
    key: "native-wait-locatable",
    scenario: "原生等待可以被定位：会话仍在、没有停止证据时继续等，不提前改写状态",
    code: "working",
    enforcedAt: "src/desktop-queue.ts:444",
    symbol: "observeNative",
    expectation: "观察到原生仍忙时任务保持 working，不写 native_stop_confirmed，也不释放槽位",
    zeroEffect: "native_stop_confirmed 事件数保持 0；collaboration 槽位仍被占用",
    citations: [{ file: "test/desktop-queue.test.ts", title: "a worker report cannot confirm native stop, allow rework or acceptance, or release a later claim" }],
    status: "covered",
  },
  {
    id: "F02",
    key: "native-wait-unlocatable",
    scenario: "原生等待定位不到（监督器从未起过目标进程，没有任何结束证据）",
    code: "no_end_evidence",
    enforcedAt: "src/desktop-queue.ts:520",
    symbol: "no_end_evidence",
    expectation: "把「没有结束证据」与「已清理」分开：停止围栏拒绝收口，要求人来决定",
    zeroEffect: "任务不被写成 stopped/accepted；清理状态不被当成已确认",
    citations: [{ file: "test/desktop-queue.test.ts", title: "a supervisor that never started a process cannot block a native stop" }],
    status: "covered",
  },
  {
    id: "F03",
    key: "report-before-idle",
    scenario: "报告先到、原生仍忙：报告不能自己确认停止",
    code: "CAPACITY_OCCUPIED",
    enforcedAt: "src/desktop-queue.ts:308",
    symbol: "CAPACITY_OCCUPIED",
    expectation: "报告可以入库为报告，但停止、返工、接受三条路都拒绝，槽位不释放",
    zeroEffect: "新一次派工被拒；state 不是 needs_review",
    citations: [{ file: "test/desktop-queue.test.ts", title: "a worker report cannot confirm native stop, allow rework or acceptance, or release a later claim" }],
    status: "covered",
  },
  {
    id: "F04",
    key: "cancel-then-busy",
    scenario: "取消后原生仍忙：取消不得当停止证据",
    code: "CAPACITY_OCCUPIED",
    enforcedAt: "src/coordinator.ts:486",
    symbol: "CAPACITY_OCCUPIED",
    expectation: "取消记录 cancel_requested / task_closed，但不产生 native_stop_confirmed，也不释放别人仍需的槽",
    zeroEffect: "native_stop_confirmed 保持 0；同键第二次派工仍被拒",
    citations: [{ file: "test/dsh-adapter.test.ts", title: "a stopped original without an authenticated report closes on cancel and frees the shared slot" }],
    status: "covered",
  },
  {
    id: "F05",
    key: "late-report",
    scenario: "截止时间之后才到的报告",
    code: "blocked",
    enforcedAt: "src/dsh-coordinator.ts:156",
    symbol: "deadline",
    expectation: "迟到报告不能把任务推进到 needs_review，停在 blocked 并保留原因",
    zeroEffect: "不接受、不返工；deadline 之后仍为 blocked",
    citations: [{ file: "test/dsh-adapter.test.ts", title: "a report completed after the reserved deadline remains blocked" }],
    status: "covered",
  },
  {
    id: "F06",
    key: "same-key-competition",
    scenario: "两个进程用同一个操作键争用",
    code: "replay",
    enforcedAt: "src/coordinator.ts:486",
    symbol: "operationId",
    expectation: "同键只有一次效果：另一个进程拿回执或冲突，不会二次派工",
    zeroEffect: "desktop prompt / 原生准备计数 +1 且仅 +1",
    citations: [
      { file: "test/coordinator.test.ts", title: "idempotent parallel sends reserve one task and dispatch exactly one desktop prompt" },
      { file: "test/finish-acceptance-admission-anomalies.test.ts", title: "L08 one operation key replays its receipt; a different payload under that key is a conflict" },
    ],
    status: "covered",
  },
  {
    id: "F07",
    key: "different-key-competition",
    scenario: "两个进程用不同键争用同一槽位",
    code: "CAPACITY_OCCUPIED",
    enforcedAt: "src/desktop-queue.ts:308",
    symbol: "CAPACITY_OCCUPIED",
    expectation: "后到的被明确拒绝，并指出已占用；不排队、不悄悄顶替",
    zeroEffect: "第二个任务的 attempt 数为 0",
    citations: [{ file: "test/desktop-queue.test.ts", title: "a preparation that never began an attempt blocks the slot until its closure is recorded" }],
    status: "covered",
  },
  {
    id: "F08",
    key: "stale-attempt",
    scenario: "旧 attempt 发来的操作（上一轮的页面还在）",
    code: "STALE_ATTEMPT",
    enforcedAt: "src/coordinator.ts:736",
    symbol: "STALE_ATTEMPT",
    expectation: "拒绝并说明已有新一轮，操作不落地",
    zeroEffect: "不产生新事件、不改当前 attempt 的 state、不消耗计划",
    citations: [{ file: "test/t4a-operation-admission.test.ts", title: "stale revision, stale attempt and fabricated initial attempt reject transactionally without effects" }],
    status: "covered",
  },
  {
    id: "F09",
    key: "stale-review",
    scenario: "旧审查单（上一轮的命令批次）被再次提交",
    code: "REVIEW_REQUIRED",
    enforcedAt: "src/task-reviews.ts:115",
    symbol: "REVIEW_REQUIRED",
    expectation: "旧批次失效，必须基于当前证据重新审查",
    zeroEffect: "不接受；accepted 状态不变",
    citations: [{ file: "test/task-reviews.test.ts", title: "T6 new independent command evidence invalidates old batches; uncertain cleanup retains the original operation" }],
    status: "covered",
  },
  {
    id: "F10",
    key: "file-changed-after-check",
    scenario: "命令检查之后被检查的文件又变了",
    code: "REVIEW_EVIDENCE_INVALID",
    enforcedAt: "src/task-reviews.ts:250",
    symbol: "REVIEW_EVIDENCE_INVALID",
    expectation: "证据被判为过期，审查必须重跑，不许拿旧哈希过审",
    zeroEffect: "不写入 passed；accept 被拒",
    citations: [{ file: "test/task-reviews.test.ts", title: "T6 output evidence changed after independent command invalidates the stored review" }],
    status: "covered",
  },
  {
    id: "F11",
    key: "checker-error",
    scenario: "检查器自身出错（记录损坏、无法判断）",
    code: "checker_error",
    enforcedAt: "src/task-reviews.ts:213",
    symbol: "checker_error",
    expectation: "checker_error 与 failed 分开计数，两者都不能被接受",
    zeroEffect: "不写成 failed、不写成 passed；accepted 计数不变",
    citations: [
      { file: "test/finish-acceptance-review-layers.test.ts", title: "L08 corrupted command evidence is checker_error, never failed, never accepted" },
      { file: "test/statistics.test.ts", title: "metrics: checker_error, failed and unrecorded required checks stay separate counters" },
    ],
    status: "covered",
  },
  {
    id: "F12",
    key: "rounds-exhausted",
    scenario: "尝试轮次用尽后再派工",
    code: "ATTEMPT_LIMIT",
    enforcedAt: "src/coordinator.ts:125",
    symbol: "ATTEMPT_LIMIT",
    expectation: "拒绝并保留最后一轮，不新建 attempt",
    zeroEffect: "task_attempts 行数不变；不产生 queue 事件",
    citations: [{ file: "test/finish-acceptance-admission-anomalies.test.ts", title: "L08 an exhausted budget refuses another dispatch and keeps the last attempt" }],
    status: "covered",
  },
  {
    id: "F13",
    key: "stale-revision",
    scenario: "旧 revision 的页面提交操作",
    code: "STALE_REVISION",
    enforcedAt: "src/coordinator.ts:737",
    symbol: "STALE_REVISION",
    expectation: "拒绝并要求刷新，不复用旧答案",
    zeroEffect: "不产生操作记录；revision 不前进",
    citations: [
      { file: "test/action-refusals.test.ts", title: "a stale page tells the operator to refresh instead of reusing the answer" },
      { file: "test/t4a-boundaries.test.ts", title: "F05: a newly synchronized report cannot replace an operation's original expected revision" },
    ],
    status: "covered",
  },
  {
    id: "F14",
    key: "duplicate-event",
    scenario: "重复或乱序的原生事件",
    code: "ignored",
    enforcedAt: "src/dsh-coordinator.ts:111",
    symbol: "cursor",
    expectation: "按游标去重：既不推进游标，也不改业务事实",
    zeroEffect: "事件计数不变；state 不变；不重复建 attempt",
    citations: [
      { file: "test/dsh-adapter.test.ts", title: "foreign or unordered native events do not advance a cursor or change facts" },
      { file: "test/desktop-queue.test.ts", title: "a result whose cursor was passed by a later frame still converges the business state" },
    ],
    status: "covered",
  },
  {
    id: "F15",
    key: "clock-skew",
    scenario: "两端时钟偏移导致观测看起来来自未来或已过期",
    code: "MODEL_UNVERIFIED",
    enforcedAt: "src/collaboration.ts:70",
    symbol: "MODEL_UNVERIFIED",
    expectation: "超出容差的观测不算证据，回落为未验证而不是当成最新",
    zeroEffect: "不预留 attempt；不把旧观测写成 fresh",
    citations: [{ file: "test/automation-policy.test.ts", title: "a stale or future catalog observation is not treated as evidence" }],
    status: "covered",
  },
  {
    id: "F16",
    key: "missing-confirmation",
    scenario: "没有确认编号就提交派工或控制操作",
    code: "CONFIRMATION_REQUIRED",
    enforcedAt: "src/desktop-confirmation.ts:96",
    symbol: "CONFIRMATION_REQUIRED",
    expectation: "拒绝，且不产生任何原生准备",
    zeroEffect: "enqueued 为 0；workbuddyPreparations 为 0",
    citations: [
      { file: "test/desktop-confirmation.test.ts", title: "a dispatch needs the identity of the window that showed the agreement" },
      { file: "test/automation-confirmation.test.ts", title: "a pending decision cannot dispatch without the ticket decide printed" },
    ],
    status: "covered",
  },
  {
    id: "F17",
    key: "automation-paused",
    scenario: "自动派工被暂停期间仍有决定要执行",
    code: "AUTOMATION_PAUSED",
    enforcedAt: "src/automation.ts:809",
    symbol: "AUTOMATION_PAUSED",
    expectation: "拒绝并说明已暂停；政策与有效期不变",
    zeroEffect: "collaboration_plans 为 0；task 为 0；decision 仍 pending",
    citations: [{ file: "test/automation-pause.test.ts", title: "a paused installation dispatches nothing and keeps the saved policy intact" }],
    status: "covered",
  },
  {
    id: "F18",
    key: "expired-draft",
    scenario: "有效期过后的旧草稿",
    code: "DRAFT_EXPIRED",
    enforcedAt: "src/desktop-dispatch.ts:294",
    symbol: "DRAFT_EXPIRED",
    expectation: "拒绝并给出原有效时刻；再次核对会建立新身份而不是第 N 版",
    zeroEffect: "enqueued 为 0；旧 taskId 在库里 0 行",
    citations: [{ file: "test/desktop-dispatch-command-check.test.ts", title: "an expired draft is refused by name and never dispatched" }],
    status: "covered",
  },
  {
    id: "F19",
    key: "plan-reused",
    scenario: "同一份已消费的计划被第二次派工",
    code: "PLAN_ALREADY_CONSUMED",
    enforcedAt: "src/desktop-dispatch.ts:405",
    symbol: "PLAN_ALREADY_CONSUMED",
    expectation: "回执可重放，但不会第二次落到原生边界",
    zeroEffect: "原生准备计数仍为 1",
    citations: [{ file: "test/desktop-dispatch-terms.test.ts", title: "one agreement is dispatched once even when a second task identity carries the same terms" }],
    status: "covered",
  },
  {
    id: "F20",
    key: "workspace-conflict",
    scenario: "同一原生会话被指到另一个项目，或登记的目录被换掉",
    code: "WORKSPACE_CONFLICT",
    enforcedAt: "src/desktop-queue.ts:520",
    symbol: "workspace",
    expectation: "拒绝并要求重新登记，不沿用旧身份",
    zeroEffect: "不写新 task；旧绑定不变",
    citations: [{ file: "test/workspace-workers.test.ts", title: "a native session cannot be re-bound to another project and reports a stable code" }],
    status: "covered",
  },
  {
    id: "F21",
    key: "wb05-supervisor",
    scenario: "WB05：Windows Job 监督器根本没跑起来（执行策略拦住了 bounded-job.ps1）",
    code: "Job supervisor exited 1",
    enforcedAt: "src/bounded-command.ts:85",
    symbol: "supervisor",
    expectation: "把「没起来」与「超时」分开报，并带上 helper 的 stderr 尾巴",
    zeroEffect: "不把 125 当统一原因；cleanupConfirmed 不被写成 true",
    citations: [
      { file: "test/bounded-command.test.ts", title: "a supervisor that cannot start reports why instead of a bare 125" },
      { file: "test/bounded-command.test.ts", title: "the supervisor reports its startup phases and a durable target start" },
    ],
    status: "covered",
    note: "原始失败原因见 docs/T7D_P0_5_RUN6_VERIFICATION_RECORD.md:54：本机 CurrentUser=RemoteSigned 把 bounded-job.ps1 挡在启动之前，supervisor 从未运行，停止证据永远拿不到，任务过截止后被改写成 blocked。这两条用例在 win32 上真跑，其它平台跳过。",
  },
  {
    id: "F22",
    key: "executor-switch",
    scenario: "任务进行中把执行器从 WorkBuddy 换成 DSH（或反过来）",
    code: "EXECUTOR_UNAVAILABLE",
    enforcedAt: "src/task-store.ts:697",
    symbol: "EXECUTOR_UNAVAILABLE",
    expectation: "拒绝：一次尝试只能留在它被准入的执行器上；换执行器要么先闭合原任务，要么新建约定",
    zeroEffect: "不产生跨执行器的 attempt；原任务的 runtime_source 不变",
    citations: [
      { file: "test/t3-admission.test.ts", title: "admitted models cannot claim DSH or another connection through WorkBuddy" },
    ],
    status: "partial",
    note: "准入这一侧有断言：把 DSH 的选择塞进 WorkBuddy 的约定，send 直接拒绝 EXECUTOR_UNAVAILABLE 且 preparations 为 0。但 src/task-store.ts:697 那一支（admission 是 WorkBuddy、reservation 却是 dsh）在公开 API 下产生不出来——它是防御性守卫，只有断言准入侧才算诚实，所以这里记 partial，而不是把守卫的存在当成被测过。窗口与真实会话上的复现仍然没有。",
  },
] as const;

export interface FaultSummary {
  total: number;
  covered: number;
  partial: number;
  unavailable: number;
  keys: string[];
}

export function faultSummary(rows: readonly FaultRow[] = FAULT_MATRIX): FaultSummary {
  const summary: FaultSummary = { total: rows.length, covered: 0, partial: 0, unavailable: 0, keys: [] };
  for (const row of rows) {
    summary[row.status] += 1;
    if (!summary.keys.includes(row.key)) summary.keys.push(row.key);
  }
  return summary;
}

/** The twelve cases the P06 card lists by name; a missing key fails the matrix test. */
export const REQUIRED_KEYS = [
  "native-wait-locatable",
  "native-wait-unlocatable",
  "report-before-idle",
  "cancel-then-busy",
  "late-report",
  "same-key-competition",
  "different-key-competition",
  "stale-attempt",
  "stale-review",
  "file-changed-after-check",
  "checker-error",
  "rounds-exhausted",
  "stale-revision",
  "duplicate-event",
  "clock-skew",
  "wb05-supervisor",
] as const;
