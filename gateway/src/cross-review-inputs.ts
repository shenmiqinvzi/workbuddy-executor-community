import { createHash } from "node:crypto";
import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";
import { reviewSource, type ActiveReview } from "./cross-review-source.js";
import { reviewFiles } from "./cross-review-files.js";
import { registerReviewInput } from "./cross-review-roster.js";
import { checkReviewLocation, createReviewDirectory, verifyReviewDirectory } from "./cross-review-directory.js";

type Selection = {taskId:string;context:string[]};
type Request = Selection & {inputId:string;expectedDigest:string};
type Row = { state: string; request_digest: string; body: string | null; digest: string | null };
const key = (value:unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = (value:unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const stale = ():never => { throw new AdmissionError("CROSS_REVIEW_STALE","实现、审查输入或记录已变化，请重新核对。"); };
const invalid = ():never => { throw new AdmissionError("CROSS_REVIEW_INVALID","请核对原任务、审查材料清单和本次输入编号。"); };
const interrupted = ():never => { throw new AdmissionError("CROSS_REVIEW_INCOMPLETE","此编号尚无完整的审查输入回执。保留现场并核对原请求。"); };
const hash = (text:string) => createHash("sha256").update(text,"utf8").digest("hex");

function select(input:Selection):Selection {
  if (!input || typeof input.taskId !== "string" || !input.taskId.trim() || input.taskId.length > 200 ||
      !Array.isArray(input.context) || input.context.length > 16 ||
      input.context.some(f => typeof f !== "string" || !f.length || f.length > 1024)) return invalid();
  return {taskId:input.taskId,context:[...input.context]};
}

// Neither the preview nor the durable ledger contains file bodies, a report,
// a model selection, or any authority to run a second task.
function capture(store:TaskStore,runs:string,input:Selection,active?:ActiveReview & { directory:string }) {
  const selection = select(input);
  const original = reviewSource(store,runs,selection.taskId,active);
  checkReviewLocation(store.file,original.source,original.workspace);
  const material = reviewFiles(original.workspace,original.tree,selection.context);
  const manifest = {
    ...selection,binding:original.binding,
    files:material.files.map(f => ({path:f.path,bytes:Buffer.byteLength(f.text),sha256:hash(f.text)})),
    diff:{bytes:Buffer.byteLength(material.diff),sha256:hash(material.diff)},
  };
  const preview = {...manifest,snapshotDigest:operationDigest(["review-input/1",manifest])};
  return {original,material,preview};
}
type Preview = ReturnType<typeof capture>["preview"];
type Receipt = Preview & {inputId:string;directory:string;directoryDigest:string};
const fingerprint = ({inputId,taskId,context,expectedDigest}:Request) =>
  operationDigest(["review-request/1",inputId,taskId,context,expectedDigest]);

export class CrossReviewInputs {
  constructor(private readonly store:TaskStore, private readonly runs:string) {}

  preview(input:Selection) {
    return capture(this.store,this.runs,input).preview;
  }

  private lookup(inputId:string) {
    if (!id(inputId)) return invalid();
    const db = this.store.database;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cross_review_inputs'").get()) return;
    return db.prepare("SELECT state,request_digest,body,digest FROM cross_review_inputs WHERE input_id=?")
      .get(inputId) as Row|undefined;
  }

  private receipt(inputId:string,row:Row):Receipt {
    if (row.state === "preparing") return interrupted();
    if (row.state !== "ready" || !row.body || !key(row.digest) ||
        operationDigest([inputId,row.request_digest,row.body]) !== row.digest) return stale();
    let value:Receipt;
    try { value = JSON.parse(row.body); } catch { return stale(); }
    if (!value || value.inputId !== inputId || typeof value.directory !== "string" ||
        !key(value.directoryDigest) || !key(value.snapshotDigest) ||
        fingerprint({...value,expectedDigest:value.snapshotDigest}) !== row.request_digest) return stale();
    return value;
  }

  // Re-read the original acceptance and the exact directory on every use.
  // A caller can never supply a replacement source, patch or review directory.
  get(inputId:string,active?:ActiveReview) {
    return this.verified(inputId,active).receipt;
  }

  // Historical file metadata only. A discarded checkout cannot be reopened.
  // The caller supplies the snapshot from the independently stored decision.
  historicalRequirement(inputId:string,snapshot:string,path:string) {
    const row=this.lookup(inputId);
    if (!row) return stale();
    const {inputId:id,directory,directoryDigest,snapshotDigest,...manifest}=this.receipt(inputId,row);
    if (snapshotDigest!==snapshot || operationDigest(["review-input/1",manifest])!==snapshot ||
        !manifest.context.includes(path)) return stale();
    const file=manifest.files.find(f=>f.path===path);
    if (!file || !file.bytes) return stale();
    return file;
  }

  // Bind citations to the exact bytes checked by the input verifier. Do not
  // reopen files by a caller's path after the verification has completed.
  findingMaterial(inputId:string) {
    const {receipt,material}=this.verified(inputId);
    const files=new Map<string,string>([["patch.diff",material.diff]]);
    for (const file of material.files) files.set("files/"+file.path,file.text);
    return {input:receipt,files};
  }

  private verified(inputId:string,active?:ActiveReview) {
    const row = this.lookup(inputId);
    if (!row) throw new AdmissionError("CROSS_REVIEW_UNKNOWN","找不到这份审查输入。");
    const receipt = this.receipt(inputId,row);
    const {original,material,preview} = capture(this.store,this.runs,receipt,
      active === undefined ? undefined : {...active,directory:receipt.directory});
    const {directory,directoryDigest,...record} = receipt;
    if (operationDigest(record) !== operationDigest({...preview,inputId})) return stale();
    const actual = verifyReviewDirectory(this.store.file,original.source,original.workspace,directory,material);
    if (directoryDigest !== actual || this.lookup(inputId)?.digest !== row.digest) return stale();
    return {receipt,material};
  }

  prepare(input:Request) {
    const {inputId,expectedDigest} = input;
    if (!id(inputId) || !key(expectedDigest)) return invalid();
    const selection = select(input);
    const request = fingerprint({...selection,inputId,expectedDigest});
    const existing = this.lookup(inputId);
    if (existing) {
      if (existing.request_digest !== request) return stale();
      return this.get(inputId);
    }
    const {original,material,preview} = capture(this.store,this.runs,selection);
    if (preview.snapshotDigest !== expectedDigest) return stale();
    // Claim before doing file I/O. Never reuse an interrupted claim or
    // overwrite a directory, even if two clients prepared the same request.
    const db = this.store.database;
    const owner = this.store.atomic(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS cross_review_inputs(
        input_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL, state TEXT NOT NULL,
        body TEXT, digest TEXT)`);
      const inserted = db.prepare(`INSERT INTO cross_review_inputs(input_id,request_digest,state) VALUES(?,?,'preparing')
        ON CONFLICT(input_id) DO NOTHING`).run(inputId,request).changes === 1;
      if (inserted) registerReviewInput(this.store,selection.taskId,inputId,request);
      return inserted;
    });
    if (!owner) {
      if (this.lookup(inputId)?.request_digest !== request) return stale();
      return this.get(inputId);
    }
    const {directory,digest:directoryDigest} = createReviewDirectory(this.store.file,original.source,original.workspace,material);
    const receipt:Receipt = {...preview,inputId,directory,directoryDigest};
    const next = capture(this.store,this.runs,selection);
    if (next.preview.snapshotDigest !== expectedDigest || directoryDigest !==
        verifyReviewDirectory(this.store.file,next.original.source,next.original.workspace,directory,next.material)) return stale();
    const body = JSON.stringify(receipt);
    const updated = db.prepare(`UPDATE cross_review_inputs SET state='ready', body=?, digest=?
      WHERE input_id=? AND request_digest=? AND state='preparing' AND body IS NULL AND digest IS NULL`)
      .run(body,operationDigest([inputId,request,body]),inputId,request);
    if (updated.changes !== 1) return stale();
    return receipt;
  }
}
