import type { AutoRework, PermissionInput, PermissionPreview, PermissionView } from "./auto-rework.js";
import { AdmissionError } from "./collaboration.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact } from "./desktop-dispatch.js";

type WithEngine = <T>(run: (engine: AutoRework) => Promise<T>) => Promise<T>;
const uuid = (value: unknown): value is string => typeof value === "string" && value.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const fingerprint = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identity = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 200 && value.trim() === value && !/\p{Cc}/u.test(value);
const bounded = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

function parse(input: unknown): PermissionInput {
  desktopExact(input, ["taskId", "attemptId", "revision", "decision", "permissionId", "rounds", "minutes"]);
  const { taskId, attemptId, revision, decision, permissionId, rounds, minutes } = input;
  if (!identity(taskId) || !identity(attemptId) || !identity(revision))
    throw new AdmissionError("INVALID_REQUEST", "请核对任务、轮次和版本。");
  if (decision === "grant" && permissionId === null && bounded(rounds, 10) && bounded(minutes, 1440))
    return { taskId, attemptId, revision, decision, permissionId, rounds, minutes };
  if (decision === "revoke" && uuid(permissionId) && rounds === null && minutes === null)
    return { taskId, attemptId, revision, decision, permissionId, rounds, minutes };
  throw new AdmissionError("INVALID_REQUEST", "授权需要有效次数及分钟数，撤销需要原许可编号。");
}

function reference(input: unknown, commit: boolean) {
  const keys = ["requestId", "digest"];
  // A missing confirmation is handled by the mandatory ledger claim.
  if (commit && input && typeof input === "object" && Object.hasOwn(input, "confirmationId")) keys.push("confirmationId");
  desktopExact(input, keys);
  const { requestId, digest } = input;
  if (!uuid(requestId) || !fingerprint(digest))
    throw new AdmissionError("INVALID_REQUEST", "请核对许可预览的编号和摘要。");
  return { requestId, digest, confirmationId: keys.length === 3 ? input.confirmationId : undefined };
}

/** A desktop connection owns its pending proposals and native window identities. */
export class DesktopReworkSession {
  private readonly pending = new Map<string, PermissionPreview>();
  private readonly confirmations: ConfirmationLedger;
  constructor(private readonly withEngine: WithEngine, private readonly now: () => number = Date.now) {
    this.confirmations = new ConfirmationLedger(now);
  }

  async preview(input: unknown) {
    const request = parse(input);
    const proposal = structuredClone(await this.withEngine(engine => engine.preview(request)));
    const { requestId, digest } = proposal;
    if (!uuid(requestId) || !fingerprint(digest) || this.pending.has(requestId) ||
        proposal.taskId !== request.taskId || proposal.attemptId !== request.attemptId ||
        proposal.revision !== request.revision || proposal.decision !== request.decision ||
        (request.decision === "grant" ? proposal.rounds !== request.rounds : proposal.permissionId !== request.permissionId))
      throw new AdmissionError("DRAFT_CHANGED", "许可预览与当前请求不符，请重新核对。");
    this.requireLive(proposal);
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(requestId, proposal);
    return { requestId, digest };
  }

  private requireLive(proposal: PermissionPreview) {
    const now = this.now();
    if (!(Date.parse(proposal.expiresAt) > now) ||
        (proposal.decision === "grant" && !(Date.parse(proposal.validUntil) > now)))
      throw new AdmissionError("DRAFT_EXPIRED", "许可预览或授权期限已过，请重新核对。");
  }

  private checked(requestId: string, digest: string) {
    const proposal = this.pending.get(requestId);
    if (!proposal || proposal.digest !== digest)
      throw new AdmissionError("DRAFT_CHANGED", "许可预览已失效，请刷新任务。");
    this.requireLive(proposal);
    return proposal;
  }

  review(input: unknown) {
    const { requestId, digest } = reference(input, false);
    const proposal = structuredClone(this.checked(requestId, digest));
    const { taskId, attemptId, revision, decision, permissionId, title, workspace, sessionId, execution, rate,
      scope, checks, rounds, validUntil, expiresAt } = proposal;
    const { confirmationId } = this.confirmations.issue({ action: "rework_permission", subject: requestId, digest, taskId, revision });
    return { requestId, digest, confirmationId, taskId, attemptId, revision, decision, permissionId, title,
      workspace, sessionId, execution, rate, scope, checks, rounds, validUntil, expiresAt };
  }

  async commit(input: unknown): Promise<PermissionView> {
    const { requestId, digest, confirmationId } = reference(input, true);
    this.confirmations.claim(confirmationId, { action: "rework_permission", subject: requestId, digest, required: true });
    const proposal = this.checked(requestId, digest);
    // Retire every window for this proposal before the first await, including on a later refusal.
    this.confirmations.consume(requestId);
    this.pending.delete(requestId);
    return this.withEngine(engine => engine.confirm(proposal));
  }
}
