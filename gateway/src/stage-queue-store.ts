import { randomBytes } from "node:crypto";
import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import type { StageReference } from "./stage-handoffs.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";

export type StageTicket = {
  reference: StageReference;
  taskId: string;
  operationId: string;
  contractHash: string;
  collaborationId: string;
  sessionId: string | null;
  quoteDigest: string;
  expiresAt: number;
};
export type StageIntent = StageTicket & { reservedAt: number };

function refuse(code: string, message: string): never { throw new AdmissionError(code, message); }
const invalid = (): never => refuse("CONFIRMATION_REQUIRED", "请使用本阶段当前约定的一次性确认。");
const conflict = (): never => refuse("STAGE_INTENT_CONFLICT", "阶段或派工标识已使用，请核对原操作。");
const corrupt = (): never => refuse("STAGE_QUEUE_CORRUPT", "阶段确认或派工记录无法核对，请保留现场。");
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const id = (s: string) => typeof s === "string" && !!s.trim() && s.length <= 512 && !/[\x00-\x1f]/.test(s);

// Only the reviewed references and digests belong in the queue. In particular,
// never persist the caller's contract, quote, or plaintext confirmation token.
function checked(input: StageTicket): StageTicket {
  if (!input?.reference) return invalid();
  const { reference, taskId, operationId, contractHash, collaborationId, sessionId, quoteDigest, expiresAt } = input;
  const { id: plan, revision, stageId, draftId, isolationId, inputDigest, targetDigest } = reference;
  if (![plan, stageId, draftId, taskId, operationId, collaborationId].every(id) ||
      ![contractHash, quoteDigest, inputDigest, targetDigest].every(hash) ||
      !Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(expiresAt) ||
      (isolationId !== undefined && isolationId !== taskId) || (sessionId !== null && !id(sessionId))) return invalid();
  const ticket = {
    reference: { id: plan, revision, stageId, draftId, inputDigest, targetDigest, ...(isolationId ? { isolationId } : {}) },
    taskId, operationId, contractHash, collaborationId, sessionId, quoteDigest, expiresAt,
  };
  if (operationDigest(ticket) !== operationDigest(input)) return invalid();
  return ticket;
}

export class StageQueueStore {
  constructor(private readonly store: TaskStore, private readonly now: () => number = Date.now) {}

  private present() {
    const rows = this.store.database.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('stage_queue_tickets','stage_queue_intents')`).all();
    if (rows.length === 1) return corrupt();
    return rows.length === 2;
  }

  private available(ticket: StageTicket) {
    const { id, draftId, inputDigest } = ticket.reference;
    const prior = this.store.database.prepare(`SELECT 1 FROM stage_queue_intents WHERE
      (plan_id=? AND draft_id=? AND input_digest=?) OR task_id=? OR operation_id=? OR collaboration_id=? LIMIT 1`)
      .get(id, draftId, inputDigest, ticket.taskId, ticket.operationId, ticket.collaborationId);
    if (prior) return conflict();
  }

  issue(input: StageTicket): string {
    const ticket = checked(input);
    return this.store.atomic(() => {
      if (ticket.expiresAt <= this.now()) return refuse("CONFIRMATION_EXPIRED", "阶段确认已过期，请重新核对。");
      const db = this.store.database;
      if (!this.present()) db.exec(`
        CREATE TABLE stage_queue_tickets(
          confirmation_hash TEXT PRIMARY KEY NOT NULL, ticket_digest TEXT NOT NULL, consumed_at INTEGER);
        CREATE TABLE stage_queue_intents(
          confirmation_hash TEXT PRIMARY KEY NOT NULL REFERENCES stage_queue_tickets(confirmation_hash),
          body TEXT NOT NULL, digest TEXT NOT NULL,
          plan_id TEXT AS (json_extract(body,'$.reference.id')) NOT NULL,
          draft_id TEXT AS (json_extract(body,'$.reference.draftId')) NOT NULL,
          input_digest TEXT AS (json_extract(body,'$.reference.inputDigest')) NOT NULL,
          task_id TEXT AS (json_extract(body,'$.taskId')) NOT NULL UNIQUE,
          operation_id TEXT AS (json_extract(body,'$.operationId')) NOT NULL UNIQUE,
          collaboration_id TEXT AS (json_extract(body,'$.collaborationId')) NOT NULL UNIQUE,
          UNIQUE(plan_id,draft_id,input_digest))`);
      this.available(ticket);
      const confirmationId = randomBytes(32).toString("base64url");
      const key = operationDigest(confirmationId);
      db.prepare("INSERT INTO stage_queue_tickets(confirmation_hash,ticket_digest) VALUES(?,?)")
        .run(key, operationDigest([key, ticket]));
      return confirmationId;
    });
  }

  private verify(ticket: StageTicket, confirmationId: string, now: number) {
    if (typeof confirmationId !== "string" || !/^[\w-]{43}$/.test(confirmationId) || !this.present()) return invalid();
    const key = operationDigest(confirmationId);
    const digest = operationDigest([key, ticket]);
    const row = this.store.database.prepare("SELECT ticket_digest,consumed_at FROM stage_queue_tickets WHERE confirmation_hash=?").get(key);
    if (!row || row.ticket_digest !== digest) return invalid();
    if (row.consumed_at !== null) return refuse("CONFIRMATION_ALREADY_USED", "本次确认已使用，请查看原操作。");
    if (ticket.expiresAt <= now) return refuse("CONFIRMATION_EXPIRED", "阶段确认已过期，请重新核对。");
    this.available(ticket);
    return { key, digest };
  }

  assertTicket(ticket: StageTicket, confirmationId: string): void {
    this.verify(checked(ticket), confirmationId, this.now());
  }

  // Called by the new-send reservation hook. The nested savepoint is owned by
  // the same TaskStore transaction as the capacity slot and operation row.
  consume(input: StageTicket, confirmationId: string): void {
    const ticket = checked(input);
    // A previously committed send can still be "reserved" while awaiting a
    // host. Another connection must not attach a stage to it retroactively.
    const reserving = this.store.database.isTransaction;
    this.store.atomic(() => {
      const reservedAt = this.now();
      const { key, digest } = this.verify(ticket, confirmationId, reservedAt);
      const op = this.store.operations.get(ticket.operationId);
      const owner = this.store.operations.occupant();
      const binding = op?.binding as { contract?: unknown; sessionId?: unknown } | null;
      const actual = validateSupportedTaskContract(binding?.contract);
      if (!reserving || !op || op.kind !== "send" || op.state !== "reserved" || op.taskId !== ticket.taskId ||
          op.expectedAttemptId !== null || op.expectedRevision !== null || op.attemptId !== null ||
          owner?.operationId !== op.operationId || owner.taskId !== op.taskId || owner.executor !== op.executor ||
          !actual.ok || !("collaboration" in actual.contract) || actual.contractHash !== ticket.contractHash ||
          actual.contract.taskId !== ticket.taskId || actual.contract.collaboration.planId !== ticket.collaborationId ||
          actual.contract.execution.executorId !== op.executor || binding?.sessionId !== ticket.sessionId ||
          (op.executor === "dsh" && !ticket.sessionId) || this.store.get(ticket.taskId))
        return refuse("STAGE_RESERVATION_REQUIRED", "请在当前阶段原始派工预留时核对确认。");
      const db = this.store.database;
      const claimed = db.prepare(`UPDATE stage_queue_tickets SET consumed_at=?
        WHERE confirmation_hash=? AND ticket_digest=? AND consumed_at IS NULL`).run(reservedAt, key, digest);
      if (claimed.changes !== 1) return invalid();
      const intent: StageIntent = { ...ticket, reservedAt };
      db.prepare("INSERT INTO stage_queue_intents(confirmation_hash,body,digest) VALUES(?,?,?)")
        .run(key, JSON.stringify(intent), operationDigest([key, intent]));
    });
  }

  // A matching root objective alone cannot transfer queue evidence between
  // tasks or revisions. Old, independent U8 handoffs have neither association.
  assertSource(planId: string, draftId: string, inputDigest: string, taskId: string) {
    if (!this.present()) return;
    const rows = this.store.database.prepare(`SELECT i.confirmation_hash,i.body,i.digest,t.ticket_digest,t.consumed_at
      FROM stage_queue_intents i LEFT JOIN stage_queue_tickets t USING(confirmation_hash)
      WHERE i.task_id=? OR (i.plan_id=? AND i.draft_id=? AND i.input_digest=?)`)
      .all(taskId, planId, draftId, inputDigest);
    for (const intent of this.decode(planId, rows)) {
      if (intent.taskId !== taskId || intent.reference.draftId !== draftId ||
          intent.reference.inputDigest !== inputDigest) return conflict();
    }
  }

  intents(planId: string): StageIntent[] {
    if (!this.present()) return [];
    const rows = this.store.database.prepare(`SELECT i.confirmation_hash,i.body,i.digest,t.ticket_digest,t.consumed_at
      FROM stage_queue_intents i LEFT JOIN stage_queue_tickets t USING(confirmation_hash)
      WHERE i.plan_id=? ORDER BY i.rowid`).all(planId);
    return this.decode(planId, rows);
  }

  private decode(planId: string, rows: Record<string, unknown>[]): StageIntent[] {
    return rows.map(row => {
      try {
        const key = row.confirmation_hash;
        const intent: StageIntent = JSON.parse(String(row.body));
        const { reservedAt, ...ticket } = intent;
        if (checked(ticket).reference.id !== planId || !Number.isSafeInteger(reservedAt) ||
            reservedAt !== row.consumed_at || reservedAt >= ticket.expiresAt ||
            operationDigest([key, intent]) !== row.digest || operationDigest([key, ticket]) !== row.ticket_digest) return corrupt();
        return intent;
      } catch { return corrupt(); }
    });
  }
}
