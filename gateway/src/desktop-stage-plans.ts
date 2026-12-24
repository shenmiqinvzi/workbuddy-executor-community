import { randomUUID } from "node:crypto";
import { AdmissionError } from "./collaboration.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact } from "./desktop-dispatch.js";
import { operationDigest } from "./operation-admission.js";
import { editStagePlan, StagePlans, type StagePlan } from "./stage-plans.js";

interface Preview {
  plan: StagePlan;
  requestId: string;
  digest: string;
  expiresAt: string;
}
function describe(plan: StagePlan) {
  const lines = [
    "只保存到本机，不会准备模型、派工、批准执行或改动项目文件。",
    "计划  " + plan.title + "  ·  " + plan.id + "  ·  版本 " + plan.revision,
    "目标  " + plan.objective,
  ];
  const types = {report:"报告",accepted:"已验收",adopted:"已写回原项目"};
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
    private readonly clock: () => number = Date.now) { this.ledger = new ConfirmationLedger(clock); }
  preview(input: unknown) {
    if (!this.writable) throw new AdmissionError("STAGE_READ_ONLY","当前连接只读，不能保存阶段计划。");
    const result = this.plans.preview(input);
    if (!result.ok) return result;
    const plan = result.plan, requestId = randomUUID(), expiresAt = new Date(this.clock()+300_000).toISOString();
    const digest = operationDigest({plan,requestId,expiresAt});
    if (this.pending.size >= 16) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(requestId,{plan,requestId,digest,expiresAt});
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
    const {requestId,digest,plan} = this.find(input.requestId,input.digest);
    this.ledger.claim(input.confirmationId,{action:"stages_save",subject:requestId,digest,required:true});
    this.ledger.consume(requestId);
    this.pending.delete(requestId);
    const edit = editStagePlan(plan);
    return this.plans.save({...edit,expectedRevision:plan.revision === 1 ? null : plan.revision-1},plan);
  }
}
