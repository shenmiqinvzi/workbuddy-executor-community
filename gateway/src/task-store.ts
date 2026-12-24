import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { sqliteBusyTimeoutMs } from "./sqlite-busy.js";
import type { LocalMessage } from "./workbuddy-client.js";
import { persistedTaskContract, validateSupportedTaskContract, verifyPersistedContract, type PersistedTaskContract, type TaskContractIntegrity, type TaskContractPolicy, type TaskContractRejection } from "./task-contract.js";
import { AdmissionError, CollaborationRegistry, enforceModelPolicy, verifySelectedModel, type ModelPolicy, type ModelObservation } from "./collaboration.js";
import { QuotaStore } from "./quota-observation.js";
import { UsageLedger } from "./usage-attribution.js";
import { CreditBalanceStore } from "./credit-balance.js";
import { OperationAdmission } from "./operation-admission.js";
import { TaskReviews } from "./task-reviews.js";
import { RecoveryStore } from "./operation-recovery.js";
import { NativeStopDeclarations } from "./native-stop-declaration.js";
import { DshBindingStore } from "./dsh-bindings.js";
import { WorkspaceProtection } from "./workspace-protection.js";
import { assertNoPendingBaseline } from "./check-ledger.js";
import { TaskWorktrees } from "./task-worktrees.js";

export type TaskState = "queued" | "working" | "completed" | "blocked" | "failed" | "cancelled" | "needs_review" | "accepted";

export interface StoredTask {
  taskId: string;
  messageId: string;
  objective: string;
  /** Immutable normalized initial submission; survives rework and reconnects. */
  submissionHash?: string;
  workspace?: string;
  constraints?: string[];
  acceptanceCommands?: string[];
  state: TaskState;
  createdAt: string;
  updatedAt: string;
  lastMessageId?: string;
  report?: TaskReport;
  cancelNote?: string;
  reviewNote?: string;
  reviewedAt?: string;
  sessionId?: string;
  /** A backend/source identifier. Credentials must never be stored here. */
  runtimeSource?: string;
  attemptId?: string;
  attempt?: number;
  lastEventSeq?: number;
  artifacts?: string[];
  evidence?: string[];
  blockingReason?: string;
  /**
   * Persistent, unguessable view revision. Regenerated inside the same
   * transaction whenever a persisted fact changes; never derived from time.
   */
  revision?: string;
  /**
   * Digest of the external run evidence this task's view depends on (native
   * stop proof, report authentication, per-attempt report digest). Changing
   * evidence changes the view, so it is part of the fact signature (T2-R1).
   * Written only by supervised sync/acceptance paths, never by reads.
   */
  runEvidenceDigest?: string;
}

export interface TaskReport {
  status?: string;
  filesChanged: string[];
  commandsRun: string[];
  testResult?: string;
  remainingProblems?: string;
  rawText: string;
}

type NullableTaskFields = "report" | "reviewNote" | "reviewedAt" | "sessionId" | "runtimeSource" | "attemptId" | "attempt" | "lastEventSeq" | "artifacts" | "evidence" | "blockingReason" | "constraints" | "acceptanceCommands" | "cancelNote" | "runEvidenceDigest";
/**
 * Write-path event hint, not a stored column (T2-R2): true means the patch's
 * blockingReason came from an explicit worker input request (waiting_input or
 * metadata.blockedReason), the only source allowed to emit input_requested.
 * A blocked report without this hint is a worker failure and must not
 * fabricate an input request.
 */
export interface TaskPatchHints {
  inputRequested?: boolean;
}
export type TaskUpdate = Partial<Pick<StoredTask, "state" | "messageId" | "lastMessageId">> & {
  [Field in NullableTaskFields]?: StoredTask[Field] | null;
} & TaskPatchHints;

/**
 * A persisted task event: one logical fact about a task, identified by a
 * monotonically increasing eventId across all attempts of that task.
 *
 * `eventId` is allocated per task inside the writing transaction. Native
 * per-attempt sequences are preserved as `payload.nativeEventSeq`; replaying
 * the same native event must not create a second logical event (deduplicated
 * by sourceRef).
 */
export interface StoredTaskEvent {
  taskId: string;
  eventId: number;
  attemptId: string | null;
  type: string;
  occurredAt: string;
  observedAt: string;
  actor: string;
  payload: Record<string, unknown>;
  sourceRef: string | null;
}

/**
 * The outcome of creating a task together with its initial contract.
 *
 * `task_without_contract` is the legacy case: the task already exists from a
 * build that stored no contract. It is reported as itself and never repaired
 * from the task's current objective or acceptance commands.
 */
export type TaskContractCreateResult =
  | { status: "created"; task: StoredTask; record: PersistedTaskContract }
  | { status: "existing_same"; task: StoredTask; record: PersistedTaskContract }
  | { status: "conflict"; task: StoredTask; record: PersistedTaskContract }
  | { status: "task_without_contract"; task: StoredTask }
  | { status: "rejected"; rejection: TaskContractRejection };

/** What a contract read found, keeping "no contract" apart from "broken". */
export type TaskContractRead =
  | { state: "found"; record: PersistedTaskContract }
  | { state: "absent" }
  | { state: "integrity_failure"; integrity: TaskContractIntegrity };

export interface AttemptReservation {  attemptId: string;
  expectedRevision?: string | null;
  expectedAttemptId?: string | null;
  messageId: string;
  sessionId?: string;
  runtimeSource?: string;
  state?: "queued" | "working";
  acceptanceCommands?: string[];
  modelObservation?: ModelObservation;
}

export interface SelectionObservation {
  taskId: string;
  attemptId: string;
  executor: string | null;
  sessionId: string;
  modelId: string;
  selectedModel: string;
  observedAt: string;
}
export interface StoredAttempt {
  taskId: string;
  attemptId: string;
  attempt: number;
  messageId: string;
  sessionId?: string;
  runtimeSource?: string;
  state: TaskState;
  lastEventSeq: number;
  artifacts: string[];
  evidence: string[];
  report?: TaskReport;
  blockingReason?: string;
  reviewNote?: string;
  reviewedAt?: string;
  cancelNote?: string;
  createdAt: string;
  updatedAt: string;
}

export class TaskStore {
  private readonly db: DatabaseSync;
  readonly collaboration: CollaborationRegistry;
  readonly quotas: QuotaStore;
  readonly creditBalances: CreditBalanceStore;
  /**
   * The upstream usage ledger. It records what a request was, never how much it
   * cost: this build cannot see token or credit amounts, so a row says
   * `unavailable` with a null value instead of inventing a zero.
   *
   * Created on first use, not at open: a store whose owner never dispatches must
   * keep reporting "no ledger" to the read-only statistics path instead of
   * materialising the table on every open.
   */
  private usageLedger?: UsageLedger;
  get usage(): UsageLedger {
    this.usageLedger ??= new UsageLedger(this.db);
    return this.usageLedger;
  }
  readonly dshBindings: DshBindingStore;
  readonly operations: OperationAdmission;
  readonly recoveries: RecoveryStore;
  readonly workspaceProtection: WorkspaceProtection;
  readonly worktrees: TaskWorktrees;
  readonly reviews: TaskReviews;
  readonly stopDeclarations: NativeStopDeclarations;

  /**
   * The shared connection, for modules that own their own tables (automation policies and
   * decisions). Schema changes stay in this file; callers only use it to share the WAL write lock
   * so their writes join the same transaction boundary.
   */
  get database(): DatabaseSync { return this.db; }

  constructor(readonly file: string, reviewRuns?: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    // Preserve existing parent-folder permissions; the database itself holds
    // private task prompts and must be owner-only, including after migration.
    // Windows uses inherited NTFS ACLs. POSIX chmod there changes DOS file
    // attributes and can fail even when this database is readable/writable.
    // Opening a status client must never change an existing Windows ACL.
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = ${sqliteBusyTimeoutMs()};
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        workspace TEXT,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_message_id TEXT,
        report_json TEXT,
        cancel_note TEXT,
        review_note TEXT,
        reviewed_at TEXT,
        revision TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content_json TEXT NOT NULL,
        msg_type TEXT,
        created_at TEXT,
        raw_json TEXT NOT NULL,
        PRIMARY KEY (task_id, attempt_id, message_id),
        FOREIGN KEY(task_id) REFERENCES tasks(task_id)
      );
      CREATE TABLE IF NOT EXISTS task_attempts (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id)
      );
      CREATE INDEX IF NOT EXISTS task_attempts_by_task ON task_attempts(task_id, attempt);
      CREATE TABLE IF NOT EXISTS task_contracts (
        task_id TEXT PRIMARY KEY,
        agreement_version TEXT NOT NULL,
        contract_hash TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        requested_max_attempts INTEGER NOT NULL,
        policy_max_attempts INTEGER NOT NULL,
        effective_max_attempts INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id)
      );
    `);
    this.collaboration = new CollaborationRegistry(this.db);
    this.quotas = new QuotaStore(this.db);
    this.creditBalances = new CreditBalanceStore(this.db, this.quotas);
    this.dshBindings = new DshBindingStore(this.db);
    // Preserve old task history; extend pre-review-loop databases in place.
    this.transaction(() => {
      const columns = new Set((this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((column) => column.name));
      for (const [name, type] of Object.entries({
        review_note: "TEXT", reviewed_at: "TEXT", constraints_json: "TEXT", acceptance_commands_json: "TEXT",
        session_id: "TEXT", runtime_source: "TEXT", attempt_id: "TEXT", attempt: "INTEGER", last_event_seq: "INTEGER",
        artifacts_json: "TEXT", evidence_json: "TEXT", blocking_reason: "TEXT", submission_hash: "TEXT",
        revision: "TEXT", run_evidence_digest: "TEXT",
        contract_dispatch: "INTEGER NOT NULL DEFAULT 0",
      })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      }
      const messageColumns = this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
      if (!messageColumns.some((column) => column.name === "attempt_id")) {
        this.db.exec(`
          ALTER TABLE messages RENAME TO legacy_messages;
          CREATE TABLE messages (
            task_id TEXT NOT NULL,
            attempt_id TEXT NOT NULL DEFAULT '',
            message_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content_json TEXT NOT NULL,
            msg_type TEXT,
            created_at TEXT,
            raw_json TEXT NOT NULL,
            PRIMARY KEY(task_id, attempt_id, message_id),
            FOREIGN KEY(task_id) REFERENCES tasks(task_id)
          );
          INSERT INTO messages (task_id, message_id, role, content_json, msg_type, created_at, raw_json)
            SELECT task_id, message_id, role, content_json, msg_type, created_at, raw_json FROM legacy_messages ORDER BY rowid;
          DROP TABLE legacy_messages;
        `);
      }
    });
    // Persistent task events (T2): one logical event stream per task with a
    // monotonic eventId across attempts. source_ref carries the dedup key, so
    // replaying the same native event cannot allocate a second logical event.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_events (
        task_id TEXT NOT NULL,
        event_id INTEGER NOT NULL,
        attempt_id TEXT,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_ref TEXT,
        PRIMARY KEY (task_id, event_id),
        FOREIGN KEY(task_id) REFERENCES tasks(task_id)
      );
      CREATE INDEX IF NOT EXISTS task_events_by_task ON task_events(task_id, event_id);
      CREATE UNIQUE INDEX IF NOT EXISTS task_events_source_ref ON task_events(task_id, source_ref) WHERE source_ref IS NOT NULL;
    `);
    this.recoveries = new RecoveryStore(this.db, this);
    this.stopDeclarations = new NativeStopDeclarations(this.db, this);
    this.operations = new OperationAdmission(this.db, this);
    this.worktrees = new TaskWorktrees(this, reviewRuns);
    this.workspaceProtection = new WorkspaceProtection(this.db, file, action => this.atomic(action),
      (id, root) => this.worktrees.assertWorkspace(id, root));
    this.reviews = new TaskReviews(this.db, this);
  }

  close(): void { this.db.close(); }

  /**
   * Append one logical task event with a monotonic per-task eventId.
   *
   * When `sourceRef` is set and already stored for this task, the event is a
   * replay of something already recorded: nothing is inserted and the existing
   * event is returned (idempotent dedup, contract :150). Otherwise the eventId
   * is allocated as MAX(event_id)+1 for the task inside the current
   * transaction.
   */
  appendTaskEvent(event: Omit<StoredTaskEvent, "eventId"> & { eventId?: number }): StoredTaskEvent {
    return this.transaction(() => this.appendTaskEventInTransaction(event));
  }

  /** Transaction-aware core of appendTaskEvent; caller must hold a transaction. */
  private appendTaskEventInTransaction(event: Omit<StoredTaskEvent, "eventId"> & { eventId?: number }): StoredTaskEvent {
    if (event.sourceRef) {
      const existing = this.db.prepare("SELECT * FROM task_events WHERE task_id = ? AND source_ref = ?").get(event.taskId, event.sourceRef) as Record<string, unknown> | undefined;
      if (existing) return eventRowToEvent(existing);
    }
    if (event.eventId === undefined) {
      const row = this.db.prepare("SELECT COALESCE(MAX(event_id), 0) + 1 AS next FROM task_events WHERE task_id = ?").get(event.taskId) as { next: number };
      event.eventId = Number(row.next);
    }
    this.db.prepare(`INSERT INTO task_events (task_id, event_id, attempt_id, type, occurred_at, observed_at, actor, payload_json, source_ref)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      event.taskId, event.eventId, event.attemptId ?? null, event.type, event.occurredAt, event.observedAt,
      event.actor, JSON.stringify(event.payload ?? {}), event.sourceRef ?? null,
    );
    const stored = this.db.prepare("SELECT * FROM task_events WHERE task_id = ? AND event_id = ?").get(event.taskId, event.eventId) as Record<string, unknown>;
    return eventRowToEvent(stored);
  }

  /**
   * Mirror per-attempt journal events into the persistent task event stream.
   *
   * Each journal event keeps its per-attempt sequence as the dedup key
   * (`attemptId:type:journal:seq`), so re-syncing the same native event never
   * produces a second logical event. Returns the events actually appended
   * (replays are omitted), in journal order.
   */
  mirrorJournalEvents(taskId: string, events: Array<{ seq: number; type: string; createdAt: string; metadata?: Record<string, unknown>; contentText?: string }>, context: { attemptId: string; actor: string; observedAt?: string; contentText?: string }): StoredTaskEvent[] {
    // One immediate transaction for the whole batch: the existence probe and
    // the insert are serialized against other writers, so a concurrent mirror
    // of the same journal events cannot double-insert (the unique source_ref
    // index remains the last-resort guard).
    return this.transaction(() => {
      const appended: StoredTaskEvent[] = [];
      for (const event of events) {
        const nativeSeq = Number(event.seq);
        const sourceRef = `${context.attemptId}:${event.type}:journal:${nativeSeq}`;
        const existing = this.db.prepare("SELECT 1 AS one FROM task_events WHERE task_id = ? AND source_ref = ?").get(taskId, sourceRef);
        if (existing !== undefined) continue; // replay of an already-mirrored native event
        const metadata = event.metadata ?? {};
        // Preserve the caller-visible content: journal metadata may carry text,
        // but native messages often carry content arrays (T2-R2). The per-event
        // contentText (resolved from THAT message) wins; the batch-level
        // context fallback exists only for callers that cannot resolve it, and
        // never re-attributes one message's text to another event.
        const text = typeof metadata.text === "string" && metadata.text.trim() ? metadata.text
          : typeof event.contentText === "string" && event.contentText.trim() ? event.contentText
          : context.contentText;
        appended.push(this.appendTaskEventInTransaction({
          taskId, attemptId: context.attemptId, type: event.type,
          occurredAt: event.createdAt, observedAt: context.observedAt ?? new Date().toISOString(),
          actor: context.actor,
          payload: { ...metadata, nativeEventSeq: nativeSeq, text: text ?? null },
          sourceRef,
        }));
      }
      return appended;
    });
  }

  /**
   * Read the persistent event stream for a task, ascending by eventId.
   *
   * afterEventId is exclusive (0 = from the beginning); limit is bounded to
   * 200 per the events contract. Read-only: it writes nothing.
   *
   * nextEventId is the resumption cursor for THIS page (contract :27): the
   * last eventId actually returned, so a consumer paging with it can never
   * skip unread events. An empty page keeps the caller's afterEventId (the
   * stream simply has nothing more at that position), and an empty stream
   * yields 0. The stream-wide high-water mark is not a consumer cursor;
   * conflating the two silently skipped events between the last page and
   * the tail (T2-R6).
   */
  listTaskEvents(taskId: string, options: { afterEventId?: number; limit?: number } = {}): { events: StoredTaskEvent[]; nextEventId: number } {
    const after = Math.max(0, Math.floor(options.afterEventId ?? 0));
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 200);
    const rows = this.db.prepare(`SELECT * FROM task_events WHERE task_id = ? AND event_id > ? ORDER BY event_id ASC LIMIT ?`)
      .all(taskId, after, limit) as Array<Record<string, unknown>>;
    const events = rows.map(eventRowToEvent);
    // Resume from the last event this page actually delivered; a short or
    // empty page re-offers the caller's position.
    const last = events.length ? events[events.length - 1]!.eventId : after;
    return { events, nextEventId: last };
  }

  /** Whether the task has any persistent event with eventId > afterEventId. */
  hasTaskEventAfter(taskId: string, afterEventId: number): boolean {
    const row = this.db.prepare("SELECT 1 AS one FROM task_events WHERE task_id = ? AND event_id > ? LIMIT 1").get(taskId, Math.max(0, Math.floor(afterEventId))) as { one: number } | undefined;
    return row !== undefined;
  }

  /**
   * The two outcome facts for one attempt, in stream order: its recorded result
   * and its confirmed native stop. Selected by task and attempt on the server,
   * so a task with a long event history never hides the current attempt's
   * outcome behind the first page of the stream (F2).
   */
  attemptOutcomeEvents(taskId: string, attemptId: string): StoredTaskEvent[] {
    const rows = this.db.prepare(`SELECT * FROM task_events WHERE task_id = ? AND attempt_id = ? AND type IN ('result','native_stop_confirmed','cancelled','failed','task_closed') ORDER BY event_id ASC LIMIT 200`)
      .all(taskId, attemptId) as Array<Record<string, unknown>>;
    return rows.map(eventRowToEvent);
  }

  createOrGet(task: Omit<StoredTask, "createdAt" | "updatedAt"> & { createdAt?: string }): { task: StoredTask; created: boolean } {
    return this.transaction(() => {
      const existing = this.get(task.taskId);
      if (existing) return { task: existing, created: false };
      assertNoPendingBaseline(this.db, task.taskId);
      this.recoveries.assertOpen(task.taskId);
      this.worktrees.assertCreation(task.taskId, task.workspace);
      const now = task.createdAt ?? new Date().toISOString();
      // Every legitimate creation path must produce the initial revision and
      // task_received inside the same transaction (T2-R5); idempotent replays
      // (the row already exists) never rewrite either.
      const revision = task.revision ?? newRevisionToken();
      this.db.prepare(`INSERT INTO tasks (task_id, message_id, objective, workspace, state, created_at, updated_at, last_message_id, report_json, cancel_note,
        review_note, reviewed_at, constraints_json, acceptance_commands_json, session_id, runtime_source, attempt_id, attempt, last_event_seq, artifacts_json, evidence_json, blocking_reason, submission_hash, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        task.taskId, task.messageId, task.objective, task.workspace ?? null, task.state, now, now,
        task.lastMessageId ?? task.messageId, json(task.report), task.cancelNote ?? null,
        task.reviewNote ?? null, task.reviewedAt ?? null, json(task.constraints), json(task.acceptanceCommands),
        task.sessionId ?? null, task.runtimeSource ?? null, task.attemptId ?? null, task.attempt ?? null, task.lastEventSeq ?? null,
        json(task.artifacts), json(task.evidence), task.blockingReason ?? null, task.submissionHash ?? null, revision,
      );
      const stored = this.get(task.taskId)!;
      this.saveAttempt(stored);
      this.appendTaskEventInTransaction({
        taskId: task.taskId, attemptId: null, type: "task_received",
        occurredAt: stored.updatedAt, observedAt: stored.updatedAt, actor: "codex",
        payload: { objective: stored.objective.length > 120 ? `${stored.objective.slice(0, 117)}...` : stored.objective, workspace: stored.workspace ?? null },
        sourceRef: null,
      });
      return { task: stored, created: true };
    });
  }

  get(taskId: string): StoredTask | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    return row ? rowToTask(row) : undefined;
  }

  /**
   * Read the stored contract for a task.
   *
   * A plain read: it initializes nothing, migrates nothing, repairs nothing and
   * never backfills a contract for a task that has none. A row that parses but
   * no longer verifies is reported as an integrity failure, which is not the
   * same answer as "this task has no contract".
   */
  getContract(taskId: string): TaskContractRead {
    const row = this.db.prepare("SELECT * FROM task_contracts WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    if (!row) return { state: "absent" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(row.contract_json));
    } catch {
      return { state: "integrity_failure", integrity: { problem: "shape", detail: "the stored contract is not valid JSON" } };
    }
    const verified = verifyPersistedContract({
      taskId: String(row.task_id),
      agreementVersion: String(row.agreement_version),
      contractHash: String(row.contract_hash),
      schemaVersion: String(row.schema_version),
      contract: parsed,
      requestedMaxAttempts: Number(row.requested_max_attempts),
      policyMaxAttempts: Number(row.policy_max_attempts),
      effectiveMaxAttempts: Number(row.effective_max_attempts),
      createdAt: String(row.created_at),
    });
    if (!verified.ok) return { state: "integrity_failure", integrity: verified.integrity };
    const task = this.db.prepare("SELECT workspace,contract_dispatch FROM tasks WHERE task_id=?").get(taskId);
    const admission = this.collaboration.getTaskAdmission(taskId);
    if ((task?.contract_dispatch === 1 || "execution" in verified.record.contract) && !admission) return { state: "integrity_failure", integrity: { problem: "identity", detail: "the dispatch admission is missing" } };
    if (admission && (admission.contractHash !== verified.record.contractHash || admission.workspace.id !== verified.record.contract.workspaceId || admission.workspace.realPath !== task?.workspace)) return { state: "integrity_failure", integrity: { problem: "identity", detail: "the dispatch admission does not match the stored task and contract" } };
    return { state: "found", record: verified.record };
  }

  /**
   * Create a task and its initial contract as one unit.
   *
   * The submitted contract is validated and normalized here, and the digest is
   * computed from that normalized content, so a caller cannot pass a digest
   * that does not describe what is being stored. Idempotency is then decided by
   * comparing computed digests, never by a caller-supplied value.
   *
   * The task row, the attempt snapshot and the contract are written inside a
   * single transaction, so a failure leaves neither half behind. Idempotency is
   * decided by the primary key rather than by a prior read: the insert either
   * wins or conflicts, and only the winner writes a contract. Two connections
   * racing on one task id therefore cannot both create it, and no nested
   * transaction is needed.
   */
  createTaskWithContract(
    task: Omit<StoredTask, "createdAt" | "updatedAt" | "objective"> & { createdAt?: string; objective?: string },
    submitted: unknown,
    policy: TaskContractPolicy,
    admissionPolicy?: ModelPolicy,
    admissionExecutor: "workbuddy" | "dsh" = "workbuddy",
  ): TaskContractCreateResult {
    // Validation happens before the transaction opens, so a rejected contract
    // cannot leave a partial write behind.
    const validated = validateSupportedTaskContract(submitted);
    if (!validated.ok) return { status: "rejected", rejection: validated.rejection };
    const contract = validated.contract;
    const contractHash = validated.contractHash;
    if ("execution" in contract && !admissionPolicy) return { status: "rejected", rejection: { code: "invalid_value", field: "collaboration", message: "vnext-2 requires trusted dispatch admission, not storage-only approval." } };

    if (contract.taskId !== task.taskId) {
      return { status: "rejected", rejection: { code: "task_mismatch", field: "taskId", message: "The contract belongs to another task." } };
    }
    // The objective is one fact recorded in two places; it may be omitted (it is
    // then derived from the contract) but it may not contradict it.
    if (task.objective !== undefined && task.objective !== contract.objective) {
      return { status: "rejected", rejection: { code: "objective_mismatch", field: "objective", message: "The task objective and the contract objective must be the same fact." } };
    }
    const objective = contract.objective;

    return this.transaction(() => {
      const now = task.createdAt ?? new Date().toISOString();
      this.recoveries.assertOpen(task.taskId);
      if (!this.get(task.taskId)) {
        assertNoPendingBaseline(this.db, task.taskId);
        this.worktrees.assertCreation(task.taskId, task.workspace, contract);
      }
      // Same T2-R5 invariant as createOrGet: the winning creator writes the
      // initial revision in the same transaction; conflicting/existing rows
      // are returned untouched.
      const revision = task.revision ?? newRevisionToken();
      const inserted = this.db.prepare(`INSERT INTO tasks (task_id, message_id, objective, workspace, state, created_at, updated_at, last_message_id, report_json, cancel_note,
        review_note, reviewed_at, constraints_json, acceptance_commands_json, session_id, runtime_source, attempt_id, attempt, last_event_seq, artifacts_json, evidence_json, blocking_reason, submission_hash, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO NOTHING`).run(
        task.taskId, task.messageId, objective, task.workspace ?? null, task.state, now, now,
        task.lastMessageId ?? task.messageId, json(task.report), task.cancelNote ?? null,
        task.reviewNote ?? null, task.reviewedAt ?? null, json(task.constraints), json(task.acceptanceCommands),
        task.sessionId ?? null, task.runtimeSource ?? null, task.attemptId ?? null, task.attempt ?? null, task.lastEventSeq ?? null,
        json(task.artifacts), json(task.evidence), task.blockingReason ?? null, task.submissionHash ?? null, revision,
      );
      if (Number(inserted.changes) > 0) {
        if (admissionPolicy) {
          const currentPolicy = this.collaboration.currentPolicy(admissionPolicy);
          if (currentPolicy.version !== admissionPolicy.version) throw new AdmissionError("POLICY_CHANGED", "The dispatch policy changed before task creation.");
          const admission = this.collaboration.saveTaskAdmission(task.taskId, contract, contractHash, currentPolicy, admissionExecutor);
          if (task.workspace !== admission.workspace.realPath) throw new AdmissionError("WORKSPACE_CONFLICT", "The task directory differs from its registered workspace.");
          this.db.prepare("UPDATE tasks SET contract_dispatch=1 WHERE task_id=?").run(task.taskId);
        }
        const stored = this.get(task.taskId)!;
        this.saveAttempt(stored);
        this.appendTaskEventInTransaction({
          taskId: task.taskId, attemptId: null, type: "task_received",
          occurredAt: stored.updatedAt, observedAt: stored.updatedAt, actor: "codex",
          payload: { objective: stored.objective.length > 120 ? `${stored.objective.slice(0, 117)}...` : stored.objective, workspace: stored.workspace ?? null },
          sourceRef: null,
        });
        const record = persistedTaskContract(contract, contractHash, now, policy);
        this.db.prepare(`INSERT INTO task_contracts (task_id, agreement_version, contract_hash, schema_version, contract_json,
          requested_max_attempts, policy_max_attempts, effective_max_attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          record.taskId, record.agreementVersion, record.contractHash, record.schemaVersion, JSON.stringify(record.contract),
          record.requestedMaxAttempts, record.policyMaxAttempts, record.effectiveMaxAttempts, record.createdAt,
        );
        const written = this.getContract(task.taskId);
        if (written.state !== "found") throw new Error("The contract just written did not verify");
        return { status: "created", task: stored, record: written.record };
      }
      const existing = this.get(task.taskId)!;
      const read = this.getContract(task.taskId);
      if (read.state === "absent") return { status: "task_without_contract", task: existing };
      // A stored contract that no longer verifies must not be compared by its
      // recorded digest and then reported as "the same terms".
      if (read.state === "integrity_failure") {
        return { status: "rejected", rejection: { code: "invalid_value", field: "contractHash", message: `The stored contract failed integrity: ${read.integrity.problem}.` } };
      }
      if (read.record.contractHash !== contractHash) return { status: "conflict", task: existing, record: read.record };
      return { status: "existing_same", task: existing, record: read.record };
    });
  }

  listTasks(options: { state?: TaskState; states?: TaskState[]; limit?: number; offset?: number } = {}): StoredTask[] {
    const states = options.states ?? (options.state ? [options.state] : []);
    const rows = this.db.prepare(`SELECT * FROM tasks ${states.length ? `WHERE state IN (${states.map(() => "?").join(",")})` : ""}
      ORDER BY updated_at DESC, task_id ASC LIMIT ? OFFSET ?`).all(...states, boundedLimit(options.limit ?? 100), Math.max(0, Math.floor(options.offset ?? 0))) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  /**
   * Oldest-first in-flight tasks for the background convergence pump
   * (`src/task-convergence.ts`). `listTasks` keeps its documented
   * `updated_at DESC` order for the MCP list; this read exists because a pump
   * that always looked at the newest rows would starve the task whose record
   * stopped moving — exactly the A10 symptom. Read-only: no write, no repair.
   */
  listConvergenceCandidates(states: readonly TaskState[], limit: number): StoredTask[] {
    const boundedStates = states.filter((state): state is TaskState => typeof state === "string" && state.length > 0);
    if (!boundedStates.length) return [];
    // Both background pumps call the WorkBuddy coordinator. Exclude Harness
    // before LIMIT so a long-running DSH request never takes a desktop slot.
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE state IN (${boundedStates.map(() => "?").join(",")})
      AND runtime_source IS NOT 'dsh'
      AND NOT EXISTS (SELECT 1 FROM dsh_attempt_bindings b WHERE b.attempt_id = tasks.attempt_id)
      ORDER BY updated_at ASC, task_id ASC LIMIT ?`).all(...boundedStates, boundedLimit(Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map(rowToTask);
  }

  /**
   * Stage read path for the stable list contract: `created_at` ascending with
   * `task_id` as the tiebreaker, bounded by a keyset cursor instead of an
   * offset, so concurrent updates cannot shift rows between pages.
   *
   * This deliberately does not replace listTasks: the existing MCP list keeps
   * its updated_at DESC + offset behaviour unchanged, and callers must not
   * silently switch between the two orders. createdAt is compared as stored
   * text; every writer in this build stores Date.toISOString() values, so the
   * byte order is the chronological order.
   *
   * Read-only: it writes nothing, never repairs stored timestamps and never
   * touches the filesystem.
   */
  listRecentTasks(limit: number): StoredTask[] {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 500);
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC, task_id DESC LIMIT ?").all(bounded) as Array<Record<string, unknown>>;
    return rows.reverse().map(rowToTask);
  }

  listTasksByCreatedCursor(options: { limit: number; afterTaskId?: string }): { tasks: StoredTask[]; anchorFound: boolean } {
    const bounded = Math.min(Math.max(Math.floor(options.limit), 1), 500);
    if (options.afterTaskId === undefined) {
      const rows = this.db.prepare("SELECT * FROM tasks ORDER BY created_at ASC, task_id ASC LIMIT ?").all(bounded) as Array<Record<string, unknown>>;
      return { tasks: rows.map(rowToTask), anchorFound: true };
    }
    const anchor = this.db.prepare("SELECT created_at FROM tasks WHERE task_id = ?").get(options.afterTaskId) as { created_at: string } | undefined;
    if (!anchor) return { tasks: [], anchorFound: false };
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE created_at > ? OR (created_at = ? AND task_id > ?)
      ORDER BY created_at ASC, task_id ASC LIMIT ?`).all(anchor.created_at, anchor.created_at, options.afterTaskId, bounded) as Array<Record<string, unknown>>;
    return { tasks: rows.map(rowToTask), anchorFound: true };
  }

  /**
   * Whether at least one task sorts strictly after the cursor row.
   *
   * The read is one indexed lookup, so the list entry can promise "there is
   * another page" only when one really exists; a full final page then ends
   * with nextAfterTaskId null instead of a cursor the client must try once
   * and learn was empty.
   */
  hasTaskAfterCursor(afterTaskId: string): boolean {
    const anchor = this.db.prepare("SELECT created_at FROM tasks WHERE task_id = ?").get(afterTaskId) as { created_at: string } | undefined;
    if (!anchor) return false;
    const row = this.db.prepare(`SELECT 1 AS one FROM tasks WHERE created_at > ? OR (created_at = ? AND task_id > ?) LIMIT 1`)
      .get(anchor.created_at, anchor.created_at, afterTaskId) as { one: number } | undefined;
    return row !== undefined;
  }

  /** Reserve before spawning a worker, atomically across MCP processes. */
  beginAttempt(taskId: string, reservation: AttemptReservation): StoredTask {
    if (!reservation.attemptId || !reservation.messageId) throw new Error("Attempt and message identity are required");
    return this.transaction(() => {
      this.recoveries.assertOpen(taskId);
      this.dshBindings.assertNoOpen(taskId);
      const current = this.get(taskId);
      if (!current) throw new Error(`Unknown task: ${taskId}`);
      if (reservation.expectedAttemptId !== undefined && (current.attemptId ?? null) !== reservation.expectedAttemptId) throw new AdmissionError("STALE_ATTEMPT", "The attempt changed before reservation.");
      if (reservation.expectedRevision !== undefined && (current.revision ?? null) !== reservation.expectedRevision) throw new AdmissionError("STALE_REVISION", "The task changed before reservation.");
      if (["accepted", "cancelled"].includes(current.state)) throw new AdmissionError("CANCELLED_TERMINAL", "Closed workflows cannot start another attempt.");
      if (current.state === "working" || (current.state === "queued" && current.attemptId)) {
        throw new Error(`Task ${taskId} already has an active attempt`);
      }
      if (this.db.prepare("SELECT attempt_id FROM task_attempts WHERE attempt_id = ?").get(reservation.attemptId)) {
        throw new Error(`Attempt identity already exists: ${reservation.attemptId}`);
      }
      const history = this.db.prepare("SELECT COALESCE(MAX(attempt), 0) AS last_attempt FROM task_attempts WHERE task_id = ?").get(taskId) as { last_attempt: number };
      const attemptNumber = Math.max(current.attempt ?? 0, Number(history.last_attempt)) + 1;
      const contract = this.getContract(taskId);
      if (contract.state === "integrity_failure") throw new AdmissionError("CONTRACT_INTEGRITY", "The stored contract failed integrity verification.");
      if (contract.state === "found") {
        if (["accepted", "cancelled"].includes(current.state)) throw new AdmissionError("CANCELLED_TERMINAL", "Closed contract tasks cannot start another attempt.");
        if (attemptNumber > contract.record.effectiveMaxAttempts) throw new AdmissionError("ATTEMPT_LIMIT", "The immutable contract attempt limit was reached.");
      }
      const admission = this.collaboration.getTaskAdmission(taskId);
      if (admission) {
        if (admission.execution.executorId === "dsh") {
          const binding = this.dshBindings.get(reservation.attemptId);
          if (!binding || !binding.runOpen || binding.taskId !== taskId || binding.sessionId !== reservation.sessionId || reservation.runtimeSource !== "dsh") throw new AdmissionError("EXECUTOR_UNAVAILABLE", "DSH attempts require their original adapter reservation.");
        } else if (reservation.runtimeSource === "dsh") throw new AdmissionError("EXECUTOR_UNAVAILABLE", "A WorkBuddy admission cannot become a DSH attempt.");
        if (contract.state !== "found" || contract.record.contractHash !== admission.contractHash) throw new AdmissionError("CONTRACT_INTEGRITY", "The task admission no longer matches its contract.");
        const workspace = this.collaboration.getWorkspace(contract.record.contract.workspaceId);
        if (workspace.realPath !== current.workspace || workspace.device !== admission.workspace.device || workspace.inode !== admission.workspace.inode) throw new AdmissionError("WORKSPACE_CONFLICT", "The task directory identity changed.");
        enforceModelPolicy(admission.policy, admission.execution);
        const policy = this.collaboration.currentPolicy(admission.policy);
        enforceModelPolicy(policy, admission.execution);
        if (attemptNumber > policy.maxAttempts || contract.record.contract.timeoutSeconds > policy.maxTimeoutSeconds) throw new AdmissionError("POLICY_CHANGED", "The current policy no longer admits this attempt.");
        const observed = reservation.modelObservation;
        if (!current.sessionId || reservation.sessionId !== current.sessionId) throw new AdmissionError("MODEL_BINDING_CHANGED", "The contract session changed before attempt reservation.");
        verifySelectedModel(admission.execution, observed, current.sessionId, admission.policy.requireFree || policy.requireFree);
        this.collaboration.saveAttempt({ taskId, attemptId: reservation.attemptId, model: observed, deadlineAt: new Date(Date.now() + contract.record.contract.timeoutSeconds * 1000).toISOString() });
      }
      const updated = this.writeUpdate(current, {
        state: reservation.state ?? "queued", attemptId: reservation.attemptId, attempt: attemptNumber,
        messageId: reservation.messageId, lastMessageId: reservation.messageId,
        // Rework keeps the bound conversation; never silently discover another.
        sessionId: reservation.sessionId ?? current.sessionId ?? null,
        runtimeSource: reservation.runtimeSource ?? current.runtimeSource ?? null,
        acceptanceCommands: reservation.acceptanceCommands === undefined ? current.acceptanceCommands : [...new Set([...(current.acceptanceCommands ?? []), ...reservation.acceptanceCommands])],
        lastEventSeq: 0, artifacts: [], evidence: [], report: null,
        blockingReason: null, reviewNote: null, reviewedAt: null, cancelNote: null,
        // T2-R2: the new attempt's evidence starts empty. A previous round's
        // stop digest (stopped=true) must never suppress this round's
        // native_stop_confirmed.
        runEvidenceDigest: null,
      }, { suppressFactEvents: true });
      // The lifecycle event is written exactly once here (T2-R2): the
      // writeUpdate above resets per-attempt facts but must not also emit an
      // attempt_queued for the same reservation.
      this.appendTaskEventInTransaction({
        taskId, attemptId: reservation.attemptId,
        type: attemptNumber > 1 ? "rework_requested" : "attempt_queued",
        occurredAt: updated.updatedAt, observedAt: updated.updatedAt, actor: "codex",
        payload: { attempt: attemptNumber, attemptId: reservation.attemptId },
        sourceRef: null,
      });
      return updated;
    });
  }

  update(taskId: string, patch: TaskUpdate): StoredTask {
    return this.transaction(() => {
      const current = this.get(taskId);
      if (!current) throw new Error(`Unknown task: ${taskId}`);
      return this.writeUpdate(current, patch);
    });
  }

  /** A late old worker cannot overwrite a newer rework attempt. */
  updateAttempt(taskId: string, attemptId: string, patch: Omit<TaskUpdate, "attemptId" | "attempt">, options: { expectedStates?: TaskState[]; preserveTerminal?: boolean } = {}): { task: StoredTask; applied: boolean } {
    return this.transaction(() => {
      const current = this.get(taskId);
      if (!current) throw new Error(`Unknown task: ${taskId}`);
      if (current.attemptId !== attemptId) return { task: current, applied: false };
      if (options.expectedStates && !options.expectedStates.includes(current.state)) return { task: current, applied: false };
      if (options.preserveTerminal !== false && (current.state === "accepted" || current.state === "cancelled") && patch.state !== undefined && patch.state !== current.state) {
        return { task: current, applied: false };
      }
      if (patch.lastEventSeq != null && patch.lastEventSeq < (current.lastEventSeq ?? 0)) return { task: current, applied: false };
      return { task: this.writeUpdate(current, patch), applied: true };
    });
  }

  /**
   * Accept the reviewed attempt and close the task as one transaction
   * (T2-R4): the accepted state, review facts and the terminal task_closed
   * event commit together or not at all, so a crash between them can never
   * leave an accepted task without its closure event.
   */
  acceptAttempt(taskId: string, attemptId: string, patch: Omit<TaskUpdate, "attemptId" | "attempt">, closedEvent: { type: "task_closed"; occurredAt: string; actor: string; payload: Record<string, unknown>; sourceRef: string | null }, options: { expectedStates?: TaskState[]; reviewId?: string; expectedRevision?: string | null } = {}): { task: StoredTask; applied: boolean } {
    return this.transaction(() => {
      const current = this.get(taskId);
      if (!current) throw new Error(`Unknown task: ${taskId}`);
      if (current.attemptId !== attemptId) return { task: current, applied: false };
      if (options.expectedStates && !options.expectedStates.includes(current.state)) return { task: current, applied: false };
      this.workspaceProtection.assertAcceptance(taskId, attemptId);
      this.reviews.assertAcceptance(current, options.reviewId, options.expectedRevision);
      const task = this.writeUpdate(current, patch);
      this.appendTaskEventInTransaction({
        taskId, attemptId, type: closedEvent.type,
        occurredAt: closedEvent.occurredAt, observedAt: task.updatedAt, actor: closedEvent.actor,
        payload: closedEvent.payload, sourceRef: closedEvent.sourceRef,
      });
      return { task, applied: true };
    });
  }

  listAttempts(taskId: string): StoredAttempt[] {
    const rows = this.db.prepare("SELECT snapshot_json FROM task_attempts WHERE task_id = ? ORDER BY attempt ASC").all(taskId) as Array<{ snapshot_json: string }>;
    return rows.map((row) => JSON.parse(row.snapshot_json) as StoredAttempt);
  }

  /**
   * The per-attempt model declarations the gateway actually recorded, newest
   * first. Routing evidence reports how many exist so "an execution declared a
   * selection" stops being a constant: it is read from the admissions rows the
   * coordinator wrote, and each one is digest-checked before it is counted.
   * A row that fails its digest is skipped and counted instead of being shown.
   */
  listSelectionObservations(limit = 20): { observations: SelectionObservation[]; skipped: number } {
    const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db.prepare(`SELECT a.body_json, a.digest, a.task_id, t.runtime_source FROM task_attempt_admissions a
      LEFT JOIN tasks t ON t.task_id = a.task_id ORDER BY a.rowid DESC LIMIT ?`).all(bounded) as Array<Record<string, unknown>>;
    const observations: SelectionObservation[] = [];
    let skipped = 0;
    for (const row of rows) {
      try {
        const value = JSON.parse(String(row.body_json)) as {
          taskId?: unknown; attemptId?: unknown;
          model?: { sessionId?: unknown; modelId?: unknown; selectedModel?: unknown; observedAt?: unknown };
        };
        const canonical = createHash("sha256").update(JSON.stringify(value)).digest("hex");
        if (canonical !== row.digest) { skipped += 1; continue; }
        const model = value.model;
        if (!model || typeof model.modelId !== "string" || typeof model.observedAt !== "string") { skipped += 1; continue; }
        observations.push({
          taskId: String(value.taskId ?? row.task_id),
          attemptId: String(value.attemptId ?? ""),
          executor: typeof row.runtime_source === "string" ? row.runtime_source : null,
          sessionId: String(model.sessionId ?? ""),
          modelId: model.modelId,
          selectedModel: typeof model.selectedModel === "string" ? model.selectedModel : model.modelId,
          observedAt: model.observedAt,
        });
      } catch { skipped += 1; }
    }
    return { observations, skipped };
  }

  addMessages(taskId: string, messages: LocalMessage[]): number {
    const current = this.get(taskId);
    if (!current) throw new Error(`Unknown task: ${taskId}`);
    const statement = this.db.prepare(`INSERT OR IGNORE INTO messages (task_id, attempt_id, message_id, role, content_json, msg_type, created_at, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    return this.transaction(() => {
      let inserted = 0;
      for (const message of messages) {
        const attemptId = typeof message.metadata?.attemptId === "string" ? message.metadata.attemptId : current.attemptId ?? "";
        const result = statement.run(taskId, attemptId, message.message_id, message.role, JSON.stringify(message.content ?? []), message.msg_type ?? null, message.created_at ?? null, JSON.stringify(message));
        if (Number(result.changes) > 0) inserted += 1;
      }
      return inserted;
    });
  }

  /** Read recent events for the current attempt, with history explicitly selectable. */
  listMessages(taskId: string, limit = 100, attemptId?: string): LocalMessage[] {
    const selectedAttempt = attemptId ?? this.get(taskId)?.attemptId ?? "";
    const rows = this.db.prepare(`SELECT raw_json FROM (
      SELECT rowid AS message_order, raw_json FROM messages WHERE task_id = ? AND attempt_id = ? ORDER BY rowid DESC LIMIT ?
    ) ORDER BY message_order ASC`).all(taskId, selectedAttempt, boundedLimit(limit)) as Array<{ raw_json: string }>;
    return rows.map((row) => JSON.parse(row.raw_json) as LocalMessage);
  }

  private writeUpdate(current: StoredTask, patch: TaskUpdate, options: { suppressFactEvents?: boolean } = {}): StoredTask {
    this.recoveries.assertOpen(current.taskId);
    const merged = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), updatedAt: new Date().toISOString() };
    const before = taskFactSignature(current);
    const after = taskFactSignature(merged);
    const factChanged = before !== after;
    const revision = factChanged ? newRevisionToken() : merged.revision ?? null;
    this.db.prepare(`UPDATE tasks SET state = ?, message_id = ?, updated_at = ?, last_message_id = ?, report_json = ?, cancel_note = ?, review_note = ?, reviewed_at = ?,
      constraints_json = ?, acceptance_commands_json = ?, session_id = ?, runtime_source = ?, attempt_id = ?, attempt = ?, last_event_seq = ?, artifacts_json = ?, evidence_json = ?, blocking_reason = ?, revision = ?, run_evidence_digest = ? WHERE task_id = ?`).run(
      merged.state, merged.messageId, merged.updatedAt, merged.lastMessageId ?? null, json(merged.report), merged.cancelNote ?? null,
      merged.reviewNote ?? null, merged.reviewedAt ?? null, json(merged.constraints), json(merged.acceptanceCommands), merged.sessionId ?? null,
      merged.runtimeSource ?? null, merged.attemptId ?? null, merged.attempt ?? null, merged.lastEventSeq ?? null,
      json(merged.artifacts), json(merged.evidence), merged.blockingReason ?? null, revision, merged.runEvidenceDigest ?? null, current.taskId,
    );
    const updated = this.get(current.taskId)!;
    if (factChanged && !options.suppressFactEvents) {
      // One event per changed fact (T2-R2): a single patch may legitimately
      // cross several lifecycle facts (e.g. a result message both claims the
      // session and delivers the report), so each fact transition is recorded
      // with its contract semantic instead of one best-guess type.
      for (const event of taskFactEvents(current, merged, patch, updated)) {
        this.appendTaskEventInTransaction({
          taskId: current.taskId, attemptId: updated.attemptId ?? null,
          type: event.type, occurredAt: updated.updatedAt, observedAt: updated.updatedAt,
          actor: event.actor, payload: { patch: summarizeTaskPatch(patch), before, after }, sourceRef: null,
        });
      }
    }
    this.saveAttempt(updated);
    return updated;
  }

  private saveAttempt(task: StoredTask): void {
    if (!task.attemptId) return;
    const prior = this.db.prepare("SELECT snapshot_json FROM task_attempts WHERE attempt_id = ?").get(task.attemptId) as { snapshot_json: string } | undefined;
    const priorAttempt = prior ? JSON.parse(prior.snapshot_json) as StoredAttempt : undefined;
    if (priorAttempt && priorAttempt.taskId !== task.taskId) throw new Error("Attempt identity belongs to another task");
    const snapshot: StoredAttempt = {
      taskId: task.taskId, attemptId: task.attemptId, attempt: task.attempt ?? 1, messageId: task.messageId,
      sessionId: task.sessionId, runtimeSource: task.runtimeSource, state: task.state, lastEventSeq: task.lastEventSeq ?? 0,
      artifacts: task.artifacts ?? [], evidence: task.evidence ?? [], report: task.report,
      blockingReason: task.blockingReason, reviewNote: task.reviewNote, reviewedAt: task.reviewedAt, cancelNote: task.cancelNote,
      createdAt: priorAttempt?.createdAt ?? task.updatedAt, updatedAt: task.updatedAt,
    };
    this.db.prepare(`INSERT INTO task_attempts (attempt_id, task_id, attempt, snapshot_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(attempt_id) DO UPDATE SET snapshot_json = excluded.snapshot_json`).run(task.attemptId, task.taskId, snapshot.attempt, JSON.stringify(snapshot));
  }

  /** Trusted local composition seam; nested operations use savepoints. */
  atomic<T>(operation: () => T): T { return this.transaction(operation); }
  private transactionDepth = 0;
  private transaction<T>(operation: () => T): T {
    const depth = this.transactionDepth++, savepoint = `task_store_${depth}`;
    let started = false;
    try {
      this.db.exec(depth ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      started = true;
      const result = operation();
      this.db.exec(depth ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      if (started) {
        this.db.exec(depth ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK");
        if (depth) this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw error;
    } finally { this.transactionDepth--; }
  }
}

function json(value: unknown): string | null { return value == null ? null : JSON.stringify(value); }
function boundedLimit(value: number): number { return Math.min(Math.max(Math.floor(value), 1), 500); }
function optionalText(value: unknown): string | undefined { return value == null ? undefined : String(value); }
function optionalNumber(value: unknown): number | undefined { return value == null ? undefined : Number(value); }
function parseJson<T>(value: unknown): T | undefined { return value == null ? undefined : JSON.parse(String(value)) as T; }

function eventRowToEvent(row: Record<string, unknown>): StoredTaskEvent {
  return {
    taskId: String(row.task_id), eventId: Number(row.event_id), attemptId: optionalText(row.attempt_id) ?? null,
    type: String(row.type), occurredAt: String(row.occurred_at), observedAt: String(row.observed_at),
    actor: String(row.actor), payload: parseJson<Record<string, unknown>>(row.payload_json) ?? {},
    sourceRef: optionalText(row.source_ref) ?? null,
  };
}

/** Unguessable, non-time-derived revision token. */
function newRevisionToken(): string { return randomBytes(12).toString("base64url"); }

/**
 * Signature of the persisted facts that drive revision changes and fact
 * events: task-level state/identity plus attempt binding, report, review,
 * cancellation and blocking facts. Transient bookkeeping (lastMessageId,
 * lastEventSeq, updatedAt) is deliberately excluded so a pure sync poll does
 * not fabricate a fact change.
 *
 * T2-R1: the signature also covers the caller-facing acceptance conditions
 * (constraints, acceptanceCommands) — changing them changes what the operator
 * must verify — and the runEvidenceDigest of external run evidence (native
 * stop proof, report authentication), because that evidence changes the
 * view and the operator's next allowed action without touching a task row.
 */
function taskFactSignature(task: StoredTask): string {
  return JSON.stringify([
    task.state, task.attemptId, task.attempt, task.sessionId ?? null, task.runtimeSource ?? null,
    task.messageId, json(task.report) ?? null, task.cancelNote ?? null, task.reviewNote ?? null,
    task.reviewedAt ?? null, json(task.artifacts) ?? null, json(task.evidence) ?? null, task.blockingReason ?? null,
    json(task.constraints) ?? null, json(task.acceptanceCommands) ?? null, task.runEvidenceDigest ?? null,
  ]);
}

/**
 * The semantic lifecycle events for one writeUpdate patch, derived from
 * per-fact before/after comparisons (T2-R2). Each changed fact maps to at
 * most one contract event; blocked→blocked rewrites and non-input blockers
 * do not fabricate input_requested.
 */
function taskFactEvents(before: StoredTask, after: StoredTask, patch: TaskUpdate, updated: StoredTask): Array<{ type: string; actor: string }> {
  const events: Array<{ type: string; actor: string }> = [];
  const actor = after.runtimeSource === "dsh" ? "dsh" : "workbuddy";
  // Native claim: the verified session/runtime binding changed. beginAttempt
  // resets these fields with suppressFactEvents, so reaching here means the
  // caller supplied a real native identity.
  if (patch.sessionId !== undefined && (before.sessionId ?? null) !== (after.sessionId ?? null) && after.sessionId) {
    events.push({ type: "native_claimed", actor });
  } else if (patch.runtimeSource !== undefined && (before.runtimeSource ?? null) !== (after.runtimeSource ?? null) && after.runtimeSource) {
    events.push({ type: "native_claimed", actor });
  }
  if (patch.report !== undefined && (before.report ?? null) !== (after.report ?? null)) {
    events.push({ type: "report_received", actor });
  }
  if (patch.cancelNote !== undefined && (before.cancelNote ?? null) !== (after.cancelNote ?? null)) {
    events.push({ type: "cancel_requested", actor: "codex" });
  }
  if (patch.reviewedAt !== undefined && (before.reviewedAt ?? null) !== (after.reviewedAt ?? null)) {
    events.push({ type: "review_recorded", actor: "codex" });
  }
  // Input requests: only an explicit worker input request (patch hint
  // inputRequested, set by the sync waiting_input / blockedReason paths) is
  // an input request. A blocked report without that hint is a worker failure
  // and keeps the plain state-change semantic (T2-R2); unblocking (reason
  // cleared) is input_resolved.
  if (patch.blockingReason !== undefined && (before.blockingReason ?? null) !== (after.blockingReason ?? null)) {
    if (patch.blockingReason !== null && patch.blockingReason !== undefined && patch.state === "blocked" && patch.inputRequested === true) {
      events.push({ type: "input_requested", actor });
    } else if (patch.blockingReason === null && before.blockingReason && before.state === "blocked") {
      events.push({ type: "input_resolved", actor: "gateway" });
    }
  }
  if (patch.state !== undefined && before.state !== after.state) {
    events.push({ type: "task_state_changed", actor: "gateway" });
  }
  return events.length ? events : [{ type: "task_updated", actor: "gateway" }];
}

/** Compact, bounded patch summary for event payloads. */
function summarizeTaskPatch(patch: TaskUpdate): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) summary[key] = null;
    else if (key === "report") summary[key] = { status: (value as TaskReport).status ?? null, rawTextLength: (value as TaskReport).rawText?.length ?? 0 };
    else if (Array.isArray(value)) summary[key] = value.length;
    else if (typeof value === "string" && value.length > 120) summary[key] = `${value.slice(0, 117)}...`;
    else summary[key] = value;
  }
  return summary;
}

export function rowToTask(row: Record<string, unknown>): StoredTask {
  return {
    taskId: String(row.task_id), messageId: String(row.message_id), objective: String(row.objective), workspace: optionalText(row.workspace), submissionHash: optionalText(row.submission_hash),
    state: String(row.state) as TaskState, createdAt: String(row.created_at), updatedAt: String(row.updated_at), lastMessageId: optionalText(row.last_message_id),
    report: parseJson<TaskReport>(row.report_json), cancelNote: optionalText(row.cancel_note), reviewNote: optionalText(row.review_note), reviewedAt: optionalText(row.reviewed_at),
    constraints: parseJson<string[]>(row.constraints_json), acceptanceCommands: parseJson<string[]>(row.acceptance_commands_json),
    sessionId: optionalText(row.session_id), runtimeSource: optionalText(row.runtime_source), attemptId: optionalText(row.attempt_id), attempt: optionalNumber(row.attempt),
    lastEventSeq: optionalNumber(row.last_event_seq), artifacts: parseJson<string[]>(row.artifacts_json), evidence: parseJson<string[]>(row.evidence_json), blockingReason: optionalText(row.blocking_reason),
    revision: optionalText(row.revision), runEvidenceDigest: optionalText(row.run_evidence_digest),
  };
}
