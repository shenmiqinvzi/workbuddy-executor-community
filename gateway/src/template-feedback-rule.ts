import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compareChecks, type CheckStage } from "./check-comparison.js";
import { captureCheckFingerprint } from "./check-fingerprint.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { operationDigest } from "./operation-admission.js";
import { templateContentHash, type ProjectTemplate } from "./project-template.js";
import type { FeedbackEvidence } from "./template-feedback-evidence.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

const relative = (root:string,value:string)=>path.relative(root,value).split(path.sep).join("/") || ".";
const hash = (bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
function checkedFile(stage:CheckStage,name:string) {
  if (!name || !Object.hasOwn(stage.hashes,name)) throw Error();
  const stat=fs.lstatSync(name);
  if (!stat.isFile() || stat.nlink!==1 || stat.size>2*1024*1024) throw Error();
  const bytes=fs.readFileSync(name);
  if (hash(bytes)!==stage.hashes[name]) throw Error();
  return bytes.toString("utf8");
}

// Only recognize a literal Node strictEqual assertion about the execution
// directory. No test output is ever interpreted as a path to open or as code.
function mismatch(stage:CheckStage,from:string,to:string,name:string) {
  if (!stage.evidenceRef || !stage.fingerprint || stage.report.format!=="tap") return false;
  const record=JSON.parse(checkedFile(stage,stage.evidenceRef));
  const base=record.execution?.workspace ?? stage.fingerprint.root;
  const actual=record.execution?.spec ?? record;
  const cwd=path.resolve(base,from),wanted=path.resolve(base,to);
  if (cwd===wanted || actual.cwd!==cwd || actual.executable!==process.execPath || actual.args?.[0]!=="--test" ||
      actual.args[1]!=="--test-reporter=tap" || actual.args.length!==3 || !insideDirectory(wanted,actual.args[2])) return false;
  const lines=checkedFile(stage,record.stdout).split(/\r?\n/);
  const start=lines.findIndex(line=>/^not ok [1-9]\d* - /.test(line) && line.replace(/^not ok \d+ - /,"")===name);
  if (start<0 || lines[start+1]!=="  ---") return false;
  const end=lines.indexOf("  ...",start+2);
  if (end<0 || end-start>300) return false;
  const fields=new Map<string,string>();
  for (const line of lines.slice(start+2,end)) {
    const item=/^  ([a-zA-Z]+): (.*)$/.exec(line);
    if (!item) continue;
    if (fields.has(item[1]!)) return false;
    fields.set(item[1]!,item[2]!);
  }
  const literal=(value:string)=>"'"+value.replaceAll("\\","\\\\")+"'";
  return fields.get("code")==="'ERR_ASSERTION'" && fields.get("operator")==="'strictEqual'" &&
    fields.get("name")==="'AssertionError'" && fields.get("failureType")==="'testCodeFailure'" &&
    fields.get("expected")===literal(wanted) && fields.get("actual")===literal(cwd);
}

type Observation = {taskId:string;time:number;reference:string;hit:boolean};
type Window = {
  checkId:string;projectId:string;from:string;to:string;commandHash:string;
  samples:number;hits:number;evidence:string[];evidenceDigest:string;
};
function issue(row:FeedbackEvidence,from:string,to:string):boolean|null {
  const {before,after}=row;
  const delta=compareChecks(before,after);
  if (!delta.comparable || before.report.format!=="tap" || !delta.cases.length ||
      delta.cases.some(c=>["missing","added","unknown"].includes(c.change))) return null;
  if (after.status==="passed" && delta.cases.every(c=>c.after==="passed")) return false;
  const failed=delta.cases.filter(c=>c.after==="failed");
  if (failed.length!==1 || failed[0]!.change!=="persistent_failure") return null;
  const name=failed[0]!.name;
  try { return mismatch(before,from,to,name) && mismatch(after,from,to,name) ? true : null; }
  catch { return null; }
}

// Discover a module from the template's own inputs, never from a report.
// The post-adoption observation window is tied to the new command and version.
export function feedbackWindows(template:ProjectTemplate,rows:FeedbackEvidence[],monitor?:{checkId:string;from:string;to:string}) {
  const root=template.project.workspaceRoot;
  if (!root || template.kind!=="manual" || template.archivedAt || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) return [];
  const project=resolveDesktopProject(root);
  if (!project.ok || project.linked || root!==project.identity.realPath) return [];
  const projectId=desktopProjectId(project.identity),digest=templateContentHash(template);
  const results:Window[]=[];
  for (const check of template.project.requiredChecks) {
    if (check.kind!=="command" || (monitor && monitor.checkId!==check.id)) continue;
    try {
      const parsed=parseCommandSpec(check.definition,{workspaceRoot:root});
      if (!parsed.ok) continue;
      const {cwd,inputs,args,executable}=parsed.spec;
      const file=args[2];
      if (executable!==process.execPath || args.length!==3 || args[0]!=="--test" || args[1]!=="--test-reporter=tap" ||
          !file || !path.isAbsolute(file) || !inputs?.includes(file) || inputs.some(f=>!path.isAbsolute(f))) continue;
      const current=captureCheckFingerprint(parsed.spec,root);
      const from=relative(root,cwd);
      let directory=path.dirname(file);
      while (directory!==cwd && insideDirectory(cwd,directory) && !fs.existsSync(path.join(directory,"package.json")))
        directory=path.dirname(directory);
      const to=relative(root,directory);
      if (monitor ? from!==monitor.to : to===from) continue;
      if (!insideDirectory(cwd,directory) || !inputs.every(v=>insideDirectory(directory,v))) continue;
      const manifest=resolveWorkspaceRead(root,relative(root,path.join(directory,"package.json")));
      const stat=fs.lstatSync(manifest);
      if (!stat.isFile() || stat.nlink!==1 || stat.size>1024*1024) continue;
      const moduleInfo=JSON.parse(fs.readFileSync(manifest,"utf8"));
      if (!moduleInfo || Array.isArray(moduleInfo) || typeof moduleInfo!=="object") continue;
      const unique=new Map<string,Observation|null>();
      for (const row of rows) {
        if (row.projectId!==projectId || row.templateId!==template.templateId || row.templateVersion!==template.templateVersion ||
            row.templateDigest!==digest || row.checkId!==check.id || row.commandHash!==current.commandHash ||
            row.after.fingerprint?.commandHash!==row.commandHash || row.after.fingerprint.scriptHash!==current.scriptHash ||
            !row.taskId || !Number.isFinite(Date.parse(row.createdAt))) continue;
        // After migration recognize a regression to the original directory
        // or a newly required nested package, never an arbitrary output path.
        let hit=issue(row,from,to);
        if (monitor && hit===null && insideDirectory(root,path.resolve(root,monitor.from)))
          hit=issue(row,from,monitor.from);
        if (hit===null) continue;
        const reference=operationDigest([row.taskId,row.before.id,row.after.id,row.before.hashes,row.after.hashes]).slice(0,24);
        const entry={taskId:row.taskId,time:Date.parse(row.createdAt),reference,hit};
        if (!unique.has(row.taskId)) unique.set(row.taskId,entry);
        else if (operationDigest(unique.get(row.taskId))!==operationDigest(entry)) unique.set(row.taskId,null);
      }
      const recent=[...unique.values()].filter((item):item is Observation=>item!==null)
        .sort((a,b)=>b.time-a.time||b.taskId.localeCompare(a.taskId)).slice(0,10);
      const evidence=recent.filter(s=>s.hit).map(s=>s.reference);
      results.push({checkId:check.id,projectId,from,to,commandHash:current.commandHash,
        samples:recent.length,hits:evidence.length,evidence,evidenceDigest:operationDigest(recent)});
    } catch { /* A missing script or a changed directory cannot support a suggestion. */ }
  }
  return results;
}
