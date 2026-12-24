import { AdmissionError } from "./collaboration.js";
import { normalizedDesktopCatalog,type DesktopCatalogSource } from "./desktop-dispatch.js";
import { inspectGatewayRequest } from "./gateway-preflight.js";
import { operationDigest } from "./operation-admission.js";
import { stageHandoffs, stageSubmission, type StageReference } from "./stage-handoffs.js";
import { StageQueueStore, type StageTicket } from "./stage-queue-store.js";
import { stageQueueView } from "./stage-queue-view.js";
import type { StagePlans } from "./stage-plans.js";
import type { TaskApplicationService } from "./task-application-service.js";
import { validateSupportedTaskContract } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";

export interface StageRequest {
  reference:StageReference;
  taskId:string;
  operationId:string;
  workspace:string;
  sessionId?:string;
  contract:unknown;
}
type Catalog = (preferred:string[]) => Promise<DesktopCatalogSource>;
const refuse = (code:string,message:string):never => { throw new AdmissionError(code,message); };
const unconfirmed = ():never => refuse("CONFIRMATION_REQUIRED","请核对本次任务的约定、会话、执行选择及费用并单独确认。");

// A start is a single step. Polling, restarting the server and viewing a plan
// never select a model, issue a confirmation or schedule a second dispatch.
export class StageQueue {
  private readonly tickets:StageQueueStore;
  private readonly flow:ReturnType<typeof stageHandoffs>;
  constructor(private readonly store:TaskStore,private readonly service:TaskApplicationService,
      private readonly plans:StagePlans,runsDir:string,private readonly catalog:Catalog) {
    this.tickets = new StageQueueStore(store);
    this.flow = stageHandoffs(plans,store,runsDir);
  }
  view(id:string,revision?:number) {
    const plan = this.plans.get(id);
    if (!plan || (revision !== undefined && revision !== plan.revision))
      return refuse("STAGE_REVISION_CONFLICT","请重新打开当前版本。");
    return stageQueueView(this.store,this.flow,plan);
  }
  private next(reference:StageReference) {
    const queue = this.view(reference.id,reference.revision);
    if (queue.active) return refuse("STAGE_IN_PROGRESS","请先核对队列中原有的任务和操作。");
    if (queue.nextStageId !== reference.stageId)
      return refuse("STAGE_OUT_OF_ORDER","当前阶段未轮到或交接条件不足，请重新读取队列。");
  }
  private fresh(input:StageRequest) {
    if (!input.operationId?.trim() || !input.taskId?.trim() || !input.reference) return unconfirmed();
    if (this.store.get(input.taskId) || this.store.operations.get(input.operationId) ||
        this.store.operations.forTask(input.taskId).some(op => op.kind === "send"))
      return refuse("STAGE_INTENT_CONFLICT","须核对原任务与操作结果，不可重复启动。");
    this.next(input.reference);
  }
  private async inspect(request:StageRequest) {
    const input = structuredClone(request);
    const valid = validateSupportedTaskContract(input.contract);
    if (!valid.ok || !("execution" in valid.contract) || valid.contract.taskId !== input.taskId)
      return unconfirmed();
    const {contract,contractHash} = valid;
    const {execution,collaboration,objective} = contract;
    const {reference,taskId,operationId,workspace,sessionId} = input;
    this.fresh(input);
    const args = {taskId,operationId,workspace,objective,contract,...(sessionId ? {sessionId}:{}),
      expectedRevision:null,expectedAttemptId:null};
    this.flow.assertSubmission(reference,args);
    const plan = this.service.getCollaborationPlan(collaboration.planId);
    // Collaboration terms alone intentionally omit taskId. A stage confirmation
    // also requires the exact *proposal* task and cannot float to another ID.
    if (plan.mode !== "manual" || !plan.authorizedAt || !plan.authorizationSource || plan.consumedBy ||
        plan.proposal.taskId !== taskId || plan.revision !== collaboration.expectedPlanRevision) return unconfirmed();
    const expiresAt = Math.min(Date.parse(plan.expiresAt),Date.parse(plan.authorizedAt)+300_000);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return unconfirmed();
    const source = normalizedDesktopCatalog(await this.catalog(sessionId ? [sessionId] : []));
    const report = await inspectGatewayRequest({workspace,contract,taskId,sessionId},this.store,this.store.file,async()=>source);
    const choices = source.models.filter(m => operationDigest(m.execution) === operationDigest(execution));
    if (!report.ready || !report.preflightFingerprint || choices.length !== 1) {
      const blocked = report.checks.find(c => c.status === "blocked" || (c.required && c.status !== "ready"));
      return refuse("STAGE_PREFLIGHT_BLOCKED","请先核对本次任务的预检项目。" + (blocked ? " "+blocked.code : ""));
    }
    const {pricingVerified,credits} = choices[0]!;
    const quote = {pricingVerified,credits:pricingVerified ? credits : null,policyVersion:source.policy.version,
      preflightFingerprint:report.preflightFingerprint};
    this.fresh(input);
    this.flow.assertSubmission(reference,args);
    const ticket:StageTicket = {reference,taskId,operationId,contractHash,collaborationId:plan.planId,
      sessionId:sessionId ?? null,quoteDigest:operationDigest(quote),expiresAt};
    return {args,ticket,quote};
  }
  async review(input:StageRequest) {
    const {ticket,quote,args} = await this.inspect(input);
    return {digest:operationDigest(ticket),expiresAt:ticket.expiresAt,reference:ticket.reference,
      taskId:ticket.taskId,operationId:ticket.operationId,workspace:args.workspace,sessionId:ticket.sessionId,
      contract:args.contract,quote};
  }
  // Only the trusted application calls this after the user's actual decision.
  // Neither MCP nor HTTP exposes ticket issuance or a way to read a token back.
  async confirmFromTrustedAction(input:StageRequest,reviewedDigest:string) {
    if (!reviewedDigest) return unconfirmed();
    const {ticket} = await this.inspect(input);
    if (operationDigest(ticket) !== reviewedDigest) return unconfirmed();
    return this.tickets.issue(ticket);
  }
  async start(input:StageRequest,confirmationId:string) {
    if (!confirmationId) return unconfirmed();
    const {ticket,args} = await this.inspect(input);
    this.tickets.assertTicket(ticket,confirmationId);
    const recheck = stageSubmission(this.store,this.flow,ticket.reference,args);
    return this.service.send(args,() => {
      if (Date.now() >= ticket.expiresAt) return unconfirmed();
      recheck();
    },operation => {
      if (operation.operationId !== ticket.operationId || operation.taskId !== ticket.taskId) return unconfirmed();
      // This callback runs before the capacity slot and original operation commit.
      // A losing window cannot consume a ticket or create a new operation.
      this.next(ticket.reference);
      this.tickets.consume(ticket,confirmationId);
    });
  }
}
