import { z } from "zod";
import { heldForReview } from "./cross-review-readiness.js";
import { AdmissionError } from "./collaboration.js";
import { createRepairDirectory, verifyRepairDirectory } from "./cross-review-directory.js";
import type { CrossReviewInputs } from "./cross-review-inputs.js";
import type { CrossReviewRepair } from "./cross-review-repair.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskStore } from "./task-store.js";
import { digest, repository } from "./worktree-git.js";

const id = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const repairExportFields = {inputId:id,expectedDecisionDigest:hash,expectedDraftDigest:hash};
const selection = z.object(repairExportFields).strict();
const save = selection.extend({exportId:id,expectedExportDigest:hash,action:z.literal("save_repair_input")}).strict();
type Request = z.infer<typeof save>;
type Row = {export_id:string;input_id:string;request:string;state:string;body:string|null;checksum:string};
const held = {adoptionAuthorized:false,discardAuthorized:false,dispatchAuthorized:false} as const;

function invalid():never {
  throw new AdmissionError("CROSS_REVIEW_EXPORT_INVALID","请核对另存编号、预览摘要和明确的另存选择。");
}
function stale():never {
  throw new AdmissionError("CROSS_REVIEW_EXPORT_STALE","修复依据、受控材料或回执已变化，请保留现场复核。");
}
function conflict():never {
  throw new AdmissionError("CROSS_REVIEW_EXPORT_CONFLICT","该输入或另存编号已保留，请按原编号回读。");
}
function incomplete():never {
  throw new AdmissionError("CROSS_REVIEW_EXPORT_INCOMPLETE","另存编号已保留但没有完整回执。请核实现有目录和原进程，勿处理原工作树。");
}
const checksum = (row:Omit<Row,"checksum">) => operationDigest(["repair-export-row/1",row]);

// Save only verified delivery bytes. The original review workspace can include
// private requirements and must never become the next task's input wholesale.
function capture(store:TaskStore,inputs:CrossReviewInputs,repair:CrossReviewRepair,request:z.infer<typeof selection>) {
  const {inputId,expectedDecisionDigest,expectedDraftDigest}=request;
  const draft=repair.draft({inputId,expectedDecisionDigest});
  if (draft.draftDigest!==expectedDraftDigest) return stale();
  const {input,files:contents}=inputs.findingMaterial(inputId);
  const {binding,context,diff,snapshotDigest}=input;
  const tree=store.worktrees.preview(binding.taskId);
  const repo=repository(tree.source);
  if (tree.stage!=="open" || !tree.crossReview || !tree.canDiscard || tree.canAdopt || tree.receipt ||
      !heldForReview(tree) || repo.base!==binding.base ||
      operationDigest(binding)!==operationDigest(draft.evidence.implementation) ||
      snapshotDigest!==draft.evidence.snapshotDigest || input.directoryDigest!==draft.evidence.directoryDigest ||
      tree.diff!==contents.get("patch.diff")) return stale();
  const files=input.files.filter(f=>!context.includes(f.path));
  const paths=draft.changes.filter(c=>c.kind!=="deleted").map(c=>c.file);
  if (operationDigest(paths)!==operationDigest(files.map(f=>f.path))) return stale();
  const data={inputId,decisionDigest:draft.decisionDigest,draftDigest:draft.draftDigest,
    findingIds:draft.findings.map(f=>f.findingId),binding,snapshotDigest,
    repositoryDigest:digest(repo),previewId:tree.previewId,changes:draft.changes,files,diff,...held};
  const preview={...data,exportDigest:operationDigest(["repair-export-preview/1",data])};
  const material={diff:tree.diff,files:paths.map(path=>({path,text:contents.get("files/"+path)??stale()}))};
  return {preview,material,source:tree.source,workspace:tree.workspace};
}
type Preview=ReturnType<typeof capture>["preview"];
type Saved={exportId:string;source:string;directory:string;directoryDigest:string;preview:Preview;savedAt:string};

// A durable claim precedes filesystem effects. An exact replay can only read
// the existing receipt, including after a later, separately authorized discard.
export class CrossReviewExport {
  constructor(private readonly store:TaskStore,private readonly inputs:CrossReviewInputs,
    private readonly repair:CrossReviewRepair) {}

  preview(value:unknown) {
    const parsed=selection.safeParse(value);
    if (!parsed.success) return invalid();
    return capture(this.store,this.inputs,this.repair,parsed.data).preview;
  }

  private lookup(exportId:string,inputId?:string) {
    const db=this.store.database;
    const schema=db.prepare("SELECT type FROM sqlite_schema WHERE name='cross_review_exports'").get();
    if (!schema) return null;
    if (schema.type!=="table") return stale();
    let rows:Row[];
    try {
      rows=db.prepare(`SELECT export_id,input_id,request,state,body,checksum FROM cross_review_exports
        WHERE export_id=? OR input_id=? OR json_extract(request,'$.exportId')=?
          OR json_extract(request,'$.inputId')=? LIMIT 2`)
        .all(exportId,inputId??null,exportId,inputId??null) as Row[];
    } catch { return stale(); }
    if (!rows.length) return null;
    const {checksum:stored,...row}=rows[0]!;
    if (checksum(row)!==stored) return stale();
    if (rows.length!==1 || row.export_id!==exportId || (inputId && row.input_id!==inputId)) return conflict();
    return rows[0]!;
  }

  get(exportId:string) {
    if (!id.safeParse(exportId).success) return invalid();
    const row=this.lookup(exportId);
    if (!row) throw new AdmissionError("CROSS_REVIEW_EXPORT_UNKNOWN","找不到该另存编号。");
    if (row.state==="saving") return incomplete();
    if (row.state!=="ready" || !row.body) return stale();
    try {
      const request=save.parse(JSON.parse(row.request));
      const saved=JSON.parse(row.body) as Saved;
      const {source,...receipt}=saved;
      const {exportDigest,...data}=receipt.preview;
      if (request.exportId!==exportId || receipt.exportId!==exportId ||
          request.inputId!==row.input_id || data.inputId!==row.input_id ||
          request.expectedDecisionDigest!==data.decisionDigest || request.expectedDraftDigest!==data.draftDigest ||
          request.expectedExportDigest!==exportDigest || operationDigest(["repair-export-preview/1",data])!==exportDigest ||
          !Number.isFinite(Date.parse(saved.savedAt)) || data.adoptionAuthorized!==false ||
          data.discardAuthorized!==false || data.dispatchAuthorized!==false ||
          verifyRepairDirectory(this.store.file,source,saved.directory,data)!==saved.directoryDigest ||
          this.lookup(exportId)?.checksum!==row.checksum) return stale();
      return {...receipt,receiptDigest:row.checksum,...held};
    } catch { return stale(); }
  }

  saveFromLocalCoordinator(value:unknown) {
    const parsed=save.safeParse(value);
    if (!parsed.success || parsed.data.exportId===parsed.data.inputId) return invalid();
    const request:Request=parsed.data;
    const {exportId,expectedExportDigest,action,...selected}=request;
    const {inputId}=selected;
    const claim={export_id:exportId,input_id:inputId,request:JSON.stringify(request),state:"saving",body:null};
    const prior=this.lookup(exportId,inputId);
    if (prior) {
      if (prior.request!==claim.request) return conflict();
      return this.get(exportId);
    }
    const {source,workspace,material,preview}=capture(this.store,this.inputs,this.repair,selected);
    if (preview.exportDigest!==expectedExportDigest) return stale();
    const db=this.store.database;
    const owner=this.store.atomic(()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS cross_review_exports(
        export_id TEXT PRIMARY KEY NOT NULL,input_id TEXT NOT NULL UNIQUE,request TEXT NOT NULL,
        state TEXT NOT NULL,body TEXT,checksum TEXT NOT NULL)`);
      const existing=this.lookup(exportId,inputId);
      if (existing) {
        if (existing.request!==claim.request) return conflict();
        return false;
      }
      const write=db.prepare("INSERT INTO cross_review_exports VALUES(?,?,?,'saving',NULL,?)")
        .run(exportId,inputId,claim.request,checksum(claim));
      if (write.changes!==1 || this.lookup(exportId,inputId)?.checksum!==checksum(claim)) return stale();
      return true;
    });
    if (!owner) return this.get(exportId);
    const {directory,digest:directoryDigest}=createRepairDirectory(this.store.file,source,workspace,material);
    const saved:Saved={exportId,source,directory,directoryDigest,preview,savedAt:new Date().toISOString()};
    const ready={...claim,state:"ready",body:JSON.stringify(saved)};
    const current=this.preview(selected);
    if (current.exportDigest!==expectedExportDigest) return stale();
    return this.store.atomic(()=>{
      if (!this.store.worktrees.waitingCrossReview(preview.binding.taskId) ||
          this.store.worktrees.status(preview.binding.taskId).stage!=="open") return stale();
      const write=db.prepare(`UPDATE cross_review_exports SET state='ready',body=?,checksum=?
        WHERE export_id=? AND input_id=? AND request=? AND state='saving' AND body IS NULL AND checksum=?`)
        .run(ready.body,checksum(ready),exportId,inputId,claim.request,checksum(claim));
      if (write.changes!==1) return stale();
      const result=this.get(exportId);
      if (result.receiptDigest!==checksum(ready)) return stale();
      return result;
    });
  }
}
