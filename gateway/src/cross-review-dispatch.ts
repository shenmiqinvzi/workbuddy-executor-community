import { AdmissionError } from "./collaboration.js";
import { registerReviewSend } from "./cross-review-roster.js";
import type { CrossReviewDrafts, ReviewProposal } from "./cross-review-drafts.js";
import type { CrossReviewInputs } from "./cross-review-inputs.js";
import { verifyCrossReviewReport } from "./cross-review-report.js";
import { operationDigest, type OperationRecord } from "./operation-admission.js";
import type { TaskApplicationService } from "./task-application-service.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";

export type ReviewStart = ReviewProposal & {operationId:string;reviewDigest:string};
type Intent = {
  inputId:string;taskId:string;operationId:string;sessionId:string|null;workspace:string;
  contractHash:string;planId:string;executorId:"dsh"|"workbuddy";expiresAt:number;
  implementation:ReturnType<CrossReviewDrafts["draft"]>["binding"];
  snapshotDigest:string;directoryDigest:string;requirementsPath:string;
  draftDigest:string;reviewDigest:string;operationDigest:string;requestDigest:string;
};
type Row={input_id:string;task_id:string;operation_id:string;body:string;digest:string};
function stale():never {
  throw new AdmissionError("CROSS_REVIEW_STALE","审查材料、授权报价或原派工依据已变化，请核对原操作。");
}
function conflict():never {
  throw new AdmissionError("CROSS_REVIEW_CONFLICT","审查输入、原任务或操作编号已绑定，请读取原审查记录。");
}
const digest=(intent:Intent)=>operationDigest(["cross-review-send/1",intent]);

// Each review input has at most one original dispatch. A failed send remains
// discoverable via its operation. It cannot turn into a second native request.
export class CrossReviewReceipts {
  constructor(protected readonly store:TaskStore, protected readonly inputs:CrossReviewInputs,
    private readonly runs:string) {}

  protected lookup(inputId:string):Intent|null {
    const db=this.store.database;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cross_review_sends'").get()) return null;
    const row=db.prepare("SELECT * FROM cross_review_sends WHERE input_id=?").get(inputId) as Row|undefined;
    if (!row) return null;
    let intent:Intent;
    try {intent=JSON.parse(row.body);} catch {return stale();}
    if (!intent || intent.inputId!==row.input_id || intent.taskId!==row.task_id || intent.operationId!==row.operation_id ||
        digest(intent)!==row.digest) return stale();
    return intent;
  }

  protected original(intent:Intent) {
    const op=this.store.operations.get(intent.operationId);
    if (!op || op.kind!=="send" || op.taskId!==intent.taskId || op.parameterDigest!==intent.operationDigest ||
        op.executor!==intent.executorId || op.expectedRevision!==null || op.expectedAttemptId!==null) return stale();
    return op;
  }

  protected verifyMaterial(intent:Intent,active:boolean) {
    const {inputId,taskId,operationId,contractHash}=intent;
    const original=this.inputs.get(inputId,active?{taskId,operationId,contractHash,sessionId:intent.sessionId}:undefined);
    if (original.snapshotDigest!==intent.snapshotDigest || original.directoryDigest!==intent.directoryDigest ||
        original.directory!==intent.workspace || original.binding.executorId===intent.executorId ||
        operationDigest(original.binding)!==operationDigest(intent.implementation)) return stale();
  }

  protected receipt(intent:Intent) {
    const operation=this.original(intent);
    const {inputId,taskId,operationId,executorId,draftDigest,reviewDigest}=intent;
    const task=this.store.get(taskId);
    return {inputId,taskId,operationId,executorId,draftDigest,reviewDigest,implementationTaskId:intent.implementation.taskId,
      operationState:operation.state,attemptId:operation.attemptId,taskState:task?.state??null,
      adoptionAuthorized:false as const};
  }

  get(inputId:string) {
    const intent=this.lookup(inputId);
    if (!intent) throw new AdmissionError("CROSS_REVIEW_UNKNOWN","没有找到该输入的专用审查派工记录。");
    const receipt=this.receipt(intent);
    if (receipt.taskState!=="accepted") return {...receipt,report:null};
    this.verifyMaterial(intent,false);
    const report=verifyCrossReviewReport(this.store,this.runs,intent);
    if (this.lookup(inputId)?.requestDigest!==intent.requestDigest ||
        operationDigest(this.receipt(intent))!==operationDigest(receipt)) return stale();
    return {...receipt,report:{...report,implementation:intent.implementation,snapshotDigest:intent.snapshotDigest,
      directoryDigest:intent.directoryDigest,requirementsPath:intent.requirementsPath,
      evidenceDigest:operationDigest(["cross-review-evidence/1",digest(intent),report])}};
  }
}

export class CrossReviewDispatch extends CrossReviewReceipts {
  constructor(store:TaskStore,private readonly service:TaskApplicationService,
    inputs:CrossReviewInputs,private readonly drafts:CrossReviewDrafts,runs:string) {
    super(store,inputs,runs);
  }

  private reserve(intent:Intent,operation:OperationRecord) {
    if (operation.taskId!==intent.taskId || operation.operationId!==intent.operationId || operation.kind!=="send" ||
        operation.executor!==intent.executorId || operation.state!=="reserved" || Date.now()>=intent.expiresAt) return stale();
    const db=this.store.database;
    db.exec(`CREATE TABLE IF NOT EXISTS cross_review_sends(
      input_id TEXT PRIMARY KEY,task_id TEXT NOT NULL UNIQUE,operation_id TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL,digest TEXT NOT NULL)`);
    if (db.prepare("SELECT 1 FROM cross_review_sends WHERE input_id=? OR task_id=? OR operation_id=?")
      .get(intent.inputId,intent.taskId,intent.operationId)) return conflict();
    db.prepare("INSERT INTO cross_review_sends VALUES(?,?,?,?,?)").run(intent.inputId,intent.taskId,
      intent.operationId,JSON.stringify(intent),digest(intent));
    registerReviewSend(this.store,intent.implementation.taskId,intent.inputId,digest(intent));
    this.recheck(intent);
  }

  private recheck(intent:Intent) {
    const active=this.lookup(intent.inputId);
    if (!active || digest(active)!==digest(intent) || Date.now()>=intent.expiresAt) return stale();
    this.original(intent);
    this.verifyMaterial(intent,true);
    if (Date.now()>=intent.expiresAt) return stale();
  }

  async start(request:ReviewStart) {
    const input=structuredClone(request);
    const {inputId,taskId,sessionId,operationId,expectedDigest,reviewDigest,requirementsPath}=input;
    if (!operationId?.trim() || !reviewDigest || !taskId?.trim())
      throw new AdmissionError("CONFIRMATION_REQUIRED","请核对本次审查的专用任务、操作与预检摘要。");
    const requestDigest=operationDigest(["cross-review-start/1",input]);
    const prior=this.lookup(inputId);
    if (prior) return prior.requestDigest===requestDigest ? this.receipt(prior) : conflict();
    if (this.store.operations.get(operationId)) return conflict();
    const parsed=validateSupportedTaskContract(input.contract);
    if (!parsed.ok || !("execution" in parsed.contract)) return stale();
    // DSH selects an existing session. WorkBuddy reserves its own identity
    // during preparation and binds the resolved session to the send operation.
    if (parsed.contract.execution.executorId==="dsh" ? !sessionId?.trim() : sessionId!==undefined)
      throw new AdmissionError("CONFIRMATION_REQUIRED","DSH 审查须指定空闲会话。WorkBuddy 审查由本任务分配独立会话，请省略会话编号。");
    const quote=await this.drafts.inspect(input);
    if (quote.reviewDigest!==reviewDigest || quote.expiresAt<=Date.now()) return stale();
    const draft=this.drafts.draft(input);
    if (parsed.contractHash!==quote.contractHash || quote.sessionId!==(sessionId??null) ||
        draft.draftDigest!==expectedDigest) return stale();
    const {contract}=parsed;
    const intent={
      inputId,taskId,sessionId:sessionId??null,operationId,requestDigest,workspace:draft.workspace,
      draftDigest:expectedDigest,reviewDigest,requirementsPath,snapshotDigest:draft.snapshotDigest,
      directoryDigest:draft.directoryDigest,implementation:draft.binding,expiresAt:quote.expiresAt,
      executorId:draft.requiredExecutor,planId:contract.collaboration.planId,contractHash:quote.contractHash,
    };
    // Capture the exact operation identity in the shared capacity transaction.
    // A replay or ordinary send never runs the reservation callback.
    let reserved:Intent|undefined;
    const recheck=()=>{
      if (!reserved) return conflict();
      this.recheck(reserved);
    };
    recheck.verifyQuote=()=>this.drafts.verifyQuote(quote);
    recheck.verifyRate=(verified:boolean,credits:string|null)=>{
      if (verified!==quote.pricingVerified || (verified?credits:null)!==quote.credits) return stale();
    };
    await this.service.send({taskId,sessionId,operationId,workspace:draft.workspace,objective:draft.terms.objective,
      contract,expectedAttemptId:null,expectedRevision:null},recheck,op=>{
        reserved={...intent,executorId:contract.execution.executorId,operationDigest:op.parameterDigest};
        this.reserve(reserved,op);
      });
    const saved=this.lookup(inputId);
    if (!saved || saved.requestDigest!==requestDigest) return conflict();
    return this.receipt(saved);
  }
}
