import { randomUUID } from "node:crypto";
import { AdmissionError } from "./collaboration.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact } from "./desktop-dispatch.js";
import { operationDigest } from "./operation-admission.js";
import { editStagePlan, StagePlans, type StagePlan, type PlanResult } from "./stage-plans.js";
import type { Templates } from "./workflow-versions.js";

interface Preview {
  plan: StagePlan;
  requestId: string;
  digest: string;
  expiresAt: string;
  recheck?: () => PlanResult;
}
function describe(plan: StagePlan) {
  const lines = [
    "只保存到本机，不会准备模型、派工、批准执行或改动项目文件。",
    "计划  " + plan.title + "  ·  " + plan.id + "  ·  版本 " + plan.revision,
    "目标  " + plan.objective,
  ];
  const types = {report:"报告",accepted:"已验收",adopted:"已写回原项目"};
  if (plan.workflowOrigin) {
    const {id,version,edited,tasks,adjustments} = plan.workflowOrigin;
    lines.push("源工作流  "+id+" v"+version+(edited?"（计划已编辑）":""),...adjustments);
    if (!edited) for (const t of tasks) lines.push(t.stageId+"  ·  "+t.templateId+" v"+t.templateVersion+"  ·  "+t.taskId);
  }
  plan.stages.forEach((stage,index) => {
    const parents = stage.dependencies.map(d => d.stageId + "（" + types[d.requirement] + "）");
    lines.push("", (index + 1) + ". " + stage.role + "  ·  " + stage.id, stage.objective,
      "依赖  " + (parents.join("、") || "无"),
      "输入引用  " + (stage.inputRefs.join("、") || "无"),
      "可写范围  " + (stage.scope.allowedChanges.join("、") || "无"),
      "允许的元数据  " + (stage.scope.permittedMetadata.join("、") || "无"),
      "产物  " + stage.deliverables.join("、"),
      ...stage.requiredChecks.map(check => (check.kind === "command" ? "命令检查  " : "人工检查  ") + check.id + "  " + check.definition),
      "交付条件  " + stage.deliveryConditions.join("、"),
      "最长 " + stage.timeoutSeconds + " 秒，最多 " + stage.maxAttempts + " 轮");
  });
  return lines.join("\n");
}

/** Private to the desktop pipe. The page receives a preview, never a confirmation. */
export class DesktopStagePlans {
  private pending = new Map<string,Preview>();
  private ledger: ConfirmationLedger;
  constructor(private readonly plans: StagePlans, private readonly writable: boolean,
    private readonly clock: () => number = Date.now,
    private readonly limits?: () => {maxAttempts:number; maxTimeoutSeconds:number}) { this.ledger = new ConfirmationLedger(clock); }
  workflow(method:string,input:unknown,templates:Templates) {
    const versions = this.plans.workflows;
    if (method==="workflow_catalog") {
      desktopExact(input,[]);
      return versions.catalog();
    }
    if (method==="workflow_detail") {
      desktopExact(input,["id","version"]);
      return versions.detail(input.id,input.version);
    }
    if (method==="workflow_check" || method==="workflow_save") {
      desktopExact(input,["id","expectedVersion","definition","rollbackVersion"]);
      return versions.change(input,templates,method==="workflow_save");
    }
    if (!this.writable || method!=="workflow_preview" || !this.limits)
      throw new AdmissionError("STAGE_READ_ONLY","当前连接不能实例化工作流。");
    desktopExact(input,["id","version","workspace","parameters","digest"]);
    const request = structuredClone(input), planId = "plan-"+randomUUID(), limits = this.limits;
    const expand = ():PlanResult=>{
      const policy = limits();
      const value = versions.expand(request,templates,planId,{
        maxAttempts:Math.min(policy.maxAttempts,this.plans.maxAttempts),maxTimeoutSeconds:policy.maxTimeoutSeconds});
      return value.ok ? this.plans.preview(value.input,value.origin) : value;
    };
    return this.remember(expand(),expand);
  }
  preview(input: unknown) {
    if (!this.writable) throw new AdmissionError("STAGE_READ_ONLY","当前连接只读，不能保存阶段计划。");
    return this.remember(this.plans.preview(input));
  }
  private remember(result:PlanResult,recheck?:()=>PlanResult) {
    if (!result.ok) return result;
    const plan = result.plan, requestId = randomUUID(), expiresAt = new Date(this.clock()+300_000).toISOString();
    const digest = operationDigest({plan,requestId,expiresAt});
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(requestId,{plan,requestId,digest,expiresAt,recheck});
    return {ok:true as const, plan: structuredClone(plan), requestId, digest};
  }
  private find(requestId: unknown, digest: unknown) {
    const preview = typeof requestId === "string" && this.pending.get(requestId);
    if (!preview || preview.digest !== digest || this.clock() >= Date.parse(preview.expiresAt))
      throw new AdmissionError("STAGE_PREVIEW_STALE","计划预览已变化或过期，请重新预览。");
    return preview;
  }
  review(input: unknown) {
    desktopExact(input,["requestId","digest"]);
    const {plan, requestId, digest, expiresAt} = this.find(input.requestId,input.digest);
    const {confirmationId} = this.ledger.issue({ action:"stages_save", subject:requestId, digest,
      taskId:plan.id, revision:String(plan.revision) });
    return {requestId,digest,workspace:plan.workspace,action:"save",description:describe(plan),expiresAt,confirmationId};
  }
  commit(input: unknown) {
    desktopExact(input,["requestId","digest","confirmationId"]);
    const {requestId,digest,plan,recheck} = this.find(input.requestId,input.digest);
    this.ledger.claim(input.confirmationId,{action:"stages_save",subject:requestId,digest,required:true});
    this.ledger.consume(requestId);
    this.pending.delete(requestId);
    if (recheck) {
      const fresh = recheck();
      if (!fresh.ok) return fresh;
      if (operationDigest({...fresh.plan,updatedAt:plan.updatedAt,createdAt:plan.createdAt})!==operationDigest(plan))
        throw new AdmissionError("STAGE_PREVIEW_STALE","工作流展开结果已变化，请重新预览并确认。");
    }
    const edit = editStagePlan(plan);
    return this.plans.save({...edit,expectedRevision:plan.revision === 1 ? null : plan.revision-1},plan);
  }
}
