import fs from "node:fs";
import os from "node:os";
import { assertDispatchConfiguration, ensureWorkspace, listModels, workerRegistration } from "./workspace-manager.js";
import { readDesktopSession } from "./desktop-runtime.js";
import { readWorkspaceWorkers } from "./workspace-workers.js";
import path from "node:path";
import crypto from "node:crypto";
import type { Config } from "./config.js";
import { TaskStore, type StoredTask, type TaskReport, type TaskState, type TaskUpdate } from "./task-store.js";
import { WorkBuddyClient, messageText } from "./workbuddy-client.js";
import { RunJournal, runsDirectory, hasNativeStopEvidence, type RunSnapshot } from "./run-journal.js";
import { readServiceRegistration } from "./persistent-service.js";
import { sameWorkspacePath } from "./native-process.js";
import { PersistentDesktopService, reconcileReportedAttempt, registeredServiceConfig } from "./persistent-service.js";
import { NativeDesktopRpcTrigger } from "./native-desktop-trigger.js";
import { verifyValidationEvidence } from "./worker-result.js";
import { runEvidenceDigestOf } from "./run-evidence.js";
export { runEvidenceDigestOf } from "./run-evidence.js";
import { validateSupportedTaskContract, contractExecution, validateTaskScope, type TaskContractScope } from "./task-contract.js";
import { AdmissionError, defaultModelPolicy, enforceModelPolicy, type ModelObservation } from "./collaboration.js";
import { admitCommandSpecs, admitContractCommandChecks, commandSpecAdmissionMessage } from "./command-spec.js";

import type { OperationOptions, OperationRecord, SendReservation, SendRecheck } from "./operation-admission.js";
import type { WorkspaceDispatchGuard } from "./workspace-protection.js";

/**
 * A journal is bound to one project path. Windows records the same directory in
 * several spellings, so compare normalized forms and never treat a different
 * project as the same attempt.
 */
function sameProjectPath(left: string, right: string): boolean {
  // Windows paths are case-insensitive; POSIX paths are not, so the shared
  // comparator only folds case on win32.
  return sameWorkspacePath(left, right);
}

export interface SendTaskInput extends OperationOptions {
  taskId?: string; objective: string; workspace?: string; constraints?: string[]; acceptanceCommands?: string[];
  timeoutSeconds?: number; sessionId?: string; model?: string; sessionMode?: "existing" | "new";
  contract?: unknown;
  scope?: TaskContractScope;
}

async function observeSelectedModel(config: Config, sessionId: string, model: string): Promise<ModelObservation> {
  const result = await listModels(config, sessionId) as unknown as { models?: Array<{ id: string; credits?: unknown }>; currentModel?: string; sessionId?: string };
  const entry = result.models?.find(candidate => candidate.id === model);
  if (!entry || result.sessionId !== sessionId || result.currentModel !== model) throw new AdmissionError("MODEL_UNVERIFIED", "The selected native session, model catalog entry could not be verified.");
  return { sessionId, modelId: entry.id, selectedModel: result.currentModel, credits: typeof entry.credits === "string" ? entry.credits : null, observedAt: new Date().toISOString(), level: "selected" };
}
/** A bounded, non-secret cause label for an operator-facing blocked reason. */
export function failureCause(error: unknown): string | null {
  if (error instanceof AdmissionError) return error.code;
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,40}$/.test(code) ? code : null;
}
/**
 * The attempt journal is read through this narrow seam so failure injection in
 * tests never has to patch the global file system.
 */
export interface JournalFiles {
  statSync(file: string): { isDirectory(): boolean };
  readdirSync(file: string): string[];
  readFileSync(file: string, encoding: "utf8"): string;
}

/** Only a missing path proves that a journal was never created; every other error is unproven. */
function journalErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

export class TaskCoordinator {
  constructor(private readonly config: Config, readonly store: TaskStore, private readonly client: WorkBuddyClient,
    private readonly resolveWorkspace: (config: Config, input: { workspace: string; sessionId?: string; title?: string; model?: string; workerKey?: string; admissionTaskId?: string; admissionOperationId?: string }) => Promise<{ workspace: string; sessionId: string }> = ensureWorkspace,
    private readonly observeModel: (config: Config, sessionId: string, model: string) => Promise<ModelObservation> = observeSelectedModel,
    private readonly journalFiles: JournalFiles = fs) {}
  modelPolicy() { return this.store.collaboration.currentPolicy(defaultModelPolicy(this.config.maxTaskAttempts ?? 3)); }
  /**
   * Read-only native evidence for one reserved preparation identity. It never
   * creates, wakes or messages a session: an operator asking about an interrupted
   * preparation must be able to learn what exists without starting anything.
   */
  preparationEvidence(sessionId: string) {
    const evidence = readDesktopSession(this.config.workbuddyConfigDir, sessionId);
    return { state: evidence.state, sessionId, workspace: evidence.cwd ?? null, ...(evidence.reason ? { reason: evidence.reason } : {}) };
  }
  private requireDesktop(): void {
    if (!["desktop-acp", "desktop-queue"].includes(this.config.backend)) throw new Error("Desktop supervision requires WORKBUDDY_BACKEND=desktop-queue or desktop-acp. CLI and hidden gateway execution do not prove execution in your WorkBuddy desktop conversation.");
  }
  async send(input: SendTaskInput, recheck?: SendRecheck, onReserved?: SendReservation) {
    this.requireDesktop();
    input = structuredClone(input);
    const contractId = (input.contract as { taskId?: string } | undefined)?.taskId;
    const taskId = input.taskId ?? contractId ?? (input.operationId ? `codex-${crypto.createHash("sha256").update(input.operationId).digest("hex").slice(0, 32)}` : undefined);
    if (!taskId) throw new AdmissionError("OPERATION_REQUIRED", "Provide a stable taskId or operationId before dispatch.");
    // Historical same-task replay is a pure read, even when another workflow owns capacity.
    if (!input.operationId && this.store.get(taskId) && !this.store.operations.originalBinding(taskId)) return this.sendAdmitted({ ...input, taskId });
    const { operationId, expectedRevision, expectedAttemptId, ...terms } = input;
    // Defaults belong to the original operation, not to the process serving its replay.
    const original = this.store.operations.originalBinding(taskId) as { timeoutSeconds?: number } | null;
    const parameters = { ...terms, taskId, workspace: input.workspace ? path.resolve(input.workspace) : undefined, sessionMode: input.sessionMode ?? "existing", timeoutSeconds: input.timeoutSeconds ?? original?.timeoutSeconds ?? this.config.taskTimeoutSeconds ?? 1800 };
    return this.store.operations.run("send", taskId, "workbuddy", parameters, { operationId, expectedRevision, expectedAttemptId },
      { backend: this.config.backend, sessionId: input.sessionId ?? null, contract: input.contract ?? null, model: input.model ?? null, maxAttempts: this.config.maxTaskAttempts ?? 3, timeoutSeconds: input.timeoutSeconds ?? this.config.taskTimeoutSeconds ?? 1800 }, operation => this.sendAdmitted({ ...input, taskId }, operation, recheck), onReserved);
  }
  private async prepareWorkspace(operation: OperationRecord | undefined, input: { workspace: string; sessionId?: string; title?: string; model: string; workerKey?: string }, scopeGuard: WorkspaceDispatchGuard) {
    if (!operation) throw new AdmissionError("OPERATION_REQUIRED", "Only the admitted send operation may prepare its native route.");
    this.store.workspaceProtection.assertGuard(scopeGuard);
    // An existing session is already the route; a worker key only creates a new route.
    if (input.sessionId) input = { ...input, workerKey: undefined };
    // Check the registration before crossing the conservative native boundary.
    // ensureWorkspace checks again: if it changes between checks the outcome stays
    // unknown, since an adapter failure after the boundary is not proof of no effect.
    workerRegistration(this.config);
    this.store.operations.reservePreparation(operation.operationId, { taskId: operation.taskId, workspace: input.workspace, sessionId: input.sessionId ?? null, model: input.model, workerKey: input.workerKey ?? null, title: input.title ?? null });
    this.store.operations.nativeBoundary(operation.taskId);
    const result = await this.resolveWorkspace(this.config, { ...input, admissionTaskId: operation.taskId, admissionOperationId: operation.operationId });
    this.store.operations.preparationReturned(operation.operationId);
    if (fs.realpathSync.native(result.workspace) !== scopeGuard.inventory.root) throw new AdmissionError("SCOPE_WORKSPACE_CHANGED", "Native preparation returned a different workspace.");
    this.store.workspaceProtection.assertGuard(scopeGuard);
    return result;
  }
  /**
   * Every commanded acceptance check is validated as an exact JSON CommandSpec
   * before native preparation or capacity reservation, so an unrunnable check
   * can never be dispatched and later be reported as an unverifiable "unknown".
   * Legacy free text stays readable on stored rows; it is never accepted here.
   */
  private admitCommandChecks(definitions: string[] | undefined, workspaceRoot: string | null, field: string): void {
    const rejection = admitCommandSpecs(definitions, { workspaceRoot, field });
    if (rejection) throw new AdmissionError(rejection.code, commandSpecAdmissionMessage(rejection));
  }
  private admitContractChecks(checks: readonly { kind: unknown; definition: unknown }[], workspaceRoot: string | null): void {
    const rejection = admitContractCommandChecks(checks, workspaceRoot);
    if (rejection) throw new AdmissionError(rejection.code, commandSpecAdmissionMessage(rejection));
  }
  private async sendAdmitted(input: SendTaskInput, operation?: OperationRecord, recheck?: SendRecheck) {
    this.requireDesktop();
    // Routing into a named native session needs the persistent service that owns it,
    // and that service must read the same WorkBuddy history this process reads. A
    // registration pointing at another task database or another profile directory is a
    // fixable configuration mistake: report it here, before any native boundary, and
    // never fall through to a queued task that can never be prepared.
    if (this.config.backend === "desktop-queue" && input.sessionId) assertDispatchConfiguration(this.config, input.sessionId);
    if (input.contract !== undefined) return this.sendWithContract(input, operation, recheck);
    const checkedScope = input.scope === undefined ? null : validateTaskScope(input.scope);
    if (checkedScope && !checkedScope.ok) throw new AdmissionError("INVALID_CONTRACT", `${checkedScope.rejection.code}: ${checkedScope.rejection.field}`);
    const declaredScope = checkedScope?.ok ? checkedScope.scope : undefined;
    const taskId = input.taskId ?? `codex-${crypto.randomUUID()}`;
    // Hash the caller's initial contract before automatic workspace/session routing.
    const submissionHash = crypto.createHash("sha256").update(JSON.stringify({
      objective: input.objective, workspace: input.workspace ? path.resolve(input.workspace) : null,
      sessionId: input.sessionId ?? null, constraints: input.constraints ?? [], acceptanceCommands: input.acceptanceCommands ?? [],
      model: input.model ?? null, sessionMode: input.sessionMode ?? "existing", timeoutSeconds: input.timeoutSeconds ?? this.config.taskTimeoutSeconds ?? 1800,
      ...(declaredScope ? { scope: declaredScope } : {}),
    })).digest("hex");
    const reuse = (previous: StoredTask) => {
      // Legacy rows have no original fingerprint: reject observable conflicts,
      // never invent a contract from the mutable current rework attempt.
      const conflict = previous.submissionHash ? previous.submissionHash !== submissionHash :
        previous.objective !== input.objective ||
        (input.workspace !== undefined && path.resolve(input.workspace) !== (previous.workspace ? path.resolve(previous.workspace) : undefined)) ||
        (input.sessionId !== undefined && input.sessionId !== previous.sessionId) ||
        (input.constraints !== undefined && JSON.stringify(input.constraints) !== JSON.stringify(previous.constraints ?? []));
      if (conflict) throw new Error("Task ID conflicts with its original submission; inspect the existing task with get/wait and use continue after verified stop for corrections. Do not change keys to bypass unresolved work.");
      return { ok: true, created: false, task: previous, message: "Task already exists; no second prompt was dispatched. Use get/wait or continue after review." };
    };
    const previous = this.store.get(taskId);
    if (previous) return reuse(previous);
    if (!input.model?.trim()) throw new AdmissionError("MODEL_SELECTION_REQUIRED", "Choose and authorize an exact model before a new task can prepare or dispatch.");
    if (input.workspace && (!path.isAbsolute(input.workspace) || !fs.statSync(input.workspace).isDirectory())) throw new Error("workspace must be an existing absolute directory");
    this.admitCommandChecks(input.acceptanceCommands, input.workspace ?? null, "acceptanceCommands");
    let scopeGuard: WorkspaceDispatchGuard | undefined;
    const protectLegacy = (workspace: string) => {
      recheck?.();
      this.store.workspaceProtection.create(taskId, workspace, submissionHash, declaredScope ?? { allowedChanges: [], permittedMetadata: [] }, runsDirectory(this.config), declaredScope ? "scoped_submission" : "legacy_read_only");
      scopeGuard ??= this.store.workspaceProtection.guard(taskId);
    };
    if (this.config.backend === "desktop-queue"&&input.sessionMode!=='new') {
      const registration = readServiceRegistration(this.config.serviceConfigFile ?? path.join(path.dirname(this.config.dbFile), "persistent-service.json"));
      if (registration && path.resolve(registration.dbFile) === path.resolve(this.config.dbFile)) {
        if(!input.workspace&&!input.sessionId&&new Set(readWorkspaceWorkers(this.config,registration).filter(worker=>worker.selected).map(worker=>worker.workspace)).size>1)throw new Error("Several project workspaces are registered; provide workspace or sessionId instead of silently using the legacy default");
        const workspace=input.workspace??(input.sessionId?readDesktopSession(this.config.workbuddyConfigDir,input.sessionId).cwd:registration.workspace);
        if(!workspace)throw new Error("Cannot determine the chosen native session workspace");
        // The routed workspace is now known: containment is checked before the
        // task row, the scope row or any native preparation exists.
        this.admitCommandChecks(input.acceptanceCommands, workspace, "acceptanceCommands");
        protectLegacy(workspace);
        const selected=await this.prepareWorkspace(operation,{workspace,sessionId:input.sessionId,model:input.model},scopeGuard!);
        input={...input,workspace:selected.workspace,sessionId:selected.sessionId};
      } else if(input.workspace&&!input.sessionId) {
        protectLegacy(input.workspace);
        const selected=await this.prepareWorkspace(operation,{workspace:input.workspace,model:input.model},scopeGuard!);
        input={...input,workspace:selected.workspace,sessionId:selected.sessionId};
      }
    }
    if (!scopeGuard) protectLegacy(input.workspace ?? "");
    recheck?.();
    const initial = this.store.createOrGet({ taskId, submissionHash, messageId: `pending-${taskId}`, objective: input.objective, workspace: input.workspace, constraints: input.constraints, acceptanceCommands: input.acceptanceCommands, state: "queued", sessionId: input.sessionId });
    if (!initial.created) return reuse(initial.task);
    return this.dispatch(initial.task, `${buildTaskPrompt({ ...input, taskId, timeoutSeconds: input.timeoutSeconds ?? this.config.taskTimeoutSeconds ?? 1800 })}\n${declaredScope ? `Immutable file scope: ${JSON.stringify(declaredScope)}` : "No structured file scope was declared: this submission is read-only. Do not create, modify or delete workspace files. If the objective needs file changes, report that the caller must declare a structured scope first; prose never grants a write scope."}`, { ...input, scopeGuard }, undefined, recheck);
  }
  private async sendWithContract(input: SendTaskInput, operation?: OperationRecord, recheck?: SendRecheck) {
    if (this.config.backend !== "desktop-queue") throw new AdmissionError("EXECUTOR_CAPABILITY_MISSING", "Contract dispatch requires the verified desktop-queue adapter.");
    const validated = validateSupportedTaskContract(input.contract);
    if (!validated.ok) throw new AdmissionError("INVALID_CONTRACT", `${validated.rejection.code}: ${validated.rejection.field}`);
    const { contract, contractHash } = validated;
    const execution = contractExecution(contract);
    if ((input.taskId !== undefined && input.taskId !== contract.taskId) || input.objective !== contract.objective ||
        (input.model !== undefined && input.model !== execution.modelId) || (input.timeoutSeconds !== undefined && input.timeoutSeconds !== contract.timeoutSeconds) ||
        input.constraints !== undefined || input.acceptanceCommands !== undefined || input.scope !== undefined || input.sessionMode === "new") throw new AdmissionError("TASK_CONFLICT", "Legacy overrides cannot change contract terms.");
    const previous = this.store.get(contract.taskId);
    if (previous) {
      const saved = this.store.getContract(contract.taskId);
      if (saved.state !== "found" || saved.record.contractHash !== contractHash || (input.sessionId !== undefined && previous.sessionId !== input.sessionId)) throw new AdmissionError("TASK_CONFLICT", "The task already has different or unavailable contract terms.");
      return { ok: true, created: false, task: previous, message: "The original task is retained; no model preparation or dispatch was repeated." };
    }
    const policy = this.modelPolicy();
    const admission = this.store.collaboration.prepare(contract, contractHash, policy);
    if (input.workspace !== undefined && fs.realpathSync.native(input.workspace) !== admission.workspace.realPath) throw new AdmissionError("WORKSPACE_CONFLICT", "The supplied directory differs from the registered project.");
    const commands = contract.requiredChecks.filter(check => check.kind === "command").map(check => check.definition);
    this.admitContractChecks(contract.requiredChecks, admission.workspace.realPath);
    recheck?.();
    const constraints = [`Allowed changes: ${JSON.stringify(contract.scope.allowedChanges)}`, `Permitted metadata: ${JSON.stringify(contract.scope.permittedMetadata)}`];
    this.store.workspaceProtection.create(contract.taskId, admission.workspace.realPath, contractHash, contract.scope, runsDirectory(this.config));
    const scopeGuard = this.store.workspaceProtection.guard(contract.taskId);
    const initial = this.store.createTaskWithContract({ taskId: contract.taskId, messageId: `pending-${contract.taskId}`, objective: contract.objective,
      workspace: admission.workspace.realPath, constraints, acceptanceCommands: commands, sessionId: input.sessionId, state: "queued", submissionHash: contractHash },
    contract, { maxAttempts: policy.maxAttempts }, policy);
    if (initial.status === "existing_same") return { ok: true, created: false, task: initial.task };
    if (initial.status !== "created") throw new AdmissionError("TASK_CONFLICT", "The task could not be created with these immutable terms.");
    // The winning creator persists its terms BEFORE model preparation. A crash
    // or unknown preparation result never permits a replay to prepare again.
    try {
      if (recheck?.verifyQuote) await recheck.verifyQuote();
      recheck?.();
      const selected = await this.prepareWorkspace(operation, { workspace: admission.workspace.realPath, sessionId: input.sessionId, title: contract.title, model: execution.modelId, workerKey: contract.taskId }, scopeGuard);
      if (fs.realpathSync.native(selected.workspace) !== admission.workspace.realPath) throw new AdmissionError("WORKSPACE_CONFLICT", "Native routing returned a different project.");
      this.store.update(contract.taskId, { sessionId: selected.sessionId });
      recheck?.();
      if (recheck?.verifyQuote) await recheck.verifyQuote();
      const modelObservation = await this.observeModel(this.config, selected.sessionId, execution.modelId);
      recheck?.verifyRate?.(typeof modelObservation.credits === "string", modelObservation.credits);
      const task = this.requireTask(contract.taskId);
      return await this.dispatch(task, buildTaskPrompt({ taskId: task.taskId, objective: task.objective, workspace: task.workspace, constraints, acceptanceCommands: commands, timeoutSeconds: contract.timeoutSeconds }),
        { sessionId: selected.sessionId, model: execution.modelId, timeoutSeconds: contract.timeoutSeconds, acceptanceCommands: commands, modelObservation, scopeGuard }, undefined, recheck);
    } catch (error) {
      // Opt-in diagnostics land in the OS temporary directory: a fixed path from
      // one developer's machine has no meaning on another one, and the release
      // packager refuses to ship such a path.
      if (process.env.WORKBUDDY_WORKBENCH_DIAGNOSTICS === "1") { try { fs.appendFileSync(path.join(os.tmpdir(), "workbuddy-workbench-send-error.log"), new Date().toISOString() + " " + String((error as Error)?.stack ?? error) + "\n"); } catch { /* diagnostics only */ } }
      const task = this.requireTask(contract.taskId);
      // The operator needs a bounded cause, not just "failed": without it the
      // only evidence is an unknown outcome and no one can tell what to fix.
      const cause = failureCause(error);
      const reason = `Contract preparation failed${cause ? ` (${cause})` : ""}; this workflow never reached a native attempt.`;
      // The row keeps its blocked state for the operator and stays replayable. A
      // preparation that failed *before* crossing the native boundary must not hold
      // the shared slot forever, so its closure evidence is recorded here (state
      // untouched). An unresolved preparation may already own a native session, and
      // closing it would hide that — it stays open until an operator resolves it.
      this.store.update(task.taskId, { state: "blocked", blockingReason: reason });
      if (!task.attemptId && !this.store.operations.unresolvedForTask(task.taskId)) {
        try { this.store.operations.closePreparationFailure(task.taskId, reason); } catch { /* the reason above already records the failure */ }
      }
      throw error;
    }
  }

  private async dispatch(task: StoredTask, prompt: string, input: { timeoutSeconds?: number; sessionId?: string; model?: string; sessionMode?: "existing" | "new"; acceptanceCommands?: string[]; modelObservation?: ModelObservation; scopeGuard?: WorkspaceDispatchGuard }, gate?: import("./auto-rework.js").ReworkGate, recheck?: SendRecheck) {
    // A rework dispatches without preparing a workspace, so this is the last place a
    // configuration mistake can still be refused before an attempt exists. The check
    // pairs the registration, this process's WorkBuddy directory and the session's
    // native registration; inside the try below the same failure would be folded into a
    // blocked attempt whose reservation already reached the native adapter.
    if (this.config.backend === "desktop-queue" && task.sessionId) assertDispatchConfiguration(this.config, task.sessionId);
    const scopeGuard = input.scopeGuard ?? this.store.workspaceProtection.guard(task.taskId);
    this.store.workspaceProtection.assertGuard(scopeGuard);
    prompt = `${prompt}\n${this.store.workspaceProtection.instructions(task.taskId)}`;
    const attemptId = RunJournal.newId();
    if (gate) await gate.recheck();
    // The last asynchronous model read may outlive the stage inputs.
    // Refuse before reserving an attempt or entering the queue adapter.
    recheck?.();
    this.store.atomic(() => {
      gate?.consume(attemptId);
      this.store.beginAttempt(task.taskId, { expectedRevision: task.revision ?? null, expectedAttemptId: task.attemptId ?? null, attemptId, messageId: attemptId, sessionId: input.sessionId, acceptanceCommands: input.acceptanceCommands, modelObservation: input.modelObservation });
      this.store.workspaceProtection.bindAttempt(task.taskId, attemptId, scopeGuard);
    });
    const reserved = this.store.collaboration.getAttempt(attemptId);
    // A reservation is not execution provenance. The actual worker supplies it.
    this.store.updateAttempt(task.taskId, attemptId, { runtimeSource: null });
    try {
      if(this.config.backend==='desktop-queue'&&input.sessionMode==='new')throw new Error("Use workspace or ensure_workspace for native project routing; sessionMode:new is not supported by the queue");
      this.store.operations.nativeBoundary(task.taskId, attemptId);
      this.store.workspaceProtection.assertGuard(scopeGuard);
      await this.client.sendMessage(prompt, task.workspace, input.timeoutSeconds, input.sessionId ?? task.sessionId, { taskId: task.taskId, attemptId, model: input.model, sessionMode: input.sessionMode, deadline: reserved?.deadlineAt });
      // T2-R1 round 3: the queue writes the attempt's state.json during
      // dispatch, so the row must not be persisted BEHIND its own run file —
      // otherwise a plain read of a freshly dispatched task would refuse the
      // file's (dispatch-stage or later) facts against a revision persisted
      // before they existed. Fold the just-written snapshot's evidence into
      // the row now; the folded queued digest carries stopped:false, so it
      // can never suppress the new round's native_stop_confirmed.
      const dispatched = this.store.get(task.taskId);
      if (dispatched) return { ok: true, created: true, task: this.recordRunEvidence(dispatched), next: "Use bounded workbuddy_wait calls. Stop on errors, permission waits or deadline; do not redispatch or ask the worker to debug the gateway. Inspect artifacts and accept only with independent evidence." };
      throw new Error("The reserved task disappeared during dispatch.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const journal = new RunJournal(runsDirectory(this.config), attemptId);
      journal.save({ ...journal.snapshot(), attemptId, taskId: task.taskId, status: "blocked", sessionId: input.sessionId ?? task.sessionId, error: message, updatedAt: new Date().toISOString() });
      journal.append("result", `TASK_STATUS: blocked\n${message}`, { status: "blocked", blockedReason: message, sessionId: input.sessionId ?? task.sessionId });
      const result = this.store.updateAttempt(task.taskId, attemptId, { state: "blocked", blockingReason: message });
      return { ok: false, task: result.task, error: message };
    }
  }
  async sync(taskId: string, limit = 100, expectedAttemptId?: string, observeOnly = false): Promise<StoredTask> {
    const task = this.requireTask(taskId);
    if (expectedAttemptId && task.attemptId !== expectedAttemptId) throw new AdmissionError("STALE_ATTEMPT", "The recovery attempt changed before observation.");
    // Background WorkBuddy readers share the ledger with Harness. Only the
    // DSH adapter can advance a bound request using its native event cursor.
    if (task.runtimeSource === "dsh" || (task.attemptId && this.store.dshBindings.get(task.attemptId))) return task;
    if (this.store.recoveries.closure(taskId)) return task;
    // Terminal business states keep their protection (no re-dispatch, no new
    // business-state writes — updateAttempt/preserveTerminal still guard
    // that), but T2-R3: real evidence for the same attempt that arrives after
    // a cancel/accept must still be collected, mirrored, and its consumption
    // position persisted. Skipping the cursor advance left a terminal task
    // re-reading the same first page forever, so later journal events (the
    // worker's cancelled report, the native stop proof) were never delivered
    // and the task never closed.
    const terminal = task.state === "accepted" || task.state === "cancelled";
    // Historical closed tasks can retain their durable report/messages after
    // their run directory was removed. Do not turn reading that history into
    // an attempt to consume a nonexistent journal. Later evidence is still
    // collected whenever a snapshot exists for the same attempt.
    if (terminal && (!task.attemptId || !/^run-[a-f0-9-]{36}$/.test(task.attemptId) || !this.client.runSnapshot(task.attemptId))) return task;
    const messages = await this.client.messages({ afterMessageId: task.lastMessageId, limit, ...(observeOnly ? { observeOnly } : {}) });
    if (expectedAttemptId && this.requireTask(taskId).attemptId !== expectedAttemptId) throw new AdmissionError("STALE_ATTEMPT", "The recovery attempt changed during observation.");
    if (!messages.length) {
      // Nothing new on the wire; still reconcile run-file evidence (a stop
      // proof may have appeared without any message) and, for terminal tasks
      // whose evidence is complete, close the task exactly once.
      const evidenced = this.recordRunEvidence(task);
      // F-CAP-3: closure is attempted on every sync, not only for tasks that
      // already look terminal — a blocked attempt that was cancelled and whose
      // native stop is proven only becomes terminal here.
      return this.closeTerminalTask(this.convergeRecordedOutcome(evidenced));
    }
    this.store.addMessages(taskId, messages);
    // Mirror per-attempt journal events into the persistent task event stream.
    // Dedup is by attempt+type+journal seq, so replaying the same native event
    // never produces a second logical event. This mirrors only; it fabricates
    // no events for gaps and writes nothing on plain reads without messages.
    const journalEvents = messages
      .filter((message) => {
        const meta = message.metadata ?? {};
        return typeof meta.eventSeq === "number" && typeof meta.type === "string" &&
          (!task.attemptId || !meta.attemptId || meta.attemptId === task.attemptId);
      })
      .map((message) => {
        const meta = message.metadata ?? {};
        // T2-R2: each journal event carries the text of the message that
        // reported it, so mirrored payloads never borrow another message's
        // content (a batch may hold the permission request AND the report).
        return { seq: Number(meta.eventSeq), type: String(meta.type), createdAt: message.created_at ?? new Date(0).toISOString(), metadata: meta, contentText: messageText(message) };
      });
    if (journalEvents.length && task.attemptId) {
      // T2-R2: preserve the source message content when the journal metadata
      // carries no text of its own (e.g. synthetic permission requests).
      this.store.mirrorJournalEvents(taskId, journalEvents, {
        attemptId: task.attemptId,
        actor: "workbuddy",
        contentText: messages.map((message) => messageText(message)).find((text) => text.trim()) ?? undefined,
      });
    }
    if (terminal) {
      // Same-attempt evidence after the terminal decision: mirror only. No
      // business-state patch is applied; the attempt guard below refuses
      // state writes anyway. T2-R3: the consumption cursor still advances
      // (persisted, never regressed) so the next sync reads past what this
      // one already mirrored, and the stop proof closes the task once.
      const cursor: TaskUpdate = {};
      const lastMessage = messages[messages.length - 1]!;
      if (lastMessage.message_id !== task.lastMessageId) cursor.lastMessageId = lastMessage.message_id;
      const seqs = messages.map((message) => (message.metadata ?? {}).eventSeq).filter((value): value is number => typeof value === "number");
      const highestSeq = seqs.length ? Math.max(...seqs) : null;
      if (highestSeq !== null && highestSeq > (task.lastEventSeq ?? 0)) cursor.lastEventSeq = highestSeq;
      const current = task.attemptId
        ? this.store.updateAttempt(taskId, task.attemptId, cursor).task
        : Object.keys(cursor).length ? this.store.update(taskId, cursor) : task;
      return this.closeTerminalTask(this.recordRunEvidence(current));
    }
    // T2-R2: apply each message as its own patch instead of merging the
    // whole batch. Merging collapsed intermediate facts (a waiting_input
    // that was answered later in the same batch never produced
    // input_requested/input_resolved), and it attributed one shared
    // contentText to every mirrored journal event. Per-message writes keep
    // event semantics and source text bound to the exact message.
    for (const message of messages) {
      const meta = message.metadata ?? {};
      if (task.attemptId && meta.attemptId && meta.attemptId !== task.attemptId) continue;
      const patch: TaskUpdate = { lastMessageId: message.message_id };
      if (typeof meta.eventSeq === "number") patch.lastEventSeq = meta.eventSeq;
      if (typeof meta.sessionId === "string") patch.sessionId = meta.sessionId;
      if (typeof meta.runtimeSource === "string") patch.runtimeSource = meta.runtimeSource;
      if (meta.type === "status" && meta.reportPreserved === true && task.attemptId) {
        const snapshot = this.client.runSnapshot(task.attemptId);
        if (snapshot?.status !== "needs_review" || !snapshot.reportDigest || !snapshot.postReportFailure ||
            snapshot.taskId !== task.taskId || snapshot.sessionId !== task.sessionId || snapshot.runtimeSource !== "desktop_queue" || !snapshot.text?.trim()) throw Error("Preserved report does not match the authenticated task attempt");
        patch.state = "needs_review"; patch.blockingReason = null;
        patch.report = parseReport(snapshot.text); patch.artifacts = snapshot.artifacts ?? [];
      }
      if (meta.status === "waiting_input") {
        patch.state = "blocked";
        patch.blockingReason = messageText(message);
        // The worker explicitly asked for input: this is the only source the
        // event stream may label input_requested (T2-R2).
        patch.inputRequested = true;
      } else if (meta.status === "working" || meta.status === "queued") { patch.state = meta.status; patch.blockingReason = null; }
      if (meta.type === "result" || message.role === "assistant") {
        const report = parseReport(messageText(message));
        patch.report = report;
        const declared = typeof meta.status === "string" ? meta.status : report.status;
        patch.state = declared === "completed" || declared === "needs_review" ? "needs_review" : ["blocked", "failed", "cancelled"].includes(declared ?? "") ? declared as TaskState : "blocked";
        // A blocked report is a worker failure unless the metadata explicitly
        // names it as an input request; the report text itself is not proof
        // of an input request (T2-R2).
        patch.blockingReason = typeof meta.blockedReason === "string" ? meta.blockedReason : patch.state === "blocked" ? report.rawText : null;
        // T2-R2 round 3: blockedReason is a generic failure reason (claim
        // timeouts, dispatch errors and worker failures all carry it), so it
        // never proves the worker asked for user input. Only the explicit
        // waiting_input status above may set inputRequested; a timeout keeps
        // its failure facts without a fabricated input request.
        patch.inputRequested = false;
        if (Array.isArray(meta.artifacts)) patch.artifacts = meta.artifacts.filter((value): value is string => typeof value === "string");
      }
      const resultLike = meta.type === "result" || message.role === "assistant";
      if (!task.attemptId) {
        this.store.update(taskId, patch);
      } else {
        const stepped = this.store.updateAttempt(taskId, task.attemptId, patch);
        if (!stepped.applied && resultLike) {
          // A result is a durable fact about this attempt. When a later status
          // frame advanced lastEventSeq before this message was read, the
          // cursor guard drops the *whole* patch — business state included —
          // and no later sync ever revisits it, leaving the task "working"
          // forever (FC11-D3). Re-apply the business facts on their own; the
          // cursor keeps its monotonic protection against out-of-order reads.
          const business: TaskUpdate = { ...patch };
          delete business.lastEventSeq;
          delete business.lastMessageId;
          this.store.updateAttempt(taskId, task.attemptId, business);
        }
      }
    }
    const updated = this.requireTask(taskId);
    return this.recordRunEvidence(this.convergeRecordedOutcome(updated));
  }

  /**
   * A recorded result plus a confirmed native stop are durable facts about the
   * attempt. When the consumption cursor already moved past both — a later
   * status frame advanced it first — no future sync reads them again, and the
   * task would stay "working" forever while its artifacts sit on disk
   * (FC11-D3). Converge the business state from what is already on record.
   * Nothing weaker than a recorded result qualifies, and a terminal task is
   * never reopened.
   */
  private convergeRecordedOutcome(task: StoredTask): StoredTask {
    if (!task.attemptId) return task;
    if (task.state !== "queued" && task.state !== "working") return task;
    if ((task.lastEventSeq ?? 0) === 0) return task;
    const mine = this.store.attemptOutcomeEvents(task.taskId, task.attemptId);
    const result = mine.find((event) => event.type === "result");
    if (!result) return task;
    const stop = mine.find((event) => event.type === "native_stop_confirmed");
    if (!stop) return task;
    // A later cancellation, failure or closure outranks a recorded result: the
    // attempt ended for a reason the operator already accepted, so converging it
    // back to needs_review would overwrite a settled fact.
    if (mine.some((event) => event.eventId > result.eventId && (event.type === "cancelled" || event.type === "failed" || event.type === "task_closed"))) return task;
    const status = typeof result.payload.status === "string" ? result.payload.status : null;
    const state: TaskState = status === "blocked" || status === "failed" || status === "cancelled" ? status : "needs_review";
    const patch: TaskUpdate = { state, blockingReason: null, inputRequested: false };
    if (typeof result.payload.blockedReason === "string") patch.blockingReason = status === "blocked" ? result.payload.blockedReason : null;
    if (typeof result.payload.text === "string" && result.payload.text.trim()) patch.report = parseReport(result.payload.text);
    const converged = this.store.updateAttempt(task.taskId, task.attemptId, patch);
    return converged.applied ? converged.task : task;
  }
  observeRecovery(taskId: string, expectedAttemptId?: string) {
    if (this.config.backend !== "desktop-queue") throw new AdmissionError("EXECUTOR_CAPABILITY_MISSING", "Recovery observation requires the original desktop queue source.");
    return this.sync(taskId, 100, expectedAttemptId, true);
  }

  /**
   * Close a cancelled/accepted task exactly once (T2-R3): once the business
   * terminal decision AND the native stop proof are both on record, record
   * the durable closure event. Dedup is by sourceRef (attempt+type), so
   * repeated syncs never duplicate it; no business state changes here and no
   * worker is re-dispatched. A terminal task without stop evidence stays
   * open until that proof arrives.
   */
  private closeTerminalTask(task: StoredTask): StoredTask {
    // F-CAP-3: a blocked attempt that an operator cancelled and whose native
    // stop is already proven is terminal too. Leaving the label at "blocked"
    // kept the single dispatch slot occupied forever, because the closure rule
    // only accepts accepted/cancelled/failed — every later send was refused as
    // CAPACITY_OCCUPIED and the only way out was replacing the ledger.
    if (task.state === "blocked" && task.cancelNote && hasNativeStopEvidenceFromDigest(task.runEvidenceDigest)) {
      task = this.store.update(task.taskId, { state: "cancelled", blockingReason: null });
    }
    if (task.state !== "accepted" && task.state !== "cancelled") return task;
    if (!task.attemptId || !/^run-[a-f0-9-]{36}$/.test(task.attemptId)) return task;
    if (!hasNativeStopEvidenceFromDigest(task.runEvidenceDigest)) return task;
    this.store.appendTaskEvent({
      taskId: task.taskId, attemptId: task.attemptId, type: "task_closed",
      occurredAt: task.updatedAt, observedAt: new Date().toISOString(), actor: task.state === "accepted" ? "codex" : "gateway",
      payload: { closedAs: task.state, attempt: task.attempt ?? null },
      sourceRef: `${task.attemptId}:task_closed`,
    });
    return task;
  }

  /**
   * Fold the current run snapshot's stop/authentication evidence into the
   * task row (T2-R1): the digest is part of the fact signature, so stop
   * evidence appearing or changing regenerates the revision without any task
   * business field changing. First-time confirmed stop proof also records the
   * contract's native_stop_confirmed event, deduplicated by sourceRef.
   * Plain reads without a snapshot write nothing.
   */
  private recordRunEvidence(task: StoredTask): StoredTask {
    if (!task.attemptId || !/^run-[a-f0-9-]{36}$/.test(task.attemptId)) return task;
    const snapshot = this.client.runSnapshot(task.attemptId);
    // A reused or corrupt journal is not this task's evidence.
    if (!snapshot || snapshot.taskId !== task.taskId || snapshot.attemptId !== task.attemptId ||
        (task.sessionId && snapshot.sessionId !== task.sessionId)) return task;
    let cancellation: { requestedAt?: string; reason?: string } | undefined;
    try {
      cancellation = JSON.parse(fs.readFileSync(path.join(runsDirectory(this.config), task.attemptId, "cancel.json"), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const digest = runEvidenceDigestOf(snapshot, cancellation);
    const stopped = JSON.parse(digest).stopped === true;
    const current = this.requireTask(task.taskId);
    // T2-R2: the stop event is emitted once per ATTEMPT. The stored digest is
    // bound to its attemptId, so a previous round's stop proof can never
    // suppress this round's confirmation.
    if (stopped && !digestRecordsStopFor(current.runEvidenceDigest, current.attemptId)) {
      this.store.appendTaskEvent({
        taskId: task.taskId, attemptId: task.attemptId, type: "native_stop_confirmed",
        occurredAt: snapshot.nativeStoppedAt ?? snapshot.updatedAt ?? new Date().toISOString(),
        observedAt: new Date().toISOString(), actor: "workbuddy",
        payload: { stopReason: snapshot.stopReason ?? null, nativeStoppedAt: snapshot.nativeStoppedAt ?? null, digest },
        sourceRef: `${task.attemptId}:native_stop:${snapshot.nativeStoppedAt ?? "evidence"}`,
      });
    }
    if (digest === current.runEvidenceDigest) return current;
    // The evidence digest is a fact: changing it regenerates the revision.
    // No business field (state/report/session) changes here; terminal tasks
    // keep their state because the patch carries no state change.
    return task.attemptId ? this.store.updateAttempt(task.taskId, task.attemptId, { runEvidenceDigest: digest }).task : current;
  }
  async continue(input: { taskId: string; feedback: string; acceptanceCommands?: string[]; timeoutSeconds?: number; model?: string } & OperationOptions, gate?: import("./auto-rework.js").ReworkGate) {
    input = structuredClone(input);
    // An appended check is refused before the operation record, the native stop
    // observation or any attempt reservation: the same CommandSpec rule as send.
    this.admitCommandChecks(input.acceptanceCommands, this.store.get(input.taskId)?.workspace ?? null, "acceptanceCommands");
    const { operationId, expectedRevision, expectedAttemptId, ...parameters } = input;
    // Legacy callers did not supply a view token: observe first, then capture it
    // transactionally. A saved compatibility operation is replayed before sync.
    if (!operationId && !this.store.operations.compatibilityOperation("rework", input.taskId, parameters)) await this.sync(input.taskId);
    const task = this.store.get(input.taskId);
    return this.store.operations.run("rework", input.taskId, "workbuddy", parameters, { operationId, expectedRevision, expectedAttemptId },
      { sessionId: task?.sessionId ?? null, admission: this.store.collaboration.getTaskAdmission(input.taskId) }, operation => this.continueAdmitted(input, operation, gate));
  }
  private async continueAdmitted(input: { taskId: string; feedback: string; acceptanceCommands?: string[]; timeoutSeconds?: number; model?: string }, operation: OperationRecord, gate?: import("./auto-rework.js").ReworkGate) {
    this.requireDesktop();
    const task = await this.sync(input.taskId);
    this.store.operations.assertTaskVersion(operation);
    if (task.state === "cancelled") throw new Error("Cancelled tasks cannot be continued; create a new task");
    const storedContract = this.store.getContract(task.taskId);
    if (storedContract.state === "integrity_failure") throw new AdmissionError("CONTRACT_INTEGRITY", "The task contract failed integrity verification.");
    const original = this.store.operations.originalBinding(task.taskId) as { model?: string; maxAttempts?: number; timeoutSeconds?: number; backend?: string } | null;
    if (original?.backend && original.backend !== this.config.backend) throw new AdmissionError("EXECUTOR_UNAVAILABLE", "Rework must use the original native adapter.");
    const originalSession = this.store.operations.originalSession(task.taskId);
    if (originalSession && task.sessionId !== originalSession) throw new AdmissionError("MODEL_BINDING_CHANGED", "Rework cannot change its original native session.");
    const attemptLimit = storedContract.state === "found" ? storedContract.record.effectiveMaxAttempts : Math.min(this.config.maxTaskAttempts ?? 3, original?.maxAttempts ?? this.config.maxTaskAttempts ?? 3);
    // The budget refusal carries its own code so rework refusals are
    // distinguishable from infrastructure failures (live acceptance R8).
    if ((task.attempt ?? 0) >= attemptLimit) throw new AdmissionError("ATTEMPT_LIMIT", "Task attempt limit reached. Stop retrying and review the failure and existing files before changing the configured budget.");
    if (!task.sessionId) throw new Error("No verified desktop session is bound. Inspect the old run and start a new task with an explicit WorkBuddy sessionId.");
    if (task.attemptId) {
      const snapshot = this.client.runSnapshot(task.attemptId);
      if (snapshot && ["queued", "working"].includes(snapshot.status)) throw new Error(snapshot.waitingInput ? "WorkBuddy is waiting for input. Use workbuddy_respond_task; a new prompt would overlap the active turn." : "This task still has an active worker; wait or cancel before sending rework.");
      const identityMatches = snapshot?.taskId === task.taskId && snapshot.attemptId === task.attemptId && snapshot.sessionId === task.sessionId;
      const stopped = identityMatches && (this.config.backend === "desktop-queue" || task.runtimeSource === "desktop_queue" || snapshot?.driver === "desktop-queue"
        ? hasNativeStopEvidence(snapshot)
        : !!snapshot?.stopReason && ["needs_review", "blocked", "failed", "cancelled"].includes(snapshot.status));
      if (!stopped && !this.store.operations.provenNotDispatched(task.taskId, task.attemptId)) throw new AdmissionError("STOP_UNCONFIRMED", "The original attempt has not been confirmed stopped. Inspect the original native session before rework.");
    }
    if (storedContract.state === "absent" && input.model !== undefined && input.model !== original?.model) throw new AdmissionError("MODEL_BINDING_CHANGED", "Rework cannot change the originally selected model.");
    if (storedContract.state === "absent") {
      if (original?.timeoutSeconds && input.timeoutSeconds !== undefined && input.timeoutSeconds > original.timeoutSeconds) throw new AdmissionError("TASK_CONFLICT", "Rework cannot extend its original duration budget.");
      input = { ...input, model: original?.model ?? input.model, timeoutSeconds: input.timeoutSeconds ?? original?.timeoutSeconds };
    }
    if (storedContract.state === "found" && !this.store.collaboration.getTaskAdmission(task.taskId)) throw new AdmissionError("MODEL_UNVERIFIED", "This historical storage-only contract cannot be promoted into native rework.");
    const scopeGuard = this.store.workspaceProtection.guard(task.taskId);
    let modelObservation: ModelObservation | undefined;
    if (storedContract.state === "found") {
      const execution = contractExecution(storedContract.record.contract);
      if (!this.store.collaboration.getTaskAdmission(task.taskId)) throw new AdmissionError("MODEL_UNVERIFIED", "This historical storage-only contract has no trusted dispatch admission; it cannot be promoted by rework.");
      if ((input.model !== undefined && input.model !== execution.modelId) || (input.timeoutSeconds !== undefined && input.timeoutSeconds !== storedContract.record.contract.timeoutSeconds) || input.acceptanceCommands !== undefined) throw new AdmissionError("TASK_CONFLICT", "Rework cannot change the original model, duration or required checks.");
      input = { ...input, model: execution.modelId, timeoutSeconds: storedContract.record.contract.timeoutSeconds };
      const admission = this.store.collaboration.getTaskAdmission(task.taskId);
      if (admission) {
        enforceModelPolicy(this.store.collaboration.currentPolicy(admission.policy), execution);
        modelObservation = await this.observeModel(this.config, task.sessionId, execution.modelId);
      }
    }
    // Appended checks were already admitted in continue(), before any admission
    // side effect; merging here never widens what that check accepted.
    const current = { ...task, acceptanceCommands: [...new Set([...(task.acceptanceCommands ?? []), ...(input.acceptanceCommands ?? [])])] };
    const prompt = buildTaskPrompt({ taskId: current.taskId, objective: current.objective, workspace: current.workspace, constraints: current.constraints, acceptanceCommands: current.acceptanceCommands, timeoutSeconds: input.timeoutSeconds ?? this.config.taskTimeoutSeconds ?? 1800 }, input.feedback);
    return this.dispatch(current, prompt, { ...input, modelObservation, scopeGuard, sessionId: current.sessionId, sessionMode: "existing" }, gate);
  }
  async accept(taskId: string, note: string, evidence: string[], artifactPaths: string[] = []) {
    this.requireDesktop();
    const task = await this.sync(taskId);
    if (task.state !== "needs_review" && task.state !== "completed") throw new Error("WorkBuddy must finish the turn before acceptance");
    if (task.attemptId) {
      const snapshot = this.client.runSnapshot(task.attemptId);
      if ((snapshot?.driver === "desktop-queue" || task.runtimeSource === "desktop_queue") && !hasNativeStopEvidence(snapshot)) throw new Error("The worker report was received but native execution has not been confirmed stopped; wait before acceptance");
      if (snapshot?.driver === "desktop-queue" || task.runtimeSource === "desktop_queue") {
        if (!snapshot || snapshot.taskId !== task.taskId || snapshot.attemptId !== task.attemptId || snapshot.sessionId !== task.sessionId ||
            snapshot.status !== "needs_review" || !snapshot.reportDigest || snapshot.runtimeSource !== "desktop_queue") throw new Error("Acceptance requires the current authenticated desktop queue report and matching task/attempt/session identity");
        verifyValidationEvidence(this.config, task.attemptId, snapshot.validationRecords ?? []);
      }
    }
    if (!task.sessionId || !["desktop_interactive", "desktop_queue"].includes(task.runtimeSource ?? "") || !task.report?.rawText.trim()) throw new Error("Acceptance requires a verified desktop session and a real WorkBuddy result");
    if (!evidence.length || evidence.some((value) => !value.trim())) throw new Error("Provide concrete evidence from independent verification, including the command/output or inspected source/artifact");
    if (task.attemptId) for (const file of [...(task.artifacts ?? []), ...artifactPaths]) this.store.workspaceProtection.authorizePath(taskId, task.attemptId, file, "read");
    const artifactEvidence = artifactPaths.map((file) => {
      if (!path.isAbsolute(file)) throw new Error("Acceptance artifact paths must be absolute");
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size === 0) throw new Error(`Artifact is missing or empty: ${file}`);
      return `Inspected artifact: ${file} (${stat.size} bytes)`;
    });
    if (!task.attemptId) throw new Error("Legacy tasks cannot be accepted without a durable desktop execution attempt");
    const scopeCheck = this.store.workspaceProtection.review(taskId, task.attemptId);
    if (scopeCheck.status !== "passed") throw new AdmissionError(scopeCheck.status === "checker_error" ? "SCOPE_CHECKER_ERROR" : "SCOPE_VIOLATION", "Workspace scope or original user changes did not pass; inspect the saved scope check.");
    // T2-R4: the accepted state, review facts and the terminal task_closed
    // event commit in one transaction — a crash between them can no longer
    // leave an accepted task whose closure event was never written.
    const accepted = this.store.acceptAttempt(taskId, task.attemptId, { state: "accepted", evidence: [...evidence, ...artifactEvidence], artifacts: [...new Set([...(task.artifacts ?? []), ...artifactPaths])], reviewNote: note, reviewedAt: new Date().toISOString() }, {
      type: "task_closed",
      occurredAt: new Date().toISOString(), actor: "codex",
      payload: { closedAs: "accepted", attempt: task.attempt ?? null },
      // T2-R3: the same logical-closure identity closeTerminalTask dedups
      // on. Acceptance and post-acceptance syncs must share one closure
      // event per attempt; a null sourceRef here would let the later sync
      // write a second task_closed for the same logical close.
      sourceRef: `${task.attemptId}:task_closed`,
    }, { expectedStates: ["needs_review", "completed"] });
    if (!accepted.applied) throw new Error("Task changed during review; inspect the current attempt before acceptance");
    return accepted.task;
  }
  respond(taskId: string, decision: "allow_once" | "reject_once" | "cancel" | "submit", content?: Record<string, unknown>) {
    this.requireDesktop();
    const task = this.requireTask(taskId);
    if (!task.attemptId) throw new Error("This legacy task has no durable input channel");
    this.client.respond(task.attemptId, decision, content);
    return { ok: true, taskId, message: "Input delivered to the active WorkBuddy request; call wait for its response." };
  }
  /**
   * The journal's snapshot carries no project path, so bind the attempt to the
   * task's workspace through the run request the queue wrote. A request that
   * cannot be read, or that predates the workspace field, cannot disprove the
   * binding and is therefore not treated as a mismatch.
   */
  private journalMatchesWorkspace(task: StoredTask): boolean {
    if (!task.attemptId || !task.workspace) return true;
    try {
      const request = new RunJournal(runsDirectory(this.config), task.attemptId).request();
      if (!request.workspace) return true;
      return sameProjectPath(task.workspace, request.workspace);
    } catch { return true; }
  }
  /**
   * The strict gate used by the list advance (F-LEDGER-3). Only a local desktop
   * queue attempt whose run request and snapshot both bind this exact task,
   * attempt, session and project may be advanced from a plain list read. Any
   * missing, unreadable or foreign identity is not stop proof: the row stays as
   * stored and get/wait still report the truth.
   */
  advanceGate(taskId: string): boolean {
    if (this.config.backend !== "desktop-queue") return false;
    const task = this.requireTask(taskId);
    if (task.runtimeSource && task.runtimeSource !== "desktop_queue") return false;
    if (!task.attemptId || !task.sessionId || !task.workspace) return false;
    const snapshot = this.client.runSnapshot(task.attemptId);
    if (!snapshot || snapshot.driver !== "desktop-queue") return false;
    if (snapshot.taskId !== task.taskId || snapshot.attemptId !== task.attemptId) return false;
    if (snapshot.sessionId !== task.sessionId) return false;
    try {
      const request = new RunJournal(runsDirectory(this.config), task.attemptId).request();
      if (request.taskId !== task.taskId || request.attemptId !== task.attemptId) return false;
      if (!request.workspace || !sameWorkspacePath(request.workspace, task.workspace)) return false;
      if (!request.sessionId || request.sessionId !== task.sessionId) return false;
    } catch { return false; }
    return true;
  }
  executionStatus(taskId: string) {
    const task = this.requireTask(taskId);
    if (!task.attemptId || !/^run-[a-f0-9-]{36}$/.test(task.attemptId)) return { state: "unknown", remoteStopped: false };
    const snapshot = task.attemptId ? this.client.runSnapshot(task.attemptId) : undefined;
    if (!snapshot) return { state: "unknown", remoteStopped: false };
    // A reused or corrupt journal cannot prove that this task's native turn stopped.
    if (snapshot.taskId !== task.taskId || snapshot.attemptId !== task.attemptId ||
        (task.sessionId && snapshot.sessionId !== task.sessionId) ||
        (task.workspace && !this.journalMatchesWorkspace(task))) return { state: "unknown", remoteStopped: false };
    const remoteStopped = (snapshot.driver === "desktop-queue" || task.runtimeSource === "desktop_queue" ? hasNativeStopEvidence(snapshot) : Boolean(snapshot.stopReason)) && ["needs_review", "blocked", "failed", "cancelled"].includes(snapshot.status);
    const cancellationRequested = task.attemptId ? new RunJournal(runsDirectory(this.config), task.attemptId).cancellationRequested() : false;
    return {
      state: remoteStopped ? "stopped" : cancellationRequested || snapshot.nativeFailure ? "stop_unconfirmed" : snapshot.nativeHealth?.state === "offline" ? "session_offline" : snapshot.waitingInput ? "waiting_input" : snapshot.reportDigest ? "report_received" : snapshot.status,
      remoteStopped, cancellationRequested, reportDigestPresent: Boolean(snapshot.reportDigest), stopReason: snapshot.stopReason, observedAt: snapshot.nativeStoppedAt ?? snapshot.updatedAt,
      deadline: snapshot.deadline, claimDeadline: snapshot.claimDeadline,
      reportBy: snapshot.reportBy, progress: snapshot.progress, stopControl: snapshot.stopControl,
      nativeHealth:snapshot.nativeHealth, nativeRateLimit:snapshot.nativeRateLimit, postReportFailure:snapshot.postReportFailure,
      nativeStopCheck:snapshot.nativeStopCheck,
    };
  }
  async reconcileReport(input: {taskId:string;attemptId:string;reason:string}) {
    this.requireDesktop();
    const task = this.requireTask(input.taskId);
    if (task.attemptId !== input.attemptId || !task.sessionId || !task.workspace) throw Error("Use the current task attempt and original session/workspace for reconciliation");
    const registration = readServiceRegistration(this.config.serviceConfigFile ?? path.join(path.dirname(this.config.dbFile), "persistent-service.json"));
    if (!registration) throw Error("No managed native service registration is available for bounded reconciliation");
    if (path.resolve(registration.dbFile) !== path.resolve(this.config.dbFile)) throw Error("The native service belongs to another task database; report reconciliation refused");
    const bound = registeredServiceConfig(this.config, registration);
    const trigger = new NativeDesktopRpcTrigger(bound, registration.cdpPort, false);
    try {
      const result = await reconcileReportedAttempt(this.config,{...registration,sessionId:task.sessionId,workspace:task.workspace},trigger,input);
      return {...result,task:await this.sync(task.taskId),execution:this.executionStatus(task.taskId)};
    } finally {trigger.close();}
  }
  /** Guard a desktop stop against a stale task snapshot. The transaction is
   * held through the synchronous cancellation request and state update, so a
   * concurrent rework cannot cause this request to target a later attempt.
   * This guard alone is not a durable desktop receipt or a stop proof. */
  cancelCurrent(input: { taskId: string; expectedRevision: string; expectedAttemptId: string; reason?: string }) {
    if (!input.expectedRevision || !input.expectedAttemptId || (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 500))) {
      throw new AdmissionError("INVALID_OPERATION", "A current revision, attempt and bounded reason are required.");
    }
    const request = this.store.atomic(() => {
      const current = this.requireTask(input.taskId);
      if (current.attemptId !== input.expectedAttemptId) throw new AdmissionError("STALE_ATTEMPT", "The task has moved to another attempt.");
      if (current.revision !== input.expectedRevision) throw new AdmissionError("STALE_REVISION", "The task changed; refresh before requesting cancellation.");
      return this.requestCancellation(input.taskId, input.reason);
    });
    return this.finishCancellation(request);
  }
  /**
   * R1: the attempt journal is the other half of the "nothing was dispatched"
   * proof. A refused admission leaves only state.json (blocked, no pid) and the
   * event log; a claim/request/model-ready/worker-context file, another status
   * or a live pid all mean some native preparation entered. An unreadable
   * journal is unproven, never clean.
   */
  private journalShowsNoDispatch(attemptId: string): boolean {
    const directory = path.join(runsDirectory(this.config), attemptId);
    let stats: { isDirectory(): boolean };
    try {
      stats = this.journalFiles.statSync(directory);
    } catch (error) {
      // Only a genuinely absent attempt directory proves that no journal was
      // ever created. EACCES/EPERM/EIO/ENOTDIR and unknown failures leave the
      // journal unread, which is unproven and never authorises a closure (C4-1).
      return journalErrorCode(error) === "ENOENT";
    }
    if (!stats.isDirectory()) return false; // a file where a journal belongs proves nothing
    let entries: string[];
    try {
      entries = this.journalFiles.readdirSync(directory);
    } catch {
      // The directory vanished or became unreadable between the two calls: the
      // journal is unproven, so the workflow stays on the recovery path.
      return false;
    }
    if (entries.some(name => ["claim.json", "request.json", "model-ready.json", "worker-context.json"].includes(name))) return false;
    if (!entries.includes("state.json")) return entries.every(name => name === "events.jsonl");
    try {
      const state = JSON.parse(this.journalFiles.readFileSync(path.join(directory, "state.json"), "utf8")) as { status?: string; pid?: unknown };
      return state.status === "blocked" && state.pid === undefined;
    } catch { return false; }
  }
  private requestCancellation(taskId: string, reason?: string) {
    const task = this.requireTask(taskId);
    if (task.state === "accepted") return { accepted: true as const, task };
    // F-CAP-1 with R1: a workflow the gateway refused before its native
    // boundary has nothing to stop, so cancellation is a closure, not a stop
    // request. The database alone cannot tell whether a later continue already
    // touched the native adapter, so the attempt journal has to agree.
    if (task.attemptId && this.journalShowsNoDispatch(task.attemptId) && this.store.operations.neverDispatched(taskId, task.attemptId)) {
      const reasonText = task.cancelNote ?? reason ?? "Cancelled before any native dispatch.";
      this.store.operations.closeNeverDispatched(taskId, task.attemptId, reasonText);
      return { accepted: false as const, closed: true as const, task, updated: this.requireTask(taskId), requested: false };
    }
    const requested = this.client.cancel(task.messageId);
    // Preserve uncertainty: cancellation requested does not prove remote execution stopped.
    const snapshot = task.attemptId ? this.client.runSnapshot(task.attemptId) : undefined;
    const updated = this.store.update(taskId, { state: snapshot?.error ? "blocked" : "cancelled", cancelNote: task.cancelNote ?? reason ?? "Cancellation requested by Codex." });
    return { accepted: false as const, task, updated, requested };
  }
  async cancel(taskId: string, reason?: string) {
    return this.finishCancellation(this.requestCancellation(taskId, reason));
  }
  private async finishCancellation(request: ReturnType<TaskCoordinator["requestCancellation"]>) {
    const {task}=request, taskId=task.taskId;
    if (request.accepted) return {ok:true,task, ...this.executionStatus(taskId),message:"Already accepted; no cancellation dispatched"};
    if (request.closed) return {ok:true,closed:true,capacityReleased:true,task:request.updated,state:request.updated.state,remoteStopped:false,cancellationRequested:false,executionState:"never_dispatched" as const,
      message:"No native work had started; the workflow is closed and shared capacity is free. This is not a native stop proof."};
    if (this.config.backend === "desktop-queue" && task.sessionId && task.workspace) {
      const registration = readServiceRegistration(this.config.serviceConfigFile ?? path.join(path.dirname(this.config.dbFile), "persistent-service.json"));
      if (registration && path.resolve(registration.dbFile) === path.resolve(this.config.dbFile)) {
        const trigger = new NativeDesktopRpcTrigger(this.config,registration.cdpPort,false);
        try { await new PersistentDesktopService(this.config,{...registration,sessionId:task.sessionId,workspace:task.workspace},trigger,this.store).pump(); }
        finally {trigger.close();}
      }
    }
    // F-CAP-2: once the native side is really stopped, the cancelled workflow
    // must close in this same call. Leaving the closure to a later read kept
    // the shared capacity slot occupied by a task that can never dispatch
    // again, and every new send was refused until the ledger was replaced.
    let closed = request.updated;
    try { closed = await this.sync(taskId); } catch { /* a later read still reconciles the same evidence */ }
    const execution = this.executionStatus(taskId);
    return { ok: true, cancellationRequested: execution.cancellationRequested || request.requested, remoteStopped: execution.remoteStopped, executionState: execution.remoteStopped ? "stopped" : "stop_unconfirmed", execution, task: closed };
  }
  requireTask(taskId: string): StoredTask {
    const task = this.store.get(taskId);
    if (!task) throw new Error(`Unknown task_id: ${taskId}`);
    return task;
  }
}

export function parseReport(rawText: string): TaskReport {
  const status = rawText.match(/TASK_STATUS:\s*(completed|blocked|failed|working|needs_review|cancelled)/i)?.[1]?.toLowerCase();
  const section = (field: string) => (rawText.match(new RegExp(`${field}:\\s*([\\s\\S]*?)(?=\\n[A-Z_]+:|\\n\\[/|$)`, "i"))?.[1] ?? "").split("\n").map((line) => line.replace(/^[-*]\s*/, "").trim()).filter(Boolean);
  const value = (field: string) => rawText.match(new RegExp(`${field}:\\s*(.*)`, "i"))?.[1]?.trim();
  return { status, filesChanged: section("FILES_CHANGED"), commandsRun: section("COMMANDS_RUN"), testResult: value("TEST_RESULT"), remainingProblems: value("REMAINING_PROBLEMS"), rawText };
}

export function buildTaskPrompt(input: SendTaskInput & { taskId: string }, feedback?: string): string {
  return `[CODEX_TASK]\ntask_id: ${input.taskId}\n目标：\n${input.objective}\n工作目录：${input.workspace ?? "当前绑定桌面会话的目录"}\n约束（每轮继续有效）：\n${input.constraints?.map((item) => `- ${item}`).join("\n") || "按目标范围执行"}\n验收要求：\n${input.acceptanceCommands?.map((item) => `- ${item}`).join("\n") || "运行相关检查并报告真实结果"}\n超时（秒）：${input.timeoutSeconds ?? 1800}\n${feedback ? `Codex 本轮验收反馈（逐项修正，保留已有有效成果）：\n${feedback}\n` : ""}执行要求：使用 WorkBuddy 当前会话和自身工具完成任务。遇到输入、权限、素材或能力阻碍时如实报告。不要把计划或请求受理当成成品，也不要宣称别的 Agent 完成的文件是本轮成果。最终给出实际产物路径、用到的工具/技能、运行的命令和结果。\n最终格式：\nTASK_STATUS: completed | blocked | failed\nARTIFACTS:\nFILES_CHANGED:\nCOMMANDS_RUN:\nTEST_RESULT:\nREMAINING_PROBLEMS:\n[/CODEX_TASK]`;
}


/**
 * Whether a stored digest records confirmed stop proof FOR THIS ATTEMPT
 * (T2-R2): digests without an attemptId (legacy rows) only count when the
 * caller passes no attemptId to bind; per-attempt callers treat them as
 * "not recorded for this round", so rework rounds are never suppressed.
 */
export function digestRecordsStopFor(digest: string | undefined, attemptId: string | undefined): boolean {
  if (!digest) return false;
  try {
    const parsed = JSON.parse(digest) as { stopped?: unknown; attemptId?: unknown };
    if (parsed.stopped !== true) return false;
    // Legacy digest (no attemptId): treat as recorded only when we cannot
    // bind — the replay-dedup sourceRef still guards against duplicates.
    if (typeof parsed.attemptId !== "string") return !attemptId;
    return !attemptId || parsed.attemptId === attemptId;
  } catch {
    return false;
  }
}

/** Whether a stored run-evidence digest already recorded confirmed stop proof. */
function hasNativeStopEvidenceFromDigest(digest: string | undefined): boolean {
  return digestRecordsStopFor(digest, undefined);
}
