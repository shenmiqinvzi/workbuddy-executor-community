import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import type { ChoiceRequest } from "./comparison-decisions.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact } from "./desktop-dispatch.js";
import { assertDesktopDispatchDatabase } from "./desktop-dispatch-runtime.js";
import { operationDigest } from "./operation-admission.js";
import { runsDirectory } from "./run-journal.js";
import { TaskStore } from "./task-store.js";
import type { TaskWorktrees } from "./task-worktrees.js";
import { digest, refuse } from "./worktree-git.js";

const choices = { chooseA: "A", chooseB: "B", discardBoth: "discard" } as const;
type ChoiceAction = keyof typeof choices;
type Action = "adopt" | "discard" | "cleanup" | ChoiceAction;
type ReadChoice = TaskWorktrees["previewChoice"];
const groupAction = (action: unknown): action is ChoiceAction => typeof action === "string" && Object.hasOwn(choices, action);
const kinds: Record<string, string> = { added: "新增", modified: "修改", deleted: "删除" };
type Request = { taskId: string; action: Action; previewId: string; confirmationId?: unknown };
type Detail = ReturnType<TaskWorktrees["panel"]>;
type Status = ReturnType<TaskWorktrees["status"]>;
const ttl = 5 * 60_000;

function parse(input: unknown, committing: boolean): Request {
  desktopExact(input, ["taskId", "action", "previewId", ...(committing ? ["confirmationId"] : [])]);
  const { taskId, action, previewId, confirmationId } = input;
  if (typeof taskId !== "string" || !taskId.trim() || taskId.length > 200 || /[\u0000-\u001f]/.test(taskId) ||
      (action !== "adopt" && action !== "discard" && action !== "cleanup" && !groupAction(action)) ||
      typeof previewId !== "string" || !/^[a-f0-9]{64}$/.test(previewId))
    refuse("INVALID_REQUEST", "请从最新的隔离修改详情发起操作。");
  return { taskId, action, previewId, confirmationId };
}

export function checkDatabase(config: Config) {
  if (process.env.WORKBUDDY_DESKTOP_DISPATCH_ENABLED !== "1")
    refuse("DISPATCH_NOT_ENABLED", "当前安装仅可查看隔离修改。");
  assertDesktopDispatchDatabase(config);
  const db = new DatabaseSync(config.dbFile, { readOnly: true });
  try {
    const columns = new Set(db.prepare("PRAGMA table_info(task_worktrees)").all().map(row => row.name));
    if (["task_id", "source", "workspace", "stage", "binding", "checksum", "receipt"].some(name => !columns.has(name)))
      refuse("GATEWAY_UPGRADE_REQUIRED", "当前任务库不支持桌面隔离操作，请先核对网关版本。");
  } finally { db.close(); }
  const stat = fs.statSync(config.dbFile, { bigint: true });
  return digest([fs.realpathSync.native(config.dbFile), String(stat.dev), String(stat.ino)]);
}

function hasPreview(view: Detail): view is Detail & ReturnType<TaskWorktrees["preview"]> {
  return view.stage === "open" && "previewId" in view;
}

function textFor({ action, previewId }: Request, view: Detail): string {
  const paths = [`任务编号　${view.taskId}`, `原项目　${view.source}`, `隔离目录　${view.workspace}`, `基线　${view.base}`];
  if (action === "cleanup") {
    const receipt = view.receipt;
    if (view.stage !== "cleanup" || !receipt?.cleanupPending || receipt.previewId !== previewId)
      refuse("WORKTREE_STALE", "请刷新并核对原决定和清理状态。");
    return ["重试清理隔离目录", `原决定已生效　${receipt.decision === "adopt" ? "已采纳" : "已放弃"}（${receipt.resolvedAt}）`,
      "仅移除原隔离目录，包括其中的暂存内容、临时文件和忽略文件。不会再次写回原项目或结束占用进程。",
      ...paths, "", "原决定涉及的文件", ...receipt.files].join("\n");
  }
  if (!hasPreview(view) || view.previewId !== previewId)
    refuse("WORKTREE_STALE", "文件、任务或决定已变化，请刷新预览。");
  const adopt = action === "adopt";
  if (adopt && view.adoptionBlocker === "WORKTREE_CROSS_REVIEW_REQUIRED")
    refuse(view.adoptionBlocker, "这份隔离修改仍在等待交叉审查。请保留原工作树，完成独立审查后再核对采纳。");
  if (adopt && (!view.canAdopt || !view.diff || view.diffIssue))
    refuse(view.adoptionBlocker ?? "WORKTREE_CONFLICT", "无法采纳，请核对冲突文件、完整差异和最新独立验收记录。");
  const status = view.reviewStatus;
  if (adopt && view.crossReview && (status?.state !== "ready" || !status.proofDigest || status.adoptionAuthorized !== false))
    refuse("WORKTREE_CROSS_REVIEW_REQUIRED", "请刷新并核对交叉审查证据。");
  if (!view.canDiscard) refuse("WORKTREE_ACTIVE", "请先在原任务核对停止证据并完成验收或关闭。");
  return [adopt ? "采纳整份隔离修改" : "放弃隔离修改",
    adopt ? "将以下完整补丁从隔离目录写回原项目，不暂存、不提交。随后清理隔离目录。"
          : "将移除隔离目录及其中的所有修改，包括隔离暂存内容、临时文件和忽略文件。此操作不可撤销。原项目保持不变。",
    ...paths,
    ...(adopt && view.crossReview && status ? [
      `交叉审查 ${status.reviews} 次，采信一般问题 ${status.confirmed} 项，驳回 ${status.dismissed} 项。无未决项和阻断项。`,
      `审查证据摘要　${status.proofDigest}`,
    ] : []),
    "", `文件变化（${view.changes.length}）`,
    ...view.changes.map(change => `${kinds[change.kind]}　${change.file}`),
    ...(adopt ? ["", "完整差异", view.diff] : [])].join("\n");
}

// The preview already commits to the patch and workspace inventory. Bind
// cleanup to the persisted receipt as well, never to a user-supplied decision.
function binding(request: Request, view: Status | Detail) {
  const receipt = view.receipt;
  return digest([request.action, request.taskId, request.previewId, view.source, view.workspace, view.base, view.stage,
    receipt && [receipt.taskId, receipt.decision, receipt.previewId, receipt.resolvedAt, receipt.files, receipt.cleanupPending, receipt.cleanupCode]]);
}

// The page supplies only the entry task, action and group preview id. Resolve
// both targets on the private connection and bind the exact native review.
function choiceReview(request: Request, view: Status | Detail, read?: ReadChoice) {
  const tag = view.comparison;
  if (!read) refuse("GATEWAY_UPGRADE_REQUIRED", "当前工作台无法核对比较组，请先核对网关版本。");
  if (!groupAction(request.action) || !tag || view.taskId !== request.taskId || view.stage !== "open")
    refuse("COMPARISON_WAIT", "请从比较组中尚未处理的候选查看最新预览。");
  const preview = read(tag.groupId, tag.groupDigest);
  const { groupId, groupDigest, decisionVersion, choiceId, source, base, candidates } = preview;
  const a = candidates.find(c => c.slot === "A"), b = candidates.find(c => c.slot === "B");
  const current = candidates.find(c => c.slot === tag.slot);
  if (choiceId !== request.previewId || decisionVersion !== 0 || groupId !== tag.groupId || groupDigest !== tag.groupDigest ||
      source !== view.source || base !== view.base || candidates.length !== 2 || !a || !b ||
      a.taskId === b.taskId || a.workspace === b.workspace || current?.taskId !== view.taskId || current.workspace !== view.workspace)
    refuse("WORKTREE_STALE", "比较组或候选已变化，请刷新并重新核对两份预览。");
  const choice = choices[request.action];
  const selected = choice === "A" ? a : choice === "B" ? b : null;
  if (selected ? (!selected.canAdopt || selected.blocker || !selected.changes.length || !selected.diff || selected.diffIssue)
               : !preview.canDiscardAll)
    refuse("COMPARISON_INELIGIBLE", "当前不能执行该决定，请先核对两份候选的验收、冲突与清理条件。");
  const lines = [
    selected ? "仅采纳候选 " + selected.slot : "全部放弃候选 A 和 B",
    "比较组　" + groupId, "组摘要　" + groupDigest, "原项目　" + source, "共同基线　" + base,
    ...[a, b].flatMap(c => ["候选 " + c.slot + " 任务编号　" + c.taskId, "候选 " + c.slot + " 隔离目录　" + c.workspace]),
    "", "本组只能决定一次，确认后不可撤销。",
    ...(selected ? [
      "仅将候选 " + selected.slot + " 的完整补丁写回原项目，不暂存、不提交，随后尝试清理该隔离目录。",
      "候选 " + (selected === a ? "B" : "A") + " 不会写回，其隔离目录须另行确认清理。",
    ] : ["两份补丁均不写回，原项目保持不变。确认后将尝试清理两棵隔离目录。"]),
    "清理会移除相应目录中的全部文件，包括隔离暂存内容、临时文件和忽略文件。",
  ];
  for (const c of selected ? [selected] : [a, b]) {
    lines.push("", "候选 " + c.slot + " 文件变化（" + c.changes.length + "）",
      ...c.changes.map(change => (kinds[change.kind] ?? change.kind) + "　" + change.file));
    if (c.diffIssue) lines.push("差异无法完整显示，请先在隔离目录核对文件。");
  }
  if (selected) lines.push("", "候选 " + selected.slot + " 完整差异", selected.diff);
  const text = lines.join("\n");
  const terms = { groupId, groupDigest, choiceId, decisionVersion: 0 as const, choice };
  return { text, terms, digest: digest(["desktop-choice/1", request.taskId, terms, a.previewId, b.previewId, text]) };
}

/** Private desktop pipe only. A reconnect gets a new, empty ledger. */
export class DesktopWorktreeSession {
  private readonly ledger = new ConfirmationLedger();
  private readonly databaseId?: string;
  readonly available: boolean;

  // The window supplies its existing SQLite read-only facade, never a
  // migrating TaskStore, for every read before confirmation.
  constructor(private readonly config: Config, private readonly readDetail: (taskId: string) => Detail,
              private readonly readChoice?: ReadChoice) {
    try { this.databaseId = checkDatabase(config); } catch { /* read-only window remains available */ }
    this.available = Boolean(this.databaseId);
  }

  private ready() {
    if (checkDatabase(this.config) !== this.databaseId)
      refuse("WORKTREE_IDENTITY", "任务库身份已变化，请重新打开工作台并核对原决定。");
  }

  review(parameters: unknown) {
    const request = parse(parameters, false);
    this.ready();
    const view = this.readDetail(request.taskId);
    if (view.taskId !== request.taskId) refuse("WORKTREE_IDENTITY", "任务与当前隔离修改不匹配，请刷新。");
    const { text, digest } = groupAction(request.action) ? choiceReview(request, view, this.readChoice)
      : { text: textFor(request, view), digest: binding(request, view) };
    if (text.includes("\0") || Buffer.byteLength(JSON.stringify(text)) > 980_000)
      refuse("WORKTREE_LIMIT", "确认内容超出桌面显示上限，已保留隔离目录。");
    const confirmation = this.ledger.issue({ action: "worktree", subject: request.action + ":" + request.taskId,
      taskId: request.taskId, revision: request.previewId, digest });
    return { confirmation, text };
  }

  commit(parameters: unknown) {
    const request = parse(parameters, true);
    const { taskId, action, previewId, confirmationId } = request;
    const ticket = typeof confirmationId === "string" && this.ledger.read(confirmationId);
    if (!ticket || ticket.revision !== previewId) refuse("CONFIRMATION_REQUIRED", "请重新核对当前预览并在桌面窗口确认。");
    this.ledger.claim(confirmationId, { action: "worktree", subject: action + ":" + taskId, digest: ticket.digest, required: true });
    this.ledger.consume(ticket.subject);
    const age = Date.now() - Date.parse(ticket.issuedAt);
    if (age < 0 || age >= ttl) refuse("DRAFT_EXPIRED", "确认已过期，请刷新隔离修改后重新核对。");
    this.ready();
    const store = new TaskStore(this.config.dbFile, runsDirectory(this.config));
    try {
      const status = store.worktrees.status(taskId);
      if (groupAction(action)) {
        const review = choiceReview(request, status, (id, expected) => store.worktrees.previewChoice(id, expected));
        if (review.digest !== ticket.digest) refuse("WORKTREE_STALE", "两份候选或决定已变化，请重新核对。");
        const input: ChoiceRequest = { ...review.terms, requestId: randomUUID() };
        const result = store.worktrees.decideChoice(input);
        if (result.state !== "decided" || result.decisionVersion !== 1 || !result.decidedAt ||
            operationDigest(result.request) !== operationDigest(input))
          refuse("COMPARISON_PENDING", "尚未核实本组决定，请保留现场并查询原回执，不要重复写回。");
        return { taskId, stage: "decided", choice: input.choice };
      }
      if (binding(request, status) !== ticket.digest) refuse("WORKTREE_STALE", "决定已变化，请先刷新并核对回执。");
      const receipt = action === "cleanup"
        ? store.worktrees.retryCleanup(taskId, status.receipt!.decision, previewId)
        : store.worktrees.finish(taskId, action, previewId, "decide");
      return { taskId, stage: receipt.cleanupPending ? "cleanup" : "closed", decision: receipt.decision, cleanupPending: receipt.cleanupPending };
    } finally { store.close(); }
  }
}
