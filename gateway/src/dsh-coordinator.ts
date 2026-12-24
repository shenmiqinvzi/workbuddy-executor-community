import fs from "node:fs";
import path from "node:path";
import type { TaskStore, StoredTask, TaskUpdate } from "./task-store.js";
import type { DshBinding } from "./dsh-bindings.js";
import { sameDshSelection as same, type DshTransport, type DshSelection, type DshSession } from "./dsh-client.js";
import type { ExecutionSelection } from "./task-contract.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import { admitContractCommandChecks, commandSpecAdmissionMessage } from "./command-spec.js";
import { AdmissionError, defaultModelPolicy, enforceModelPolicy, type ModelObservation } from "./collaboration.js";
import { RunJournal, hasNativeStopEvidence, type RunSnapshot, writePrivateJson } from "./run-journal.js";
import { parseReport, runEvidenceDigestOf } from "./coordinator.js";
import { reportDigest } from "./report-authentication.js";
import { DeepSeekRpcError } from "./deepseek-client.js";
import { scrubText } from "./delivery-export.js";
import { recordRequestObservation } from "./usage-attribution.js";
import { harnessEventLikes, recordHarnessToolCalls, type HarnessEventLike } from "./statistics-harness-calls.js";
import { readTaskProjection } from "./task-view-reader.js";

import type { OperationOptions, OperationRecord, SendRecheck, SendReservation } from "./operation-admission.js";
import type { WorkspaceDispatchGuard } from "./workspace-protection.js";

type ModelRate = { credits: string | null; observedAt: string };
/** Trusted source metadata, separate from native selection verification. Missing
 * pricing stays unknown; only an explicit free-only policy requires a rate. */
export type DshRateObserver = (selection: ExecutionSelection) => Promise<ModelRate>;
/** Compatibility alias for integrations opting into a free-only policy. */
export type DshFreeRateVerifier = DshRateObserver;
const fail = (code: string, message: string): never => { throw new AdmissionError(code, message); };
const selection = (e: ExecutionSelection): DshSelection => ({ providerId: e.providerId, modelId: e.modelId, reasoningEffort: e.reasoningEffort });
const MODEL_DRIFT = "The native request model differs from its immutable selection.";
const MISSING_MODEL = "DSH stopped without request-level model evidence for this request; the turn cannot be authenticated as the immutable selection.";

// Store a bounded diagnostic, never the native error object, trace or request body.
function executionFailure(error: unknown): string {
  const fallback = "DSH execution failed.";
  if (typeof error !== "string") return fallback;
  const line = error.split(/[\r\n]/, 1)[0]?.trim();
  if (!line || line.length > 2048) return fallback;
  const detail = scrubText(line).text.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300);
  return `${fallback} ${detail}`;
}

/** Shared TaskStore owns business state. The transport owns native sessions,
 * durable request events and cancellation. No workflow/Reviewer is created. */
export class DshTaskCoordinator {
  /** `tool/call` starts whose result has not arrived yet, per attempt: a call can
   *  begin in one observed page and finish in the next. */
  private readonly openToolCalls = new Map<string, HarnessEventLike[]>();
  constructor(readonly store: TaskStore, readonly client: DshTransport, readonly runsDir: string, private readonly observeRate?: DshRateObserver) {}
  policy() { return this.store.collaboration.currentPolicy(defaultModelPolicy()); }
  owns(taskId: string) { return !!this.store.dshBindings.forTask(taskId); }
  private task(taskId: string) { return this.store.get(taskId) ?? fail("TASK_NOT_FOUND", "No task has this identity."); }
  private binding(taskId: string) { return this.store.dshBindings.forTask(taskId) ?? fail("CONTRACT_INTEGRITY", "No original DSH binding is available."); }
  async discover(workspace: string, hostId?: string, sessionId?: string) {
    if (!path.isAbsolute(workspace)) return fail("WORKSPACE_CONFLICT", "Use an absolute project directory.");
    const canonical = fs.realpathSync.native(workspace), id = this.client.resolveHostId(hostId);
    const rows = await this.client.sessions(id);
    const candidates = rows.sessions.filter(item => {
      try { return item.attached === true && !!item.workspace && fs.realpathSync.native(item.workspace) === canonical; } catch { return false; }
    });
    const selected = sessionId ? candidates.find(item => item.sessionId === sessionId) : candidates.length === 1 ? candidates[0] : undefined;
    return { queriedDirectory: canonical, hostId: id, candidates, selected, reason: selected ? "matched" : sessionId ? "session_not_matched" : candidates.length ? "ambiguous" : "no_matching_session" };
  }
  async models(hostId: string) { return this.client.models(this.client.resolveHostId(hostId)); }
  private async checkedSession(binding: Pick<DshBinding, "hostId" | "sessionId">, workspace: string): Promise<DshSession> {
    const session = await this.client.session({ hostId: binding.hostId, sessionId: binding.sessionId });
    if (session.attached !== true) return fail("SESSION_NOT_LIVE", "The original DSH session is not attached; it will not be recreated or resumed automatically.");
    if (session.sessionId !== binding.sessionId || !session.workspace || fs.realpathSync.native(session.workspace) !== fs.realpathSync.native(workspace)) return fail("WORKSPACE_CONFLICT", "The original DSH session no longer matches its project.");
    if (session.busy) return fail("SESSION_BUSY", "The original DSH session has active or queued work.");
    return session;
  }
  private async observation(execution: ExecutionSelection, sessionId: string, taskId?: string): Promise<ModelObservation> {
    const requireFree = this.policy().requireFree || (taskId ? this.store.collaboration.getTaskAdmission(taskId)?.policy.requireFree === true : false);
    let rate: ModelRate = { credits: null, observedAt: new Date().toISOString() };
    if (!this.observeRate && requireFree) return fail("COST_VERIFICATION_UNAVAILABLE", "The optional free-only policy requires a trusted rate source.");
    if (this.observeRate) {
      try { rate = await this.observeRate(execution); }
      catch (error) {
        if (requireFree || !(error instanceof AdmissionError) || error.code !== "COST_VERIFICATION_UNAVAILABLE") throw error;
      }
    }
    if (!Number.isFinite(Date.parse(rate.observedAt)) || Math.abs(Date.now() - Date.parse(rate.observedAt)) > 30000) rate = { credits: null, observedAt: new Date().toISOString() };
    if (requireFree && (typeof rate.credits !== "string" || !/^x0(?:\.0+)?(?: credits)?$/i.test(rate.credits.trim()))) return fail("MODEL_UNVERIFIED", "The optional free-only policy requires a recent verified zero rate.");
    return { credits: rate.credits, observedAt: new Date().toISOString(), sessionId, modelId: execution.modelId, selectedModel: execution.modelId, providerId: execution.providerId, connectionId: execution.connectionId, reasoningEffort: execution.reasoningEffort, level: "selected" };
  }
  async send(input: { contract: unknown; sessionId: string; objective: string; hostId?: string; taskId?: string; workspace?: string } & OperationOptions, recheck?: SendRecheck, onReserved?: SendReservation) {
    input = structuredClone(input);
    const taskId = input.taskId ?? (input.contract as { taskId?: string })?.taskId;
    if (!taskId) return fail("INVALID_CONTRACT", "A stable contract taskId is required.");
    if (!input.operationId && this.store.get(taskId) && !this.store.operations.originalBinding(taskId)) return this.sendAdmitted(input);
    const { operationId, expectedRevision, expectedAttemptId, ...parameters } = input;
    return this.store.operations.run("send", taskId, "dsh", parameters, { operationId, expectedRevision, expectedAttemptId },
      { sessionId: input.sessionId, hostId: input.hostId ?? null, contract: input.contract }, operation => this.sendAdmitted(input, recheck, operation), onReserved);
  }
  private async sendAdmitted(input: { contract: unknown; sessionId: string; objective: string; hostId?: string; taskId?: string; workspace?: string }, recheck?: SendRecheck, operation?: OperationRecord) {
    if (typeof input.sessionId !== "string" || !input.sessionId.trim() || input.sessionId.length > 512) return fail("SESSION_REQUIRED", "Select an explicit original DSH session.");
    const valid = validateSupportedTaskContract(input.contract);
    if (!valid.ok || !("execution" in valid.contract) || valid.contract.execution.executorId !== "dsh") return fail("INVALID_CONTRACT", "DSH requires an explicit vnext-2 execution selection and authorized plan.");
    const { contract, contractHash } = valid;
    if (input.objective !== contract.objective || (input.taskId !== undefined && input.taskId !== contract.taskId)) return fail("TASK_CONFLICT", "The submission differs from its immutable contract.");
    const previous = this.store.get(contract.taskId);
    if (previous) {
      const saved = this.store.getContract(contract.taskId), binding = this.store.dshBindings.forTask(contract.taskId);
      if (input.workspace !== undefined && (!previous.workspace || fs.realpathSync.native(input.workspace) !== previous.workspace)) return fail("WORKSPACE_CONFLICT", "The supplied workspace differs from the original task.");
      if (saved.state !== "found" || saved.record.contractHash !== contractHash || !binding || binding.sessionId !== input.sessionId || (input.hostId && binding.hostId !== input.hostId)) return fail("TASK_CONFLICT", "The original task has different terms or session identity.");
      return { ok: true, created: false, task: previous };
    }
    const policy = this.policy(), admission = this.store.collaboration.prepare(contract, contractHash, policy, "dsh");
    if (input.workspace !== undefined && fs.realpathSync.native(input.workspace) !== admission.workspace.realPath) return fail("WORKSPACE_CONFLICT", "The supplied workspace differs from its immutable contract.");
    // Shared product admission: a command check is a CommandSpec document, never a
    // shell line. This runs after the read-only plan/workspace resolution and before
    // the scope baseline, model selection, prompt or any task/attempt row.
    const rejectedCheck = admitContractCommandChecks(contract.requiredChecks, admission.workspace.realPath);
    if (rejectedCheck) return fail(rejectedCheck.code, commandSpecAdmissionMessage(rejectedCheck));
    const hostId = this.client.resolveHostId(input.hostId ?? contract.execution.connectionId);
    this.store.workspaceProtection.create(contract.taskId, admission.workspace.realPath, contractHash, contract.scope, this.runsDir);
    const scopeGuard = this.store.workspaceProtection.guard(contract.taskId);
    if (contract.execution.connectionId !== hostId) return fail("MODEL_BINDING_CHANGED", "The selected connection is not this DSH host.");
    await this.checkedSession({ hostId, sessionId: input.sessionId }, admission.workspace.realPath);
    const catalog = await this.models(hostId), e = contract.execution;
    const matches = catalog.models.filter(m => m.providerId === e.providerId && m.modelId === e.modelId);
    if (!matches.some(m => e.reasoningEffort === null || m.reasoningEfforts.includes(e.reasoningEffort))) return fail("MODEL_UNVERIFIED", "The exact model or reasoning effort is absent from the host catalog.");
    if (recheck?.verifyRate) {
      if (matches.length !== 1) return fail("MODEL_UNVERIFIED", "The host catalog has conflicting entries for the selected model.");
      const { credits } = matches[0]!;
      const priced = catalog.pricingVerified === true && typeof credits === "string" && !!credits.trim();
      recheck.verifyRate(priced, priced ? credits : null);
    }
    await this.observation(e, input.sessionId);
    recheck?.();
    const binding: DshBinding = { taskId: contract.taskId, attemptId: RunJournal.newId(), requestId: "", hostId, sessionId: input.sessionId, execution: e, cursor: -1, runOpen: true, cancelRequested: false, dispatch: "preparing" };
    binding.requestId = binding.attemptId;
    const created = this.store.atomic(() => {
      const result = this.store.createTaskWithContract({ taskId: contract.taskId, messageId: `pending-${contract.taskId}`, objective: contract.objective, workspace: admission.workspace.realPath, sessionId: input.sessionId, state: "queued", submissionHash: contractHash,
        constraints: [`Allowed changes: ${JSON.stringify(contract.scope.allowedChanges)}`, `Permitted metadata: ${JSON.stringify(contract.scope.permittedMetadata)}`], acceptanceCommands: contract.requiredChecks.filter(check => check.kind === "command").map(check => check.definition) }, contract, { maxAttempts: policy.maxAttempts }, policy, "dsh");
      if (result.status === "existing_same") return false;
      if (result.status !== "created") return fail("TASK_CONFLICT", "The task could not be reserved with these terms.");
      this.store.dshBindings.reserve(binding); return true;
    });
    if (!created) return { ok: true, created: false, task: this.task(contract.taskId) };
    return this.dispatch(binding, undefined, operation, scopeGuard, undefined, recheck);
  }
  private async dispatch(binding: DshBinding, feedback?: string, send?: OperationRecord, scopeGuard: WorkspaceDispatchGuard = this.store.workspaceProtection.guard(binding.taskId), gate?: import("./auto-rework.js").ReworkGate, recheck?: SendRecheck) {
    const task = this.task(binding.taskId), expected = selection(binding.execution);
    let promptCalled = false;
    try {
      enforceModelPolicy(this.policy(), binding.execution);
      const before = await this.checkedSession(binding, task.workspace!);
      if (recheck?.verifyQuote) await recheck.verifyQuote();
      recheck?.();
      this.store.workspaceProtection.assertGuard(scopeGuard);
      if (!gate) this.store.operations.nativeBoundary(task.taskId, binding.attemptId, "prepare");
      const ready = send && !same(before.selectedModel, expected) ? await this.client.selectModel({ hostId: binding.hostId, sessionId: binding.sessionId, ...expected }) : before;
      if (ready.sessionId !== binding.sessionId || !same(ready.selectedModel, expected)) return fail("MODEL_BINDING_CHANGED", "Native model readback differs; no prompt was sent.");
      await this.checkedSession(binding, task.workspace!);
      for (const op of this.store.operations.forTask(task.taskId)) if (["reserved", "effect_started"].includes(op.state) && op.kind === "send") this.store.operations.preparationReturned(op.operationId);
      const model = await this.observation(binding.execution, binding.sessionId, binding.taskId);
      if (gate) await gate.recheck();
      const verified = gate ? await this.checkedSession(binding, task.workspace!) : undefined;
      if (verified && !same(verified.selectedModel, expected)) return fail("MODEL_BINDING_CHANGED", "The native model changed before reservation.");
      this.store.workspaceProtection.assertGuard(scopeGuard);
      this.store.atomic(() => {
        if (gate) {
          gate.consume(binding.attemptId);
          this.store.dshBindings.reserve(binding);
          this.store.operations.nativeBoundary(task.taskId, binding.attemptId, "prepare");
        }
        const current = this.store.dshBindings.get(binding.attemptId)!;
        if (!current.runOpen || current.dispatch !== "preparing") return fail("READ_CONFLICT", "The preparation binding changed.");
        this.store.beginAttempt(task.taskId, { expectedRevision: task.revision ?? null, expectedAttemptId: task.attemptId ?? null, attemptId: binding.attemptId, messageId: binding.requestId, sessionId: binding.sessionId, runtimeSource: "dsh", modelObservation: model });
        this.store.workspaceProtection.bindAttempt(task.taskId, binding.attemptId, scopeGuard);
        this.store.dshBindings.update({ ...current, dispatch: "reserved" });
        const attempt = this.store.collaboration.getAttempt(binding.attemptId)!;
        const terms = this.store.getContract(task.taskId);
        if (terms.state !== "found") return fail("CONTRACT_INTEGRITY", "The immutable DSH contract is unavailable.");
        const journal = new RunJournal(this.runsDir, binding.attemptId);
        writePrivateJson(path.join(journal.dir, "request.json"), { taskId: task.taskId, attemptId: binding.attemptId, sessionId: binding.sessionId, workspace: task.workspace, model: binding.execution.modelId, timeoutSeconds: terms.record.contract.timeoutSeconds, deadline: attempt.deadlineAt });
        journal.save({ taskId: task.taskId, attemptId: binding.attemptId, driver: "dsh", runtimeSource: "dsh", sessionId: binding.sessionId, status: "queued", deadline: attempt.deadlineAt, dsh: { hostId: binding.hostId, requestId: binding.requestId, sessionId: binding.sessionId }, updatedAt: new Date().toISOString() });
        this.fold(task.taskId, journal);
      });
      if (recheck?.verifyQuote) await recheck.verifyQuote();
      const finalSession = verified ?? await this.checkedSession(binding, task.workspace!);
      if (!same(finalSession.selectedModel, expected)) return fail("MODEL_BINDING_CHANGED", "The selection changed before prompt admission.");
      recheck?.();
      enforceModelPolicy(this.policy(), binding.execution);
      const deadline = this.store.collaboration.getAttempt(binding.attemptId)!.deadlineAt;
      const scopeInstructions = this.store.workspaceProtection.instructions(task.taskId);
      if (Date.parse(deadline) <= Date.now()) return fail("DEADLINE_EXCEEDED", "The reserved deadline elapsed before admission.");
      this.store.workspaceProtection.assertGuard(scopeGuard);
      this.store.operations.nativeBoundary(task.taskId, binding.attemptId);
      promptCalled = true;
      const result = await this.client.prompt({ hostId: binding.hostId, sessionId: binding.sessionId, requestId: binding.requestId, expectedSelection: expected,
        text: `Task ${task.taskId}; attempt ${binding.attemptId}.\n${task.objective}\n${(task.constraints ?? []).join("\n")}\n${scopeInstructions}\nRequired checks: ${JSON.stringify(task.acceptanceCommands ?? [])}\nDeadline: ${deadline}. Do not extend or auto-retry. Use bounded foreground tools only; do not create background jobs, subagents or codex_workflow requests. Resolve permissions in the native UI; do not change permission policies. Return actual changes, checks and limitations; wait for independent review.${feedback ? `\nReview feedback: ${feedback}` : ""}` });
      if (result.requestId !== binding.requestId || result.accepted !== true) throw Error("unconfirmed");
      // The upstream accepted the request, so the request itself is a real
      // observation. What it cost is not: this harness publishes no token or
      // credit amount, so every ledger row says `unavailable` with a null value
      // instead of a zero that would read as "free". A ledger fault must never
      // turn an accepted dispatch into an uncertain one, so it is contained
      // here and stays visible as a coverage gap rather than a silent success.
      try {
        // A rework is a second request against the same task, so the ledger has
        // to say which request it retries. `task` is the snapshot taken before
        // this attempt was reserved: its attempt id names the previous request,
        // and only a DSH binding can supply a request id the ledger already
        // holds. A first attempt states `null` rather than pointing at itself.
        const previous = task.attemptId ? this.store.dshBindings.get(task.attemptId) : undefined;
        recordRequestObservation(this.store.usage, {
          requestId: binding.requestId, taskId: task.taskId, attemptId: binding.attemptId,
          sessionId: binding.sessionId, executorId: "dsh", runtimeSource: "dsh",
          connectionId: binding.execution.connectionId ?? null, providerId: binding.execution.providerId ?? null,
          modelId: binding.execution.modelId ?? null, reasoningEffort: binding.execution.reasoningEffort ?? null,
          role: "worker", occurredAt: new Date().toISOString(), scopeKind: "unverified",
          retryOf: previous && previous.requestId !== binding.requestId ? previous.requestId : null,
          retryIndex: previous && previous.requestId !== binding.requestId ? (task.attempt ?? 1) : 0,
        }, "dsh", new Date());
      } catch { /* keep the accepted dispatch; the missing row shows up as unrecorded coverage */ }
      this.store.atomic(() => {
        const current = this.store.dshBindings.get(binding.attemptId)!;
        if (current.runOpen) this.store.dshBindings.update({ ...current, dispatch: "accepted", ...(result.turnId ? { turnId: result.turnId } : {}) });
      });
      return { ok: true, created: true, task: this.task(task.taskId) };
    } catch (error) {
      if (gate && !this.store.dshBindings.get(binding.attemptId)) throw error;
      const nativeRejection = promptCalled && error instanceof DeepSeekRpcError && error.admissionRejected;
      const rejected = this.store.atomic(() => {
        const current = this.store.dshBindings.get(binding.attemptId)!;
        const active = this.task(task.taskId);
        if (!current.runOpen || this.store.dshBindings.forTask(task.taskId)?.attemptId !== binding.attemptId) throw error;
        const local = !promptCalled && send ? this.localRefusal(send, binding, current, active) : undefined;
        const blockingReason = local ? "Local admission stopped before the DSH prompt. Inspect the original operation to close it."
          : nativeRejection ? "DSH rejected the request before native admission."
          : promptCalled ? "DSH dispatch outcome is unknown; observe the original request without resending."
          : "DSH model preparation did not complete; retain the original binding for inspection.";
        this.store.update(task.taskId, { state: "blocked", blockingReason });
        // A preparation with no attempt keeps its original preparing binding.
        // U5 can fence it under an explicit close. Nothing here releases the slot.
        if (local === "preparing") return "preparing" as const;
        const refused = nativeRejection || !!local;
        this.store.dshBindings.update({ ...current, dispatch: refused ? "rejected" : "uncertain", runOpen: !refused });
        if (active.attemptId === binding.attemptId && refused) {
          // Both local and bridge rejection prove non-dispatch, never a native turn ending.
          const journal = new RunJournal(this.runsDir, binding.attemptId), snapshot = local ?? journal.snapshot()!;
          journal.save({ ...snapshot, status: "blocked", stopReason: "not_dispatched", nativeStopSource: "not_dispatched", nativeStoppedAt: new Date().toISOString(), dsh: { ...snapshot.dsh!, admissionRejected: true } }); this.fold(task.taskId, journal);
        }
        return refused;
      });
      return { ok: false, created: true, task: this.task(task.taskId),
        ...(rejected === "preparing" ? { refusedBeforeAttempt: binding.attemptId } : {}),
        code: error instanceof AdmissionError ? error.code : rejected ? "DISPATCH_REJECTED" : "DISPATCH_UNCONFIRMED" };
    }
  }
  // Only the live first send can attest it has not called prompt. A historical
  // uncertain binding or a missing phase marker by itself proves nothing.
  private localRefusal(send: OperationRecord, initial: DshBinding, current: DshBinding, task: StoredTask): "preparing" | RunSnapshot | undefined {
    const owner = this.store.operations.occupant(), op = this.store.operations.get(send.operationId);
    if (owner?.operationId !== send.operationId || owner.taskId !== task.taskId || owner.executor !== "dsh" ||
        !op || op.taskId !== task.taskId || op.kind !== "send" || op.executor !== "dsh" || op.phaseVersion !== 1 ||
        op.expectedAttemptId !== null || op.expectedRevision !== null || op.dispatchEnteredAt !== undefined ||
        op.parameterDigest !== send.parameterDigest || JSON.stringify(op.binding) !== JSON.stringify(send.binding) ||
        task.state !== "queued" || task.sessionId !== initial.sessionId || task.cancelNote || task.report ||
        current.cancelRequested || current.cursor !== -1 || current.turnId !== undefined || current.terminalSeq !== undefined ||
        current.requestId !== initial.attemptId || current.sessionId !== initial.sessionId || current.hostId !== initial.hostId) return;
    // Manual plan creation and authorization also have receipts on this task.
    if (this.store.operations.forTask(task.taskId).some(other => other.operationId !== send.operationId &&
        (other.effectStartedAt || other.dispatchEnteredAt || (["send", "rework", "queue"].includes(other.kind) && other.state !== "rejected")))) return;
    const preparing = current.dispatch === "preparing" && !task.attemptId;
    if (preparing && op.state === "reserved" && op.attemptId === null && !op.effectStartedAt && !op.preparationCompletedAt) return "preparing";
    if (op.state !== "effect_started" || !op.preparationCompletedAt || !op.effectStartedAt ||
        op.attemptId !== initial.attemptId || op.resolvedBinding?.sessionId !== task.sessionId) return;
    // The guard may fail after selection returned but before beginAttempt.
    // The send already names the DSH reservation, not a task attempt.
    if (preparing && !this.store.collaboration.getAttempt(initial.attemptId)) return "preparing";
    if (current.dispatch !== "reserved" || task.attempt !== 1 || task.attemptId !== initial.attemptId) return;
    const attempt = this.store.collaboration.getAttempt(task.attemptId);
    if (attempt?.taskId !== task.taskId) return;
    const snapshot = new RunJournal(this.runsDir, task.attemptId).snapshot();
    if (snapshot?.status === "queued" && snapshot.driver === "dsh" && snapshot.runtimeSource === "dsh" &&
        snapshot.taskId === task.taskId && snapshot.attemptId === task.attemptId && snapshot.sessionId === task.sessionId && snapshot.deadline === attempt.deadlineAt &&
        snapshot.dsh?.hostId === initial.hostId && snapshot.dsh.requestId === initial.requestId &&
        snapshot.dsh.sessionId === initial.sessionId && !snapshot.dsh.terminal && !snapshot.dsh.effectiveModel &&
        task.runEvidenceDigest === runEvidenceDigestOf(snapshot)) return snapshot;
  }
  private fold(taskId: string, journal: RunJournal) {
    const snapshot = journal.snapshot()!;
    let cancellation: { requestedAt?: string; reason?: string } | undefined;
    try { cancellation = JSON.parse(fs.readFileSync(path.join(journal.dir, "cancel.json"), "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.store.updateAttempt(taskId, journal.attemptId, { runEvidenceDigest: runEvidenceDigestOf(snapshot, cancellation) });
  }
  async sync(taskId: string, limit = 100, observeOnly = false, expectedAttemptId?: string): Promise<StoredTask> {
    const binding = this.binding(taskId), task = this.task(taskId);
    if (expectedAttemptId && (task.attemptId !== expectedAttemptId || binding.attemptId !== expectedAttemptId))
      return fail("STALE_ATTEMPT", "The recovery attempt changed before observation.");
    if (!binding.runOpen || !task.attemptId) return task;
    let page;
    try { page = await this.client.events({ hostId: binding.hostId, sessionId: binding.sessionId, requestId: binding.requestId, afterSeq: binding.cursor, limit: Math.max(1, Math.min(200, limit)) }); }
    catch { return this.store.updateAttempt(taskId, binding.attemptId, { blockingReason: "The original DSH source is unavailable; execution may continue. Do not resend." }).task; }
    if (expectedAttemptId && this.task(taskId).attemptId !== expectedAttemptId) return fail("STALE_ATTEMPT", "The recovery attempt changed during observation.");
    if (!Number.isSafeInteger(page.cursor) || page.cursor < binding.cursor || !Array.isArray(page.events)) return fail("SOURCE_INVALID", "Invalid DSH event cursor.");
    let last = binding.cursor;
    for (const event of page.events) {
      if (event.requestId !== binding.requestId || !Number.isSafeInteger(event.seq) || event.seq <= last || event.seq > page.cursor) return fail("SOURCE_IDENTITY_MISMATCH", "DSH events do not belong to the original request or page order.");
      last = event.seq;
    }
    let cancelOriginal = false;
    const result = this.store.atomic(() => {
      let current = this.store.dshBindings.get(binding.attemptId)!;
      const latest = this.task(taskId);
      if (!current || latest.attemptId !== binding.attemptId || latest.sessionId !== binding.sessionId ||
          current.taskId !== taskId || current.requestId !== binding.requestId || current.sessionId !== binding.sessionId ||
          current.hostId !== binding.hostId) return fail("READ_CONFLICT", "The original DSH identity changed while observing.");
      const journal = new RunJournal(this.runsDir, binding.attemptId);
      let snapshot = journal.snapshot()!;
      if (snapshot?.taskId !== taskId || snapshot.attemptId !== binding.attemptId || snapshot.sessionId !== binding.sessionId || snapshot.driver !== "dsh") return fail("CONTRACT_INTEGRITY", "DSH run evidence belongs to another binding.");
      const reserved = this.store.collaboration.getAttempt(binding.attemptId);
      if (!reserved || reserved.taskId !== taskId || snapshot.deadline !== reserved.deadlineAt || snapshot.dsh?.hostId !== binding.hostId || snapshot.dsh.requestId !== binding.requestId) return fail("CONTRACT_INTEGRITY", "DSH evidence differs from its immutable request or deadline reservation.");
      // Another observer may have already committed this page. Return that
      // exact request's durable state without applying/cancelling it twice.
      if (current.cursor !== binding.cursor || !current.runOpen) {
        if (current.cursor >= page.cursor && current.cursor >= binding.cursor) return latest;
        return fail("READ_CONFLICT", "The original DSH attempt advanced while observing.");
      }
      // A continuation turn reuses the persisted request header instead of emitting
      // one of its own, so its configuration is only provable through the native
      // header sequence the bridge recorded when this requestId was admitted. That
      // anchor names an event that already exists in the session, and it is used
      // only when this request produced no header of its own: a native header in
      // the stream always wins, and absence of both still blocks the report.
      const bridged = page.modelEvidence;
      if (bridged && bridged.requestId === binding.requestId && (bridged.sessionId === undefined || bridged.sessionId === binding.sessionId) &&
          Number.isSafeInteger(bridged.headerSeq) && bridged.headerSeq >= 0 && bridged.headerSeq <= page.cursor &&
          typeof bridged.providerId === "string" && bridged.providerId.trim() && typeof bridged.modelId === "string" && bridged.modelId.trim() &&
          (bridged.reasoningEffort == null || typeof bridged.reasoningEffort === "string") && !snapshot.dsh?.effectiveModel && page.events.every(event => event.rawType !== "request/header")) {
        snapshot.dsh = { ...snapshot.dsh!, effectiveModel: { providerId: bridged.providerId, modelId: bridged.modelId, reasoningEffort: bridged.reasoningEffort ?? null, seq: bridged.headerSeq, requestId: binding.requestId } };
        this.store.appendTaskEvent({ taskId, attemptId: binding.attemptId, type: "native_request_observed", occurredAt: new Date().toISOString(), observedAt: new Date().toISOString(), actor: "dsh", payload: { requestId: binding.requestId, modelEvidenceSource: "bridge/persisted-request-header", nativeHeaderSeq: bridged.headerSeq, effectiveModel: snapshot.dsh.effectiveModel }, sourceRef: `${binding.attemptId}:dsh:header:${bridged.headerSeq}` });
      }
      for (const event of page.events) {
        if (current.turnId && event.turnId && current.turnId !== event.turnId) return fail("SOURCE_IDENTITY_MISMATCH", "The event belongs to a different native turn.");
        this.store.workspaceProtection.observeToolCall(taskId, binding.attemptId, event.rawType, event.data, `${binding.attemptId}:dsh:${event.seq}`);
        const data = event.data as { header?: { config?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } } } | undefined;
        const config = event.rawType === "request/header" ? data?.header?.config : undefined;
        const patch: TaskUpdate = {};
        if (event.type === "started") { patch.state = "working"; snapshot.status = "working"; if (event.turnId) current = { ...current, turnId: event.turnId }; }
        if (event.type === "waiting_input") { patch.state = "blocked"; patch.inputRequested = true; patch.blockingReason = "DSH requires user input in its native UI."; snapshot.waitingInput = true; }
        if (config && typeof config.provider === "string" && config.provider.trim() && typeof config.model === "string" && config.model.trim() && (config.reasoningEffort == null || typeof config.reasoningEffort === "string")) snapshot.dsh = { ...snapshot.dsh!, effectiveModel: { providerId: config.provider, modelId: config.model, reasoningEffort: config.reasoningEffort ?? null, seq: event.seq, requestId: event.requestId } };
        const effective = snapshot.dsh?.effectiveModel;
        // The Harness emits `request/header` for the request that opened the
        // model, not for every continuation turn, so a stopped attempt may carry
        // no model evidence at all. Absence is not proof of the selection: a
        // report is authenticated only when this request produced its own
        // header, and that header names the immutable selection.
        const effectiveBelongsToRequest = Boolean(effective && effective.requestId === binding.requestId);
        const modelMatches = effectiveBelongsToRequest && same(effective!, selection(binding.execution));
        if (effectiveBelongsToRequest && !modelMatches && snapshot.error !== "deadline") {
          patch.state = "blocked"; patch.blockingReason = MODEL_DRIFT; snapshot.error = "model_binding_drift"; snapshot.status = "blocked";
          if (!observeOnly && !current.cancelRequested) { current = { ...current, cancelRequested: true }; cancelOriginal = true; }
        }
        if (["completed", "failed", "cancelled"].includes(event.type)) {
          if ((event.rawType !== "turn/end" && !(event.type === "cancelled" && event.rawType === "agent/inbox/spliced")) || !event.timestamp || !Number.isFinite(Date.parse(event.timestamp)) || (current.turnId && event.turnId !== current.turnId)) return fail("SOURCE_IDENTITY_MISMATCH", "A terminal report is not a bound durable native stop event.");
          snapshot.nativeStoppedAt = event.timestamp; snapshot.nativeStopSource = "dsh_terminal_event"; snapshot.waitingInput = false;
          snapshot.dsh = { ...snapshot.dsh!, terminal: { seq: event.seq, type: event.type as "completed" | "failed" | "cancelled", rawType: event.rawType, at: event.timestamp, ...(event.turnId ? { turnId: event.turnId } : {}) } };
          current = { ...current, runOpen: false, terminalSeq: event.seq };
          // A stop proves the request ended. It must not replace the reason
          // we stopped it or authenticate a missing, late or unbound report.
          snapshot.status = "blocked";
          patch.inputRequested = false;
          if (snapshot.error === "model_binding_drift") {
            patch.blockingReason = MODEL_DRIFT;
          } else if (snapshot.error === "deadline") {
            patch.blockingReason = "The fixed DSH deadline elapsed. The original request has stopped.";
          } else if (current.cancelRequested || event.type === "cancelled") {
            snapshot.status = "cancelled";
            patch.blockingReason = current.cancelRequested ? "Cancellation confirmed by the original native event." : "DSH cancelled the original request.";
          } else if (event.type === "failed") {
            snapshot.status = "failed";
            patch.blockingReason = executionFailure(event.error);
          } else if (!(Date.parse(event.timestamp) <= Date.parse(reserved.deadlineAt))) {
            patch.blockingReason = "DSH did not deliver a report within the fixed deadline.";
          } else if (!modelMatches) {
            patch.blockingReason = MISSING_MODEL;
          } else if (!event.text?.trim()) {
            patch.blockingReason = "DSH completed without a delivery report.";
          } else if (snapshot.error) {
            patch.blockingReason = "DSH stopped with an unresolved execution error.";
          } else {
            snapshot.status = "needs_review";
            snapshot.text = event.text; snapshot.artifacts = []; snapshot.reportDigest = reportDigest({ status: "completed", text: event.text!, artifacts: [] });
            snapshot.reportAuthentication = { formatVersion: 2, taskId, attemptId: binding.attemptId, sessionId: binding.sessionId, runtimeSource: "dsh", reportedStatus: "completed", reportDigest: snapshot.reportDigest, authenticatedAt: new Date().toISOString(), dshProvenance: { hostId: binding.hostId, requestId: binding.requestId, eventSeq: event.seq } };
            patch.report = parseReport(event.text!); patch.artifacts = []; patch.blockingReason = null;
          }
          patch.state = snapshot.status;
        }
        if (Object.keys(patch).length) this.store.updateAttempt(taskId, binding.attemptId, patch);
        this.store.appendTaskEvent({ taskId, attemptId: binding.attemptId, type: config ? "native_request_observed" : `dsh_${event.type}`, occurredAt: event.timestamp ?? new Date().toISOString(), observedAt: new Date().toISOString(), actor: "dsh", payload: { nativeEventSeq: event.seq, requestId: binding.requestId, rawType: event.rawType ?? null, ...(event.text ? { text: event.text } : {}), ...(config ? { effectiveModel: snapshot.dsh?.effectiveModel ?? null } : {}) }, sourceRef: `${binding.attemptId}:dsh:${event.seq}` });
      }
      // The page above has already been proven to belong to this request, in
      // order and inside its cursor, so only observable tool traffic reaches the
      // ledger here. A read-only observer writes nothing: observing must not
      // create task events. `final` is true only once no further event can
      // arrive, which is what lets an unpaired call be recorded as unknown
      // rather than as a finished success.
      if (!observeOnly && page.events.length > 0) {
        const written = recordHarnessToolCalls(this.store, {
          identity: { taskId, attemptId: binding.attemptId, executorId: "dsh", role: "worker" },
          events: harnessEventLikes(page.events),
          carry: this.openToolCalls.get(binding.attemptId) ?? [],
          final: !current.runOpen,
        });
        if (written.open.length) this.openToolCalls.set(binding.attemptId, written.open);
        else this.openToolCalls.delete(binding.attemptId);
      }
      if (!observeOnly && current.runOpen && !current.cancelRequested && Date.parse(snapshot.deadline ?? "") <= Date.now()) {
        current = { ...current, cancelRequested: true }; cancelOriginal = true;
        snapshot.status = "blocked"; snapshot.error = "deadline"; journal.cancel("deadline");
        this.store.updateAttempt(taskId, binding.attemptId, { state: "blocked", blockingReason: "The fixed DSH deadline elapsed; stop remains unconfirmed." });
        this.store.appendTaskEvent({ taskId, attemptId: binding.attemptId, type: "cancel_requested", occurredAt: new Date().toISOString(), observedAt: new Date().toISOString(), actor: "supervisor", payload: { reason: "deadline" }, sourceRef: `${binding.attemptId}:deadline_cancel_requested` });
      }
      this.store.dshBindings.update({ ...current, cursor: page.cursor });
      journal.save(snapshot); this.fold(taskId, journal);
      if (hasNativeStopEvidence(snapshot)) this.store.appendTaskEvent({ taskId, attemptId: binding.attemptId, type: "native_stop_confirmed", occurredAt: snapshot.nativeStoppedAt!, observedAt: new Date().toISOString(), actor: "dsh", payload: { requestId: binding.requestId, nativeEventSeq: current.terminalSeq }, sourceRef: `${binding.attemptId}:native_stop_confirmed` });
      if (hasNativeStopEvidence(snapshot) && ["cancelled", "failed"].includes(this.task(taskId).state)) this.store.appendTaskEvent({ taskId, attemptId: binding.attemptId, type: "task_closed", occurredAt: snapshot.nativeStoppedAt!, observedAt: new Date().toISOString(), actor: "dsh", payload: { closedAs: this.task(taskId).state }, sourceRef: `${binding.attemptId}:task_closed` });
      return this.task(taskId);
    });
    if (cancelOriginal && this.binding(taskId).runOpen) { try { await this.client.cancel({ hostId: binding.hostId, sessionId: binding.sessionId, requestId: binding.requestId }); } catch { /* ownership remains until a native terminal event */ } }
    return result;
  }
  executionStatus(taskId: string) {
    const binding = this.binding(taskId), task = this.task(taskId), snapshot = task.attemptId ? new RunJournal(this.runsDir, task.attemptId).snapshot() : undefined;
    const remoteStopped = !binding.runOpen && snapshot?.dsh?.hostId === binding.hostId && snapshot.dsh.requestId === binding.requestId && hasNativeStopEvidence(snapshot);
    return { state: remoteStopped ? "stopped" : binding.cancelRequested ? "stop_unconfirmed" : snapshot?.waitingInput ? "waiting_input" : snapshot?.status ?? "unknown", remoteStopped, cancellationRequested: binding.cancelRequested, reportDigestPresent: !!snapshot?.reportDigest, observedAt: snapshot?.updatedAt, deadline: snapshot?.deadline, stopProofScope: "original_native_request" };
  }
  private requestCancellation(taskId:string,reason?:string) {
    const task=this.task(taskId),binding=this.binding(taskId);
    if (task.state === "accepted" || task.state === "cancelled") return {task,binding,send:false};
    if (!binding.runOpen) {
      // The original native request already reached its terminal event, so
      // there is nothing left to cancel: close the workflow instead. Refusing
      // here used to leave a blocked original at state "blocked" with no
      // task_closed event, which keeps the one shared capacity slot for good
      // (F-CAP-2). The stop proof still has to exist; only then is the close
      // recorded and the slot released.
      const closed = this.closeStoppedOriginal(taskId, reason);
      return {task:closed,binding,send:false};
    }
    this.store.dshBindings.update({ ...binding, cancelRequested: true });
    this.store.update(taskId, { cancelNote: reason ?? "Cancellation requested", state: "cancelled" });
    if (task.attemptId) { const journal = new RunJournal(this.runsDir, task.attemptId); journal.cancel("operator"); this.fold(taskId, journal); }
    return {task,binding,send:true};
  }
  /** Close an original workflow whose native request already stopped unverified. */
  private closeStoppedOriginal(taskId:string,reason?:string) {
    const task=this.task(taskId),attemptId=task.attemptId;
    if (!attemptId) return task;
    const snapshot = new RunJournal(this.runsDir, attemptId).snapshot();
    if (!hasNativeStopEvidence(snapshot)) return task;
    this.store.update(taskId, { cancelNote: reason ?? "Cancellation requested", state: "cancelled" });
    const journal = new RunJournal(this.runsDir, attemptId); journal.cancel("operator"); this.fold(taskId, journal);
    const events = this.store.listTaskEvents(taskId, { limit: 500 }).events;
    if (!events.some(event => event.type === "task_closed" && event.attemptId === attemptId)) {
      this.store.appendTaskEvent({ taskId, attemptId, type: "task_closed", occurredAt: snapshot?.nativeStoppedAt ?? new Date().toISOString(), observedAt: new Date().toISOString(), actor: "operator", payload: { closedAs: "cancelled", closure: "stopped_without_report", reason: reason ?? null }, sourceRef: `${attemptId}:task_closed` });
    }
    return this.task(taskId);
  }
  cancelCurrent(input:{taskId:string;expectedRevision:string;expectedAttemptId:string;reason?:string}) {
    if(!input.expectedRevision||!input.expectedAttemptId||(input.reason!==undefined&&(typeof input.reason!=="string"||input.reason.length>500)))return fail("INVALID_OPERATION","A current revision, attempt and bounded reason are required.");
    const request=this.store.atomic(()=>{
      const task=this.task(input.taskId);
      if(task.attemptId!==input.expectedAttemptId)return fail("STALE_ATTEMPT","The task has moved to another attempt.");
      if(task.revision!==input.expectedRevision)return fail("STALE_REVISION","The task changed; refresh before requesting cancellation.");
      return this.requestCancellation(input.taskId,input.reason);
    });
    return this.finishCancellation(request);
  }
  async cancel(taskId: string, reason?: string) {
    return this.finishCancellation(this.store.atomic(()=>this.requestCancellation(taskId,reason)));
  }
  private async finishCancellation(request:ReturnType<DshTaskCoordinator["requestCancellation"]>) {
    const {task,binding}=request,taskId=task.taskId;
    if(!request.send)return {ok:true,task,...this.executionStatus(taskId)};
    try { await this.client.cancel({ hostId: binding.hostId, sessionId: binding.sessionId, requestId: binding.requestId }); } catch { /* original native work stays owned */ }
    return { ok: true, task: this.task(taskId), ...this.executionStatus(taskId) };
  }
  async continue(input: { taskId: string; feedback: string; model?: string; timeoutSeconds?: number; acceptanceCommands?: string[] } & OperationOptions, gate?: import("./auto-rework.js").ReworkGate) {
    input = structuredClone(input);
    const { operationId, expectedRevision, expectedAttemptId, ...parameters } = input;
    if (!operationId && !this.store.operations.compatibilityOperation("rework", input.taskId, parameters)) await this.sync(input.taskId);
    return this.store.operations.run("rework", input.taskId, "dsh", parameters, { operationId, expectedRevision, expectedAttemptId },
      this.store.dshBindings.forTask(input.taskId), operation => this.continueAdmitted(input, operation, gate));
  }
  private async continueAdmitted(input: { taskId: string; feedback: string; model?: string; timeoutSeconds?: number; acceptanceCommands?: string[] }, operation: OperationRecord, gate?: import("./auto-rework.js").ReworkGate) {
    if (!input.feedback.trim() || input.feedback.length > 20000) return fail("INVALID_FEEDBACK", "Provide bounded, concrete review feedback.");
    const task = await this.sync(input.taskId), previous = this.binding(input.taskId);
    this.store.operations.assertTaskVersion(operation);
    const contract = this.store.getContract(task.taskId);
    if (previous.runOpen || !this.executionStatus(task.taskId).remoteStopped) return fail("STOP_UNCONFIRMED", "The original native request has not been confirmed stopped.");
    if (["accepted", "cancelled"].includes(task.state) || contract.state !== "found") return fail("TASK_CLOSED", "Closed or unbound tasks cannot be reworked.");
    if ((task.attempt ?? 0) >= Math.min(contract.record.effectiveMaxAttempts, this.policy().maxAttempts)) return fail("ATTEMPT_LIMIT", "The immutable attempt budget is exhausted.");
    if (input.model !== undefined || input.timeoutSeconds !== undefined || input.acceptanceCommands !== undefined) return fail("TASK_CONFLICT", "Rework cannot change the immutable execution terms.");
    const scopeGuard = this.store.workspaceProtection.guard(task.taskId);
    const current = await this.checkedSession(previous, task.workspace!);
    if (!same(current.selectedModel, selection(previous.execution))) return fail("MODEL_BINDING_CHANGED", "The original session model changed; rework did not change it back.");
    this.store.operations.assertTaskVersion(operation);
    const binding = { ...previous, attemptId: RunJournal.newId(), requestId: "", cursor: -1, runOpen: true, cancelRequested: false, dispatch: "preparing" as const, turnId: undefined, terminalSeq: undefined }; binding.requestId = binding.attemptId;
    // A permission can be withdrawn until the attempt and its debit commit together.
    if (!gate) this.store.atomic(() => { if (this.task(task.taskId).revision !== task.revision) return fail("READ_CONFLICT", "The task changed during rework preparation."); this.store.dshBindings.reserve(binding); });
    return this.dispatch(binding, input.feedback, undefined, scopeGuard, gate);
  }
  async accept(taskId: string, note: string, evidence: string[], artifactPaths: string[] = []) {
    let task = await this.sync(taskId); const binding = this.binding(taskId), state = this.executionStatus(taskId);
    if (task.state === "accepted") return task;
    if (!state.remoteStopped || task.state !== "needs_review" || !state.reportDigestPresent || !task.report?.rawText.trim() || !note.trim() || !evidence.length || evidence.some(item => !item.trim()) || artifactPaths.length) return fail("REVIEW_REQUIRED", "Independent evidence for the stopped, authenticated current DSH report is required; artifact binding is not enabled here.");
    const scopeCheck = this.store.workspaceProtection.review(taskId, binding.attemptId);
    if (scopeCheck.status !== "passed") return fail(scopeCheck.status === "checker_error" ? "SCOPE_CHECKER_ERROR" : "SCOPE_VIOLATION", "The original workspace scope and protected user changes did not pass.");
    task = this.task(taskId);
    const projection = readTaskProjection({ store: this.store, runsDir: this.runsDir }, taskId);
    if (!projection.ok || projection.row.revision !== task.revision || projection.projection.facts?.report.state !== "authenticated") return fail("CONTRACT_INTEGRITY", "The current DSH report and revision could not be independently bound.");
    return this.store.atomic(() => {
      if (this.task(taskId).revision !== task.revision) return fail("READ_CONFLICT", "The task changed during review.");
      const accepted = this.store.acceptAttempt(taskId, binding.attemptId, { state: "accepted", reviewNote: note, reviewedAt: new Date().toISOString(), evidence }, { type: "task_closed", occurredAt: new Date().toISOString(), actor: "codex", payload: { closedAs: "accepted", reviewChannel: "coordinator_independent" }, sourceRef: `${binding.attemptId}:task_closed` }, { expectedStates: ["needs_review"] });
      if (!accepted.applied) return fail("READ_CONFLICT", "The current attempt changed during review.");
      return accepted.task;
    });
  }
}
