import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AdmissionError } from "./collaboration.js";
import { operationDigest } from "./operation-admission.js";
import { templateContentHash, type ProjectTemplateStore } from "./project-template.js";
import { checkWorkflow, expandWorkflow, type WorkflowDefinition } from "./workflow-definition.js";
import { examples } from "./workflow-examples.js";
import type { StageIssue } from "./stage-plan-validation.js";

export type Templates = Pick<ProjectTemplateStore,"get">;
export type WorkflowOrigin = {
  id:string; version:number; digest:string; adjustments:string[]; edited?:true;
  tasks:{stageId:string; taskId:string; templateId:string; templateVersion:number; templateDigest:string}[];
};
type Access = <T>(write:boolean,run:(db:DatabaseSync|null)=>T)=>T;
type RecordBody = {
  id:string; version:number; definition:WorkflowDefinition; pins:Record<string,string>; rollbackVersion:number|null;
};
type Stored = RecordBody & {digest:string;builtin:boolean};
type Row = {id:string;version:number;body:string;digest:string};
type Failure = {ok:false;issues:StageIssue[]};
const limit = 256;
const identifier = (s:unknown):s is string => typeof s === "string" && /^wf-[a-z0-9-]{1,60}$/.test(s);
const positive = (n:unknown):n is number => typeof n === "number" && Number.isSafeInteger(n) && n>0;
const builtins = new Map(Object.entries(examples).map(([id,definition])=>{
  const terms = {id,version:1,definition:structuredClone(definition),pins:{},rollbackVersion:null};
  return [id,{...terms,digest:operationDigest(terms),builtin:true}];
}));
function problem(field:string,code:string,message:string):Failure {
  return {ok:false,issues:[{stageId:null,field,code,message}]};
}
const conflict = () => problem("expectedVersion","WORKFLOW_CONFLICT","当前版本已变化，请保留编辑并重新读取。");
const missing = () => problem("version","WORKFLOW_NOT_FOUND","找不到所选工作流版本，请刷新目录。");
const changed = () => problem("definition","WORKFLOW_CHANGED","工作流或所引用的模板内容已变化，请重新核对。");
function detail({id,version,digest,builtin,definition}:Stored) {
  return {id,version,digest,builtin,definition:structuredClone(definition)};
}
function present(db:DatabaseSync|null):db is DatabaseSync {
  return !!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_versions'").get();
}
function decode(row:Row):Stored {
  const value:RecordBody = JSON.parse(row.body);
  if (!identifier(row.id) || !positive(row.version) || builtins.has(row.id) ||
      value.id !== row.id || value.version !== row.version || operationDigest(value)!==row.digest)
    throw new AdmissionError("WORKFLOW_INTEGRITY","无法核对工作流历史。");
  return {...value,digest:row.digest,builtin:false};
}
function find(db:DatabaseSync|null,id:string,version?:number):Stored|null {
  if (builtins.has(id)) return !version || version===1 ? builtins.get(id)! : null;
  if (!present(db)) return null;
  const row = version === undefined
    ? db.prepare("SELECT * FROM workflow_versions WHERE id=? ORDER BY version DESC LIMIT 1").get(id)
    : db.prepare("SELECT * FROM workflow_versions WHERE id=? AND version=?").get(id,version);
  return row ? decode(row as Row) : null;
}

// Only content hashes of pinned project templates enter storage. Source roots,
// recommendations, sessions and prior execution data never enter a definition.
function track(store:Templates) {
  const pins:Record<string,string> = {};
  const templates:Templates = {get(id,version) {
    const item = store.get(id,version);
    if (item) pins[id+"@"+version] = templateContentHash(item);
    return item;
  }};
  return {templates,pins};
}

export class WorkflowVersions {
  constructor(private readonly access:Access) {}
  catalog() {
    return this.access(false,db=>{
      const records:Stored[] = [...builtins.values()];
      if (present(db)) {
        const rows = db.prepare("SELECT * FROM workflow_versions ORDER BY id,version DESC LIMIT ?").iterate(limit+1);
        for (const row of rows) {
          if (records.length>=limit+builtins.size) throw Error();
          records.push(decode(row as Row));
        }
      }
      return {items:records.map(({id,definition,version,digest,builtin})=>({id,title:definition.title,version,digest,builtin}))};
    });
  }
  detail(id:unknown,version:unknown) {
    const record = identifier(id) && positive(version) && this.access(false,db=>find(db,id,version));
    if (!record) throw new AdmissionError("WORKFLOW_NOT_FOUND","找不到指定版本。");
    return detail(record);
  }
  change(request:Record<string,unknown>,store:Templates,write:boolean) {
    const {id,expectedVersion,rollbackVersion,definition} = request;
    const create = id===null && expectedVersion===null;
    if (!create && (!identifier(id) || builtins.has(id) || !positive(expectedVersion))) return conflict();
    if (rollbackVersion!==null && (create || !positive(rollbackVersion) || !positive(expectedVersion) || rollbackVersion>=expectedVersion))
      return problem("rollbackVersion","WORKFLOW_ROLLBACK","请选择当前工作流的较早版本。");
    const {templates,pins} = track(store);
    const checked = checkWorkflow(definition,templates);
    if (!checked.ok) return checked;
    const key = identifier(id) ? id : "wf-"+randomUUID();
    return this.access(write,db=>{
      const current = find(db,key);
      if ((current?.version??null)!==expectedVersion) return conflict();
      if (positive(rollbackVersion)) {
        const source = find(db,key,rollbackVersion);
        if (!source) return missing();
        if (operationDigest([source.definition,source.pins]) !== operationDigest([checked.definition,pins])) return changed();
      }
      if (present(db) && Number(db.prepare("SELECT count(*) AS n FROM workflow_versions").get()?.n)>=limit)
        return problem("version","WORKFLOW_LIMIT","本机工作流已达 256 个历史版本，仍可读取和实例化。");
      if (!write) return {ok:true as const};
      const body:RecordBody = {id:key,version:(current?.version??0)+1,definition:checked.definition,pins,rollbackVersion};
      const digest = operationDigest(body);
      db!.exec(`CREATE TABLE IF NOT EXISTS workflow_versions(
        id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,version))`);
      db!.prepare("INSERT INTO workflow_versions(id,version,digest,body) VALUES(?,?,?,?)")
        .run(key,body.version,digest,JSON.stringify(body));
      return {ok:true as const,record:detail({...body,digest,builtin:false})};
    });
  }
  expand(request:Record<string,unknown>,store:Templates,planId:string,policy:{maxAttempts:number;maxTimeoutSeconds:number}) {
    const {id,version,digest,workspace,parameters} = request;
    if (!identifier(id) || !positive(version)) return missing();
    const record = this.access(false,db=>find(db,id,version));
    if (!record) return missing();
    if (digest!==record.digest) return changed();
    const {templates,pins} = track(store);
    const result = expandWorkflow(record.definition,templates,{workspace:workspace as string,parameters:parameters as Record<string,string>,planId,policy});
    if (!result.ok) return result;
    if (operationDigest(record.pins)!==operationDigest(pins)) return changed();
    const tasks = result.templates.map(t=>({...t,taskId:"task-"+operationDigest([planId,t.stageId]).slice(0,40)}));
    const origin:WorkflowOrigin = {id,version,digest:record.digest,adjustments:result.adjustments,tasks};
    return {ok:true as const,input:result.input,origin};
  }
}
