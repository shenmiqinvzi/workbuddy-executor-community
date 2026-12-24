import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact } from "./desktop-dispatch.js";
import { assertDesktopDispatchDatabase } from "./desktop-dispatch-runtime.js";
import { TaskStore } from "./task-store.js";
import type { TaskWorktrees } from "./task-worktrees.js";
import { digest, refuse } from "./worktree-git.js";

type Action = "adopt" | "discard" | "cleanup";
type Request = { taskId: string; action: Action; previewId: string; confirmationId?: unknown };
type Detail = ReturnType<TaskWorktrees["panel"]>;
type Status = ReturnType<TaskWorktrees["status"]>;
const ttl = 5 * 60_000;

function parse(input: unknown, committing: boolean): Request {
  desktopExact(input, ["taskId", "action", "previewId", ...(committing ? ["confirmationId"] : [])]);
  const { taskId, action, previewId, confirmationId } = input;
  if (typeof taskId !== "string" || !taskId.trim() || taskId.length > 200 || /[\u0000-\u001f]/.test(taskId) ||
      (action !== "adopt" && action !== "discard" && action !== "cleanup") ||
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
  if (!view.canDiscard) refuse("WORKTREE_ACTIVE", "请先在原任务核对停止证据并完成验收或关闭。");
  const kinds: Record<string, string> = { added: "新增", modified: "修改", deleted: "删除" };
  return [adopt ? "采纳整份隔离修改" : "放弃隔离修改",
    adopt ? "将以下完整补丁从隔离目录写回原项目，不暂存、不提交。随后清理隔离目录。"
          : "将移除隔离目录及其中的所有修改，包括隔离暂存内容、临时文件和忽略文件。此操作不可撤销。原项目保持不变。",
    ...paths, "", `文件变化（${view.changes.length}）`,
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

/** Private desktop pipe only. A reconnect gets a new, empty ledger. */
export class DesktopWorktreeSession {
  private readonly ledger = new ConfirmationLedger();
  private readonly databaseId?: string;
  readonly available: boolean;

  // The window supplies its existing SQLite read-only facade, never a
  // migrating TaskStore, for every read before confirmation.
  constructor(private readonly config: Config, private readonly readDetail: (taskId: string) => Detail) {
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
    const text = textFor(request, view);
    if (Buffer.byteLength(JSON.stringify(text)) > 980_000)
      refuse("WORKTREE_LIMIT", "确认内容超出桌面显示上限，已保留隔离目录。");
    const confirmation = this.ledger.issue({ action: "worktree", subject: request.action + ":" + request.taskId,
      taskId: request.taskId, revision: request.previewId, digest: binding(request, view) });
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
    const store = new TaskStore(this.config.dbFile);
    try {
      const status = store.worktrees.status(taskId);
      if (binding(request, status) !== ticket.digest) refuse("WORKTREE_STALE", "决定已变化，请先刷新并核对回执。");
      const receipt = action === "cleanup"
        ? store.worktrees.retryCleanup(taskId, status.receipt!.decision, previewId)
        : store.worktrees.finish(taskId, action, previewId, "decide");
      return { taskId, stage: receipt.cleanupPending ? "cleanup" : "closed", decision: receipt.decision, cleanupPending: receipt.cleanupPending };
    } finally { store.close(); }
  }
}
