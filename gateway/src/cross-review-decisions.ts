import { z } from "zod";
import { AdmissionError } from "./collaboration.js";
import type { CrossReviewReceipts } from "./cross-review-dispatch.js";
import type { CrossReviewInputs } from "./cross-review-inputs.js";
import { bindFindings, parseFindings, type Findings } from "./cross-review-findings.js";
import { operationDigest } from "./operation-admission.js";
import { registerReviewDecision } from "./cross-review-roster.js";
import type { TaskStore } from "./task-store.js";

const identifier = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const decisionFields = {
  inputId: identifier, requestId: identifier, expectedEvidenceDigest: hash, findings: z.unknown(),
};
const selection = z.object(decisionFields).strict();
const submission = selection.extend({expectedDecisionDigest:hash}).strict();
type Request = {inputId:string; requestId:string; expectedEvidenceDigest:string; findings:Findings};
type Row = {input_id:string; request_id:string; body:string; checksum:string};

function invalid():never {
  throw new AdmissionError("CROSS_REVIEW_DECISION_INVALID","请核对裁决编号、原报告引用和逐项复现依据。");
}
function stale():never {
  throw new AdmissionError("CROSS_REVIEW_DECISION_STALE","审查证据或裁决记录已变化，请重新核对原始报告。");
}
function conflict():never {
  throw new AdmissionError("CROSS_REVIEW_DECISION_CONFLICT","此输入或请求已记录裁决，请回读原记录。");
}
function terms(value:unknown):Request {
  const result=selection.safeParse(value);
  if (!result.success || result.data.inputId===result.data.requestId) return invalid();
  return {...result.data,findings:parseFindings(result.data.findings)};
}

function summary(findings:ReturnType<typeof bindFindings>) {
  const counts={confirmed:0,dismissed:0,unresolved:0,confirmedBlocking:0};
  for (const section of findings.segments) {
    if (section.kind!=="finding") continue;
    counts[section.decision]++;
    if (section.severity==="blocking" && section.decision==="confirmed") counts.confirmedBlocking++;
  }
  return counts;
}

export class CrossReviewDecisions {
  constructor(private readonly store:TaskStore, private readonly inputs:CrossReviewInputs,
      private readonly dispatch:CrossReviewReceipts) {}

  private derive(request:Request) {
    const {inputId,requestId,expectedEvidenceDigest}=request;
    const {report}=this.dispatch.get(inputId);
    if (!report) throw new AdmissionError("CROSS_REVIEW_NOT_READY","请先验收独立审查报告。");
    if (report.evidenceDigest!==expectedEvidenceDigest) return stale();
    const {input,files}=this.inputs.findingMaterial(inputId);
    if (report.snapshotDigest!==input.snapshotDigest || report.directoryDigest!==input.directoryDigest ||
        operationDigest(input.binding)!==operationDigest(report.implementation)) return stale();
    const {report:text,...evidence}=report;
    const findings=bindFindings(request.findings,{
      report:text,requirementsPath:report.requirementsPath,files,
    });
    const body={inputId,requestId,evidence,findings,counts:summary(findings),adoptionAuthorized:false as const};
    return {...body,decisionDigest:operationDigest(["review-decisions/1",body])};
  }

  private saved(inputId:string,requestId?:string) {
    const db=this.store.database;
    const schema=db.prepare("SELECT type FROM sqlite_schema WHERE name='cross_review_decisions'").get();
    if (!schema) return null;
    if (schema.type!=="table") return stale();
    // A damaged lookup column must not make a committed decision look
    // absent. Match the immutable copy as well, before admitting a new key.
    let rows:Row[];
    try {
      rows=db.prepare(`SELECT input_id,request_id,body,checksum FROM cross_review_decisions
        WHERE input_id=? OR request_id=? OR json_extract(body,'$.request.inputId')=?
          OR json_extract(body,'$.request.requestId')=? LIMIT 2`)
        .all(inputId,requestId??null,inputId,requestId??null) as Row[];
    } catch { return stale(); }
    if (!rows.length) return null;
    if (rows.some(row=>operationDigest([row.input_id,row.request_id,row.body])!==row.checksum)) return stale();
    const row=rows[0]!;
    if (rows.length!==1 || row.input_id!==inputId || (requestId && row.request_id!==requestId)) return conflict();
    try {
      const saved=JSON.parse(row.body) as {
        request:Request; decision:ReturnType<CrossReviewDecisions["derive"]>;
        recordedAt:string; channel:"local_coordinator";
      };
      const {decisionDigest,...body}=saved.decision;
      if (body.inputId!==inputId || body.requestId!==row.request_id || body.adoptionAuthorized!==false ||
          saved.channel!=="local_coordinator" || !Number.isFinite(Date.parse(saved.recordedAt)) ||
          saved.request.inputId!==inputId || saved.request.requestId!==row.request_id ||
          saved.request.expectedEvidenceDigest!==body.evidence.evidenceDigest ||
          operationDigest(terms(saved.request))!==operationDigest(saved.request) ||
          operationDigest(["review-decisions/1",body])!==decisionDigest) return stale();
      return saved;
    } catch { return stale(); }
  }

  preview(value:unknown) {
    const request=terms(value);
    const original=this.saved(request.inputId,request.requestId);
    if (original && operationDigest(original.request)!==operationDigest(request)) return conflict();
    const decision=this.derive(request);
    if (original && decision.decisionDigest!==original.decision.decisionDigest) return stale();
    return {...decision,recorded:!!original};
  }

  // Only the local coordinator entry point calls this method. There is no
  // MCP writer, no claim of authenticated model identity and no adoption grant.
  recordFromLocalCoordinator(value:unknown) {
    const parsed=submission.safeParse(value);
    if (!parsed.success) return invalid();
    const {expectedDecisionDigest,...source}=parsed.data;
    const request=terms(source);
    return this.store.atomic(()=>{
      const preview=this.preview(request);
      if (expectedDecisionDigest!==preview.decisionDigest) return stale();
      const {recorded,...decision}=preview;
      const {inputId,requestId}=decision;
      if (recorded) {
        const original=this.saved(inputId,requestId)!;
        return {...decision,recordedAt:original.recordedAt,channel:original.channel};
      }
      const db=this.store.database;
      const meta={recordedAt:new Date().toISOString(),channel:"local_coordinator" as const};
      const body=JSON.stringify({request,decision,...meta});
      db.exec(`CREATE TABLE IF NOT EXISTS cross_review_decisions(
        input_id TEXT PRIMARY KEY NOT NULL,request_id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,checksum TEXT NOT NULL)`);
      const checksum=operationDigest([inputId,requestId,body]);
      const write=db.prepare("INSERT INTO cross_review_decisions(input_id,request_id,body,checksum) VALUES(?,?,?,?)")
        .run(inputId,requestId,body,checksum);
      if (write.changes!==1) return stale();
      registerReviewDecision(this.store,decision.evidence.implementation.taskId,inputId,checksum);
      const stored=this.saved(inputId,requestId);
      if (!stored || operationDigest(stored)!==operationDigest({request,decision,...meta})) return stale();
      return {...decision,...meta};
    });
  }

  get(inputId:string) {
    if (!identifier.safeParse(inputId).success) return invalid();
    const saved=this.saved(inputId);
    if (!saved) return {inputId,status:"absent" as const,decision:null,adoptionAuthorized:false as const};
    const {decision,recordedAt,channel}=saved;
    const history={inputId,recordedAt,channel,adoptionAuthorized:false as const};
    try {
      if (this.derive(saved.request).decisionDigest!==decision.decisionDigest) return stale();
    } catch (error) {
      if (!(error instanceof AdmissionError) || !error.code.startsWith("CROSS_REVIEW_")) throw error;
      return {...history,status:"history_only" as const,decision:null,history:decision,reason:error.code};
    }
    return {...history,status:"current" as const,decision};
  }
}
