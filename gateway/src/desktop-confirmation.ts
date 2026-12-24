import crypto from "node:crypto";
import { AdmissionError } from "./collaboration.js";

/**
 * A native confirmation is the only thing that turns a reviewed agreement into an
 * action. The desktop window shows the agreement, the operator ticks consent, and
 * the host echoes back the identity of that one window. Anything else — a page, a
 * reused script, a stale window, a second click — has no identity to echo, so it
 * cannot dispatch.
 *
 * The ledger lives with the session that reviewed the agreement. It records what
 * was shown, which window it belonged to and whether it was spent, so the action
 * chain can be reconstructed without trusting the caller.
 */
export type ConfirmationAction = "dispatch" | "control" | "worktree" | "isolate" | "rework_permission" | "memory" | "stages_save";

export interface DesktopConfirmation {
  confirmationId: string;
  action: ConfirmationAction;
  /** The agreement the window was opened for: a draft identity or a control request identity. */
  subject: string;
  digest: string;
  taskId: string;
  revision: string;
  issuedAt: string;
  consumedAt: string | null;
}

const IDENTITY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A read of the same agreement may issue a handful of identities; keeping a
 * few dozen is enough to answer "was this window spent?" without growing forever. */
const MAX_ENTRIES = 64;

export class ConfirmationLedger {
  private readonly entries = new Map<string, DesktopConfirmation>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Issued when the window's payload is produced; never on a plain preview read. */
  issue(input: { action: ConfirmationAction; subject: string; digest: string; taskId: string; revision: string }): DesktopConfirmation {
    const entry: DesktopConfirmation = {
      confirmationId: crypto.randomUUID(), action: input.action, subject: input.subject, digest: input.digest,
      taskId: input.taskId, revision: input.revision, issuedAt: new Date(this.now()).toISOString(), consumedAt: null,
    };
    this.entries.set(entry.confirmationId, entry);
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    return { ...entry };
  }

  /**
   * The echoed identity must be the one this exact agreement was shown under.
   * `required` is the production setting: without an identity there is no action.
   */
  claim(confirmationId: unknown, expected: { action: ConfirmationAction; subject: string; digest: string; required: boolean }): DesktopConfirmation | null {
    if (confirmationId === undefined || confirmationId === null || confirmationId === "") {
      if (expected.required) throw new AdmissionError("CONFIRMATION_REQUIRED", "缺少原生确认：请先在确认窗口勾选同意，再提交。");
      return null;
    }
    if (typeof confirmationId !== "string" || !IDENTITY.test(confirmationId)) throw new AdmissionError("CONFIRMATION_REQUIRED", "确认身份无效。");
    const entry = this.entries.get(confirmationId);
    if (!entry || entry.action !== expected.action || entry.subject !== expected.subject || entry.digest !== expected.digest)
      throw new AdmissionError("CONFIRMATION_REQUIRED", "这次确认不属于当前约定，请重新核对。");
    if (entry.consumedAt) throw new AdmissionError("CONFIRMATION_ALREADY_USED", entry.action === "worktree" || entry.action === "rework_permission" || entry.action === "memory" || entry.action === "stages_save"
      ? "这次确认已使用，请先刷新并核对原决定。" : "这次原生确认已经用过了；再次派工需要在窗口里重新确认。");
    return { ...entry };
  }

  /** One window, one action: every outstanding identity for the subject is spent. */
  consume(subject: string): void {
    const at = new Date(this.now()).toISOString();
    for (const entry of this.entries.values()) if (entry.subject === subject && !entry.consumedAt) entry.consumedAt = at;
  }

  read(confirmationId: string): DesktopConfirmation | null {
    const entry = this.entries.get(confirmationId);
    return entry ? { ...entry } : null;
  }
}
