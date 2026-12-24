import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";

export type ChoiceRequest = {
  groupId: string; groupDigest: string; choiceId: string; requestId: string;
  decisionVersion: 0; choice: "A" | "B" | "discard";
};
export type ChoiceRecord = {
  request: ChoiceRequest; state: "pending" | "decided"; decisionVersion: 1;
  reservedAt: string; decidedAt: string | null;
};

function conflict(): never { throw new AdmissionError("COMPARISON_CONFLICT", "请核对比较组、预览和原决定请求。"); }
function decided(): never { throw new AdmissionError("COMPARISON_DECIDED", "该比较组已有决定或正在处理，请先核对原回执。"); }
function corrupt(): never { throw new AdmissionError("COMPARISON_CORRUPT", "比较组决定记录无法核对，请保留现场。"); }

const uuid = (s: unknown) => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
const hex = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const timestamp = (s: unknown) => typeof s === "string" && s.length === 24 &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const digest = (record: ChoiceRecord) => operationDigest(["comparison-decision/1", record]);

function exact(value: object, names: string[]) {
  return value && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === names.length &&
    names.every(name => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      return field?.enumerable && "value" in field;
    });
}

function valid(request: ChoiceRequest) {
  return exact(request, ["groupId", "groupDigest", "choiceId", "requestId", "decisionVersion", "choice"]) &&
    uuid(request.groupId) && uuid(request.requestId) && hex(request.groupDigest) && hex(request.choiceId) &&
    request.decisionVersion === 0 && ["A", "B", "discard"].includes(request.choice);
}

function checked(request: ChoiceRequest): ChoiceRequest {
  try {
    if (valid(request)) return structuredClone(request);
  } catch { /* Only plain JSON requests are eligible. */ }
  return conflict();
}

// Check the redundant lookup keys against the body in the same snapshot.
// A displaced SQL key must never make an already reserved group look free.
function lookup(store: TaskStore, key: string, byRequest = false): ChoiceRecord | undefined {
  const db = store.database;
  try {
    const schema = db.prepare("SELECT type FROM sqlite_schema WHERE name='comparison_decisions'").get();
    if (!schema) return;
    if (schema.type !== "table") return corrupt();
    const match = byRequest ? "request_id=? OR json_extract(body,'$.request.requestId')=?"
      : "group_id=? OR json_extract(body,'$.request.groupId')=?";
    const rows = db.prepare("SELECT group_id,request_id,body,digest FROM comparison_decisions WHERE " + match +
      " LIMIT 2").all(key, key);
    if (!rows.length) return;
    const row = rows[0]!;
    if (rows.length !== 1 || typeof row.body !== "string") return corrupt();
    const record = JSON.parse(row.body) as ChoiceRecord;
    if (!exact(record, ["request", "state", "decisionVersion", "reservedAt", "decidedAt"]) ||
        !valid(record.request) || record.decisionVersion !== 1 || !timestamp(record.reservedAt) ||
        record.request.groupId !== row.group_id || record.request.requestId !== row.request_id ||
        !(record.state === "pending" && record.decidedAt === null ||
          record.state === "decided" && timestamp(record.decidedAt) && record.decidedAt! >= record.reservedAt) ||
        JSON.stringify(record) !== row.body || digest(record) !== row.digest) return corrupt();
    return record;
  } catch { return corrupt(); }
}

export function readChoice(store: TaskStore, groupId: string): ChoiceRecord | undefined {
  if (!uuid(groupId)) return conflict();
  return lookup(store, groupId);
}

// Both writes belong to the caller's transaction with the two worktree rows.
// There is no timeout, takeover or transition from pending back to unreserved.
export function reserveChoice(store: TaskStore, input: ChoiceRequest): ChoiceRecord {
  const request = checked(input);
  const db = store.database;
  if (!db.isTransaction) return conflict();
  if (readChoice(store, request.groupId)) return decided();
  if (lookup(store, request.requestId, true)) return conflict();
  const record: ChoiceRecord = { request, state: "pending", decisionVersion: 1,
    reservedAt: new Date().toISOString(), decidedAt: null };
  db.exec("CREATE TABLE IF NOT EXISTS comparison_decisions (" +
    "group_id TEXT PRIMARY KEY NOT NULL, request_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, digest TEXT NOT NULL)");
  const result = db.prepare("INSERT INTO comparison_decisions(group_id,request_id,body,digest) VALUES(?,?,?,?) " +
    "ON CONFLICT DO NOTHING").run(request.groupId, request.requestId, JSON.stringify(record), digest(record));
  if (result.changes !== 1) return conflict();
  return verifyWrite(store, record);
}

export function completeChoice(store: TaskStore, input: ChoiceRequest): ChoiceRecord {
  const request = checked(input);
  const db = store.database;
  if (!db.isTransaction) return conflict();
  const previous = readChoice(store, request.groupId);
  if (!previous || operationDigest(previous.request) !== operationDigest(request)) return conflict();
  if (previous.state !== "pending") return decided();
  const record: ChoiceRecord = { ...previous, state: "decided", decidedAt: new Date().toISOString() };
  const result = db.prepare("UPDATE comparison_decisions SET body=?,digest=? WHERE group_id=? AND request_id=? AND digest=?")
    .run(JSON.stringify(record), digest(record), request.groupId, request.requestId, digest(previous));
  if (result.changes !== 1) return conflict();
  return verifyWrite(store, record);
}

function verifyWrite(store: TaskStore, expected: ChoiceRecord) {
  const saved = readChoice(store, expected.request.groupId);
  return saved && digest(saved) === digest(expected) ? saved : corrupt();
}
