import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";

type Database = TaskStore["database"];
type Mark = {input_id:string;task_id:string;request_digest:string;send_digest:string|null;decision_checksum:string|null;checksum:string};
type Entry = {inputId:string;sendDigest:string;decisionChecksum:string|null};
const hash = (value:unknown) => typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const seal = (task:string,id:string,request:string,send:string|null,decision:string|null=null) =>
  operationDigest(["cross-review-roster/1",task,id,request,send,decision]);

function stale():never {
  throw new AdmissionError("CROSS_REVIEW_STALE","交叉审查清单或原始记录不完整，请核对全部审查输入、派工与裁决。");
}
function check(ok:unknown):asserts ok { if (!ok) return stale(); }

function validate(row:Mark,task:string) {
  const {input_id:id,request_digest:request,send_digest:send}=row;
  check(row.task_id===task && task.trim() && typeof id==="string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) &&
    hash(request) && (send===null || hash(send)) &&
    (row.decision_checksum===null || (send!==null && hash(row.decision_checksum))) &&
    row.checksum===seal(task,id,request,send,row.decision_checksum));
}

function registered(db:Database,task:string,id:string) {
  const rows=db.prepare("SELECT * FROM cross_review_roster WHERE input_id=? LIMIT 2").all(id) as Mark[];
  check(rows.length===1 && rows[0]!.input_id===id);
  validate(rows[0]!,task);
  return rows[0]!;
}

// Each write belongs to the original claim transaction. Never rebuild a
// missing registration from a later, potentially incomplete set of receipts.
export function registerReviewInput(store:TaskStore,taskId:string,inputId:string,requestDigest:string):void {
  try {
    const db=store.database;
    check(db.isTransaction);
    db.exec(`CREATE TABLE IF NOT EXISTS cross_review_roster(
      input_id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, request_digest TEXT NOT NULL,
      send_digest TEXT, decision_checksum TEXT, checksum TEXT NOT NULL)`);
    const write=db.prepare(`INSERT INTO cross_review_roster(input_id,task_id,request_digest,checksum)
      SELECT input_id,?,request_digest,? FROM cross_review_inputs
      WHERE input_id=? AND request_digest=? AND state='preparing' AND body IS NULL AND digest IS NULL`)
      .run(taskId,seal(taskId,inputId,requestDigest,null),inputId,requestDigest);
    check(write.changes===1);
    const row=registered(db,taskId,inputId);
    check(row.request_digest===requestDigest && row.send_digest===null);
  } catch { return stale(); }
}

// Readable historical inputs do not necessarily have a registration. Check
// before quoting, and again in the transaction that records the first send.
function unsent(db:Database,taskId:string,inputId:string) {
  const row=registered(db,taskId,inputId);
  check(row.send_digest===null && db.prepare(
    "SELECT 1 FROM cross_review_inputs WHERE input_id=? AND request_digest=? AND state='ready'")
    .get(inputId,row.request_digest));
  return row;
}

export function assertReviewRegistration(store:TaskStore,taskId:string,inputId:string):void {
  try { unsent(store.database,taskId,inputId); }
  catch {
    throw new AdmissionError("CROSS_REVIEW_STALE",
      "无法核实审查输入的未派工登记。请先核对原派工记录。确认旧输入从未派出后，重新预览同一实现并准备新的审查输入。");
  }
}

export function registerReviewSend(store:TaskStore,taskId:string,inputId:string,sendDigest:string):void {
  try {
    const db=store.database;
    check(db.isTransaction && hash(sendDigest));
    const row=unsent(db,taskId,inputId);
    const write=db.prepare(`UPDATE cross_review_roster SET send_digest=?,checksum=?
      WHERE input_id=? AND checksum=? AND send_digest IS NULL AND EXISTS(
        SELECT 1 FROM cross_review_sends WHERE input_id=? AND digest=? AND json_extract(body,'$.implementation.taskId')=?)`)
      .run(sendDigest,seal(taskId,inputId,row.request_digest,sendDigest),inputId,row.checksum,inputId,sendDigest,taskId);
    check(write.changes===1 && registered(db,taskId,inputId).send_digest===sendDigest);
  } catch { return stale(); }
}

// A missing decision must not become a fresh opportunity to override it.
// Legacy records remain inspectable, but cannot be enrolled retroactively.
export function registerReviewDecision(store:TaskStore,taskId:string,inputId:string,checksum:string) {
  const db=store.database;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cross_review_roster'").get() ||
      !db.prepare("SELECT 1 FROM cross_review_roster WHERE input_id=?").get(inputId)) return;
  const row=registered(db,taskId,inputId);
  check(db.isTransaction && row.send_digest && row.decision_checksum===null && hash(checksum));
  const write=db.prepare(`UPDATE cross_review_roster SET decision_checksum=?,checksum=?
    WHERE input_id=? AND checksum=? AND decision_checksum IS NULL`)
    .run(checksum,seal(taskId,inputId,row.request_digest,row.send_digest,checksum),inputId,row.checksum);
  check(write.changes===1 && registered(db,taskId,inputId).decision_checksum===checksum);
}

// Tables are created lazily. Do not join away a missing receipt or trust just
// its lookup column. Both the indexed and embedded identities can link a row.
function rows<T>(db:Database,name:string,task?:string):Iterable<T> {
  const schema=db.prepare("SELECT type FROM sqlite_schema WHERE name=?").get(name);
  if (!schema) return [];
  check(schema.type==="table");
  return db.prepare("SELECT * FROM "+name+(task===undefined?"":" WHERE task_id=?"))
    .iterate(...(task===undefined?[]:[task])) as Iterable<T>;
}

export function reviewRoster(store:TaskStore,taskId:string):Entry[] {
  try {
    const db=store.database, marks=new Map<string,Mark>(), prepared=new Set<string>(), sent=new Map<string,Entry>();
    for (const row of rows<Mark>(db,"cross_review_roster",taskId)) {
      validate(row,taskId);
      check(!marks.has(row.input_id));
      marks.set(row.input_id,row);
    }
    type RecordRow = {input_id:string;body:string};
    type Input = RecordRow & {state:string;request_digest:string;digest:string};
    const related=(id:string)=>marks.has(id) || prepared.has(id);
    for (const row of rows<Input>(db,"cross_review_inputs")) {
      const id=row.input_id, data=row.body && JSON.parse(row.body);
      if (!related(id) && !related(data?.inputId) && data?.taskId!==taskId && data?.binding?.taskId!==taskId) continue;
      const mark=marks.get(id);
      check(row.state==="ready" && !prepared.has(id) && data?.inputId===id && data.taskId===taskId &&
        data.binding?.taskId===taskId && (!mark || mark.request_digest===row.request_digest) &&
        operationDigest(["review-request/1",id,taskId,data.context,data.snapshotDigest])===row.request_digest &&
        operationDigest([id,row.request_digest,row.body])===row.digest);
      prepared.add(id);
    }
    type Send = RecordRow & {task_id:string;operation_id:string;digest:string};
    const reviewers=new Set<string>(), operations=new Set<string>();
    for (const row of rows<Send>(db,"cross_review_sends")) {
      const id=row.input_id, data=JSON.parse(row.body);
      if (!related(id) && !related(data?.inputId) && data?.implementation?.taskId!==taskId) continue;
      check(prepared.has(id) && marks.get(id)?.send_digest===row.digest && !sent.has(id) && sent.size<8 &&
        data?.inputId===id && data.implementation?.taskId===taskId && data.taskId===row.task_id &&
        data.operationId===row.operation_id && !reviewers.has(row.task_id) && !operations.has(row.operation_id) &&
        operationDigest(["cross-review-send/1",data])===row.digest);
      reviewers.add(row.task_id);
      operations.add(row.operation_id);
      sent.set(id,{inputId:id,sendDigest:row.digest,decisionChecksum:null});
    }
    for (const [id,mark] of marks) check(prepared.has(id) && sent.has(id)===(mark.send_digest!==null));
    type Decision = RecordRow & {request_id:string;checksum:string};
    const requests=new Set<string>();
    for (const row of rows<Decision>(db,"cross_review_decisions")) {
      const id=row.input_id, data=JSON.parse(row.body), decision=data?.decision;
      if (!related(id) && !related(data?.request?.inputId) && !related(decision?.inputId) &&
          decision?.evidence?.implementation?.taskId!==taskId) continue;
      const entry=sent.get(id);
      check(entry && entry.decisionChecksum===null && data?.request?.inputId===id && decision?.inputId===id &&
        decision.evidence?.implementation?.taskId===taskId && data.request.requestId===row.request_id &&
        decision.requestId===row.request_id && !requests.has(row.request_id) &&
        operationDigest([id,row.request_id,row.body])===row.checksum);
      requests.add(row.request_id);
      entry.decisionChecksum=row.checksum;
    }
    for (const [id,entry] of sent) check(marks.get(id)?.decision_checksum===entry.decisionChecksum);
    return [...sent.values()].sort((a,b)=>a.inputId<b.inputId?-1:1);
  } catch { return stale(); }
}
