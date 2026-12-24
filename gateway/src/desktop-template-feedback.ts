import { AdmissionError } from "./collaboration.js";
import { desktopExact } from "./desktop-dispatch.js";
import { operationDigest } from "./operation-admission.js";
import { templateContentHash, type FeedbackDecision, type ProjectTemplate, type ProjectTemplateStore } from "./project-template.js";
import type { FeedbackEvidence } from "./template-feedback-evidence.js";
import { feedbackWindows } from "./template-feedback-rule.js";

const stale = ():never=>{throw new AdmissionError("FEEDBACK_CHANGED","证据、模板或处理状态有变化，请刷新后重新核对。");};
const actionNames={ignore:"忽略本次证据",defer:"稍后处理",adopt:"采纳建议",rollback:"回退建议"};
type State="proposed"|"deferred"|"adopted"|"rolled_back";
type Entry={decision:FeedbackDecision;state:State;canRollback:boolean;recurrence:{hits:number;samples:number}|null};

export class DesktopTemplateFeedback {
  constructor(private readonly templates:ProjectTemplateStore,
    private readonly read:(source:ProjectTemplate)=>FeedbackEvidence[]) {}

  private collect(templateId:unknown) {
    if (typeof templateId!=="string" || !/^tmpl-[A-Za-z0-9-]{8,64}$/.test(templateId)) return stale();
    const source=this.templates.get(templateId);
    if (!source || source.archivedAt) return stale();
    const sourceDigest=templateContentHash(source);
    const history=this.templates.feedback(templateId);
    const entries:Entry[]=[];
    const rows=this.read(source);
    const windows=feedbackWindows(source,rows);
    for (const window of windows) {
      const {projectId,checkId,from,to,evidenceDigest,evidence,commandHash,samples,hits}=window;
      if (samples!==10 || hits<3) continue;
      const sourceVersion=source.templateVersion;
      const id=operationDigest(["node-test-cwd/1",templateId,sourceVersion,sourceDigest,projectId,checkId,
        commandHash,from,to,evidenceDigest]);
      const prior=history.filter(d=>d.id===id).at(-1);
      if (prior && prior.action!=="defer") continue;
      const decision:FeedbackDecision={id,templateId,sourceVersion,sourceDigest,projectId,checkId,from,to,evidenceDigest,evidence,
        action:"adopt",resultVersion:null,resultDigest:null};
      entries.push({decision,state:prior?"deferred":"proposed",canRollback:false,recurrence:null});
    }
    for (const adopted of history.filter(d=>d.action==="adopt").reverse()) {
      const rolled=history.find(d=>d.id===adopted.id && d.action==="rollback");
      const version=this.templates.get(templateId,adopted.resultVersion!);
      if (!version || templateContentHash(version)!==adopted.resultDigest) continue;
      const same=sourceDigest===adopted.resultDigest;
      const metric=feedbackWindows(version,same?rows:this.read(version),adopted)
        .find(w=>w.projectId===adopted.projectId && w.checkId===adopted.checkId);
      entries.push({decision:rolled??adopted,state:rolled?"rolled_back":"adopted",canRollback:same && !rolled,
        recurrence:metric ? {hits:metric.hits,samples:metric.samples} : null});
    }
    const n=windows.reduce((count,item)=>Math.max(count,item.samples),0);
    const observation=windows.length
      ? "当前版本按检查项分别统计，最多已核实 "+n+" / 10 个任务。"+(n<10?"样本不足，继续观察。":"同一项至少 3 次工作目录错误才提示。")
      : "当前版本没有可推荐的下级模块目录。只统计工作流中可追溯到此项目与模板版本的独立复核记录。";
    return {entries,observation,source};
  }

  list(input:unknown) {
    desktopExact(input,["templateId"]);
    const {entries,observation}=this.collect(input.templateId);
    return {observation,items:entries.map(({decision,state,canRollback,recurrence})=>{
      const {id,evidenceDigest,templateId,sourceVersion,projectId,checkId,from,to,resultVersion,evidence}=decision;
      return {id,evidenceDigest,templateId,sourceVersion,projectId,checkId,from,to,resultVersion,evidence,
        state,canRollback,recurrence,hits:evidence.length,samples:10};
    })};
  }

  private terms(request:unknown) {
    desktopExact(request,["templateId","id","evidenceDigest","sourceVersion","action"]);
    const {templateId,id,evidenceDigest,sourceVersion,action}=request;
    if (action!=="ignore" && action!=="defer" && action!=="adopt" && action!=="rollback") return stale();
    const {entries,source}=this.collect(templateId);
    const entry=entries.find(({decision:d})=>d.id===id && d.evidenceDigest===evidenceDigest && d.sourceVersion===sourceVersion);
    if (!entry || (action==="rollback" ? !entry.canRollback :
      entry.state!=="proposed" && (entry.state!=="deferred" || action==="defer"))) return stale();
    const decision:FeedbackDecision={...entry.decision,action,resultVersion:null,resultDigest:null};
    const {checkId,projectId,from,to,evidence}=decision;
    const version=source.templateVersion;
    const description=[
      actionNames[action]+"  ·  "+JSON.stringify(source.name)+" v"+version,
      "项目  "+projectId+"  ·  检查  "+JSON.stringify(checkId),
      "原始命中 "+evidence.length+" / 10，前后均有同一工作目录断言失败。",
      "证据引用  "+evidence.join("、"),
      (action==="rollback"?"恢复目录  "+to+" → "+from:"建议目录  "+from+" → "+to),
      action==="ignore"?"同一证据不再提示，保留原模板。":action==="defer"?"保留建议供稍后处理，模板不变。":
        "仅为此项检查更改工作目录并另存 v"+(version+1)+"。现有任务和固定版本的工作流保持不变。",
      "不会派工、更换模型、改变授权、写入范围或移除必需检查。",
    ].join("\n");
    return {decision,description,digest:operationDigest([decision,description,templateContentHash(source),entry.state])};
  }

  preview(request:unknown) {
    const {description,digest}=this.terms(request);
    return {description,digest};
  }
  // Page commands end at the native dialog. The private pipe repeats all
  // checks after consent. Only the store can construct the new template.
  commit(input:unknown) {
    desktopExact(input,["request","digest"]);
    const {decision,digest}=this.terms(input.request);
    if (input.digest!==digest) return stale();
    const result=this.templates.decideFeedback(decision);
    if (!result.ok) throw new AdmissionError("FEEDBACK_CHANGED",result.rejection.message);
    return {ok:true as const};
  }
}
