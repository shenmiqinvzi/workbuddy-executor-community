import path from "node:path";
import { z } from "zod";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { scrubText } from "./delivery-export.js";
import { resolveDesktopProject } from "./desktop-projects.js";
import { operationDigest } from "./operation-admission.js";
import { templateContentHash, type ProjectTemplate, type ProjectTemplateStore } from "./project-template.js";
import { validateStagePlan, type StageIssue, type StagePlanInput } from "./stage-plan-validation.js";
import type { TaskContractCheck } from "./task-contract.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

const secret = (s: string) => scrubText(s.normalize("NFKC")).redacted ||
  /(?:令牌|密码|密钥|凭据|api[-_ ]?key|token|password|secret|cookie|authorization)["']?\s*[:=：]\s*\S/iu.test(s);
const plain = (s: string) => s === s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u.test(s) && !secret(s);
const text = (max: number) => z.string().min(1).max(max).refine(plain);
const identifier = text(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const reserved = /^(?:session|task|model|provider|executor|execution|confirmation|connection|attempt|authorization|binding|evidence|result|token|apiKey|password|secret|credential|cookie)(?:id)?$/i;
const key = text(32).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
  .refine(s => !Object.hasOwn(Object.prototype,s) && !reserved.test(s.replaceAll("_","")));
const version = z.number().int().positive();
const named = z.strictObject({ name: key, kind: z.enum(["text", "path"]), label: text(120), defaultValue: text(500) });
const check = z.discriminatedUnion("kind", [
  z.strictObject({ id: identifier, kind: z.literal("semantic"), definition: text(2000) }),
  z.strictObject({ id: identifier, kind: z.literal("node_test"), file: text(500), inputs: z.array(text(500)).max(100) }),
]);
const template = z.strictObject({
  id: identifier.refine(s => !s.startsWith("tmpl-")), version, objective: text(8000),
  allowedChanges: z.array(text(500)).max(100), checks: z.array(check).min(1).max(100),
});
const stage = z.strictObject({
  id: identifier, role: text(120), templateId: z.union([identifier, text(69).regex(/^tmpl-[A-Za-z0-9-]{8,64}$/)]),
  templateVersion: version, dependencies: z.array(z.strictObject({
    stageId: identifier, requirement: z.enum(["accepted", "adopted", "report"]),
  })).max(32),
  deliverables: z.array(text(2000)).min(1).max(100), deliveryConditions: z.array(text(2000)).min(1).max(100),
  timeoutSeconds: z.number().int().min(1).max(86400), maxAttempts: z.number().int().min(1).max(100),
});
const schema = z.strictObject({
  schemaVersion: z.literal("workflow/1"), title: text(120), objective: text(8000), parameters: z.array(named).max(32),
  templates: z.array(template).max(64), stages: z.array(stage).min(1).max(32),
});
export type WorkflowDefinition = z.infer<typeof schema>;
type Store = Pick<ProjectTemplateStore, "get">;
type Options = {
  workspace: string; parameters: Record<string,string>; planId: string;
  policy: {maxAttempts:number; maxTimeoutSeconds:number};
};
type Failure = {ok:false; issues:StageIssue[]};
type Source = { stageId:string; templateId:string; templateVersion:number; templateDigest:string };
type Expansion = {ok:true; input:StagePlanInput; adjustments:string[]; templates:Source[]};

class Invalid extends Error {
  constructor(readonly issues:StageIssue[]) { super("Invalid workflow."); }
}
function problem(field: string, code: string, message: string, stageId: string|null = null): never {
  throw new Invalid([{field, code, message, stageId}]);
}
function failure(e: unknown): Failure {
  return {ok:false, issues:e instanceof Invalid ? e.issues : [
    {stageId:null,field:"workflow",code:"INVALID_WORKFLOW",message:"工作流数据或模板记录无法核实。"},
  ]};
}

// Validate the in-process input too. Getters, sparse arrays and fields dropped
// by JSON serialization must not change the content between preview and save.
function bounded(value: unknown, field: string) {
  let size = 0;
  function visit(item: unknown, depth: number) {
    if (depth > 8 || size > 49152) throw Error();
    if (item === null || typeof item === "boolean" || typeof item === "string" || (typeof item === "number" && Number.isFinite(item))) {
      size += typeof item === "string" && item.length > 49152 ? item.length : Buffer.byteLength(JSON.stringify(item));
      return;
    }
    if (!item || typeof item !== "object") throw Error();
    const array = Array.isArray(item), proto = Object.getPrototypeOf(item);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) throw Error();
    const keys = Reflect.ownKeys(item);
    if (array && (keys.pop() !== "length" || keys.length !== item.length)) throw Error();
    if (keys.length > 100) throw Error();
    size += keys.length + 2;
    keys.forEach((k, i) => {
      if (typeof k !== "string" || k.length > 100 || (array && String(i) !== k)) throw Error();
      const prop = Object.getOwnPropertyDescriptor(item,k)!;
      if (!prop.enumerable || !("value" in prop)) throw Error();
      if (!array) size += Buffer.byteLength(JSON.stringify(k)) + 1;
      visit(prop.value, depth+1);
    });
  }
  try { visit(value,0); if (size > 49152) throw Error(); }
  catch { problem(field,"INVALID_WORKFLOW","请使用不超过 48 KiB 的普通 JSON 对象。"); }
}

function parse(value: unknown): WorkflowDefinition {
  bounded(value,"workflow");
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new Invalid(result.error.issues.slice(0,64).map(issue => {
    const field = issue.path.map((p,i) => typeof p === "number" ? "["+p+"]" : (i?".":"")+String(p)).join("");
    const unknown = issue.code === "unrecognized_keys";
    const kind = field.endsWith(".kind") && field.includes(".checks[");
    return {field:field || "workflow",stageId:null,
      code:unknown?"UNKNOWN_FIELD":kind?"UNKNOWN_CHECK":"INVALID_WORKFLOW",
      message:unknown?"请移除工作流未声明的附加字段。":kind?"检查仅支持 semantic 和 node_test。":"请核对字段类型、必填项、长度及敏感内容。"};
  }));
}

function graph(definition: WorkflowDefinition) {
  const ids = new Map<string, string[]>();
  const issues: StageIssue[] = [];
  definition.stages.forEach(({id,dependencies},i) => {
    if (ids.has(id)) problem("stages["+i+"].id","DUPLICATE_STAGE","阶段标识重复。",id);
    ids.set(id,dependencies.map(d=>d.stageId));
  });
  function reaches(from:string, target:string, seen = new Set<string>()):boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return !!ids.get(from)?.some(next=>reaches(next,target,seen));
  }
  definition.stages.forEach(({id,dependencies},i) => {
    const seen = new Set<string>();
    dependencies.forEach(({stageId},j) => {
      const field = "stages["+i+"].dependencies["+j+"].stageId";
      if (!ids.has(stageId)) problem(field,"UNKNOWN_DEPENDENCY","找不到所引用的前置阶段。",id);
      if (seen.has(stageId)) problem(field,"DUPLICATE_DEPENDENCY","前置阶段重复。",id);
      seen.add(stageId);
      if (issues.length < 64 && reaches(stageId,id))
        issues.push({field,stageId:id,code:"DEPENDENCY_CYCLE",message:"前置阶段形成循环。"});
    });
  });
  if (issues.length) throw new Invalid(issues);
}

const privatePart = /^(?:\.git|\.workbuddy|\.codex|\.agents|\.dsh|\.deepseek|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.env|\.mcp|\.config|credentials|secrets)(?:$|[.\-_])/i;
function relative(value: string, field: string, scope = false) {
  const raw = scope && value.endsWith("/**") ? value.slice(0,-3) : value;
  if (value.length > 500 || !plain(value) || raw.startsWith("-") ||
      raw.split("/").some(part => !/^[\p{L}\p{N}_.-][\p{L}\p{N}_. -]*$/u.test(part) || /[ .]$/.test(part) ||
        part.normalize("NFKC") !== part || privatePart.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)))
    problem(field,"WORKFLOW_PATH","请使用项目内普通相对路径，不能引用上级目录、私有文件或外部位置。");
  return value;
}

function prose(raw:string, field:string, max:number) {
  const value = raw.normalize("NFKC");
  if (!raw || raw.length > max || !plain(raw) ||
      /[{}\\\x60<>]|(?:^|[\s"'=:(,])(?:[~/]\/?|[a-zA-Z]:|[.]{2}(?:\/|$))|\.\.\/|[a-z]:\/|\/\/|%(?:2e|2f|5c|3a|25)|\$\(/iu.test(value))
    problem(field,"WORKFLOW_TEXT","请填写单行普通文字，去掉外部路径、嵌套占位符、脚本或凭据。");
  return raw;
}

function bindings(definition:WorkflowDefinition, args: Record<string,string>) {
  bounded(args,"parameters");
  if (!args || typeof args !== "object" || Array.isArray(args))
    problem("parameters","INVALID_PARAMETER","参数须为键值对象。");
  const fields = new Map<string,{kind:"path"|"text";value:string}>();
  definition.parameters.forEach(({name,kind,defaultValue},i) => {
    const base = "parameters["+i+"]";
    if (fields.has(name)) problem(base+".name","DUPLICATE_PARAMETER","参数名重复。");
    const checkValue = (value:unknown,field:string) => {
      if (typeof value !== "string") problem(field,"INVALID_PARAMETER","参数必须是字符串。");
      if (kind === "path") return relative(value,field);
      if (/[;&|$@%/]|(?:^|\s)-/.test(value.normalize("NFKC")))
        problem(field,"INVALID_PARAMETER","文字参数不能携带命令、路径或嵌套参数。");
      return prose(value,field,500);
    };
    prose(definition.parameters[i]!.label,base+".label",120);
    const fallback = checkValue(defaultValue,base+".defaultValue");
    const value = Object.hasOwn(args,name) ? checkValue(args[name],"parameters."+name) : fallback;
    fields.set(name,{kind,value});
  });
  if (Object.keys(args).some(name=>!fields.has(name))) problem("parameters","UNKNOWN_PARAMETER","含工作流未声明的参数。");
  return (raw:string,field:string,mode:"scope"|"path"|number) => {
    // A slash after Chinese prose or punctuation may start an absolute path.
    // Typed path parameters are checked separately and may use Chinese directories.
    if (typeof mode==="number" && /(?:^|[^a-zA-Z0-9_.}-])\//u.test(raw.normalize("NFKC")))
      problem(field,"WORKFLOW_TEXT","请去掉外部路径。中文目录请使用路径参数。");
    const value = raw.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]{0,31})\}\}/g,(_,name:string) => {
      const item = fields.get(name);
      if (!item) return problem(field,"UNKNOWN_PARAMETER","请先声明占位符引用的参数。");
      if (typeof mode !== "number" && item.kind !== "path") return problem(field,"PARAMETER_KIND","路径只能使用路径参数。");
      return item.value;
    });
    return typeof mode === "number" ? prose(value,field,mode) : relative(value,field,mode === "scope");
  };
}

type NamedCheck = z.infer<typeof check>;
type NodeCheck = Extract<NamedCheck,{kind:"node_test"}> & {directory?:string; timeoutSeconds?:number};
type Terms = {objective:string; allowedChanges:string[]; checks:(NamedCheck|NodeCheck)[];
  digest:string; timeoutSeconds?:number; maxAttempts?:number};

// A legacy command is recognized only if it can be losslessly represented by
// our one command form. Its old root is lexical data, never a read target.
function legacyNode(raw:TaskContractCheck, root:string|undefined, field:string):NodeCheck {
  const reject = (part=""):never => problem(field+part,"UNKNOWN_COMMAND","只能使用当前 Node 的固定测试命令和项目内文件参数。");
  const parsed = parseCommandSpec(raw.definition,{position:field});
  if (!parsed.ok || !root || !path.isAbsolute(root) || /^[\\/]{2}/.test(root) ||
      /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(root)) return reject();
  const {executable,cwd,inputs,args,timeoutSeconds} = parsed.spec;
  // JSON.parse alone silently keeps the last value of a repeated field.
  if (raw.definition.replace(/"(?:[^"\\]|\\.)*"/g,"").split(":").length !== 6) return reject();
  if (executable !== process.execPath) return reject(".executable");
  if (args.length !== 3 || args[0] !== "--test" || args[1] !== "--test-reporter=tap") return reject(".args");
  const operand = (base:string,file:string,part:string) => {
    if (/^(?:[\\/]{2}|[a-zA-Z]:(?![\\/]))/.test(file) || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(file) ||
        /[\u0000-\u001f]/.test(file) || (path.win32.isAbsolute(file) && !path.isAbsolute(file))) return reject(part);
    const resolved = path.resolve(base,file);
    if (!insideDirectory(base,resolved)) return reject(part);
    const result = path.relative(base,resolved).split(path.sep).join("/");
    if (!result && part === ".cwd") return "";
    return relative(result,field+part);
  };
  const directory = operand(root,cwd,".cwd");
  const file = operand(cwd,args[2]!,".args[2]");
  return {id:raw.id,kind:"node_test",directory,timeoutSeconds,file,
    inputs:inputs!.map((name,i)=>operand(cwd,name,".inputs["+i+"]"))};
}

function oldTemplate(item:ProjectTemplate,field:string):Terms {
  const p = item.project;
  if (item.archivedAt || item.kind !== "manual" || p.scope.permittedMetadata.length ||
      !p.requiredChecks.length || p.requiredChecks.length > 100 ||
      !Number.isSafeInteger(p.maxAttempts) || p.maxAttempts < 1 || p.maxAttempts > 100 ||
      !Number.isSafeInteger(p.timeoutSeconds) || p.timeoutSeconds < 1 || p.timeoutSeconds > 86400)
    problem(field,"UNSUPPORTED_TEMPLATE","请选择未归档的手动模板，含必需检查且不修改元数据。");
  return {
    objective:p.objectiveTemplate, allowedChanges:p.scope.allowedChanges, maxAttempts:p.maxAttempts,
    timeoutSeconds:p.timeoutSeconds, digest:templateContentHash(item),
    checks:p.requiredChecks.map((c,i) => {
      const at = field+".checks["+i+"]";
      if (c.kind === "semantic") return {id:c.id,kind:"semantic",definition:c.definition};
      if (c.kind !== "command") return problem(at+".kind","UNKNOWN_CHECK","单任务模板含不支持的检查类型。");
      return legacyNode(c,p.workspaceRoot,at+".definition");
    }),
  };
}

function render(terms:Terms, field:string, bind:ReturnType<typeof bindings>):Terms {
  const unique = new Set<string>();
  const objective = bind(terms.objective,field+".objective",8000);
  const allowedChanges = terms.allowedChanges.map((s,i)=>bind(s,field+".allowedChanges["+i+"]","scope"));
  const checks = terms.checks.map((c,i):NamedCheck|NodeCheck => {
    const at = field+".checks["+i+"]";
    if (!identifier.safeParse(c.id).success || unique.has(c.id))
      problem(at+".id","INVALID_CHECK_ID","请使用有效且不重复的检查编号。");
    unique.add(c.id);
    if (c.kind === "semantic") return {...c,definition:bind(c.definition,at+".definition",2000)};
    const file = bind(c.file,at+".file","path");
    if (!/\.(?:cjs|mjs|js)$/i.test(file)) problem(at+".file","WORKFLOW_PATH","Node 测试文件须为 .js、.cjs 或 .mjs。");
    const inputs = c.inputs.map((name,j)=>bind(name,at+".inputs["+j+"]","path"));
    return {...c,file,inputs:[...new Set([file,...inputs])]};
  });
  return {...terms,objective,allowedChanges,checks};
}

function prepare(value:unknown, store:Store, parameters:Record<string,string> = {}) {
  const definition = parse(value);
  graph(definition);
  const bind = bindings(definition,parameters);
  const title = bind(definition.title,"title",120);
  const objective = bind(definition.objective,"objective",8000);
  const byVersion = new Map<string,Terms>();
  definition.templates.forEach((t,i) => {
    const key = t.id+":"+t.version, field = "templates["+i+"]";
    if (byVersion.has(key)) problem(field+".version","DUPLICATE_TEMPLATE","同一模板的版本号重复。");
    byVersion.set(key,render({ ...t,digest:operationDigest(t) },field,bind));
  });
  const stages = definition.stages.map((s,i) => {
    const field = "stages["+i+"]", key = s.templateId+":"+s.templateVersion;
    const legacy = s.templateId.startsWith("tmpl-");
    if (legacy && !byVersion.has(key)) {
      let old;
      try { old = store.get(s.templateId,s.templateVersion); }
      catch { problem(field+".templateVersion","TEMPLATE_UNAVAILABLE","无法读取指定版本的单任务模板。",s.id); }
      if (old && old.templateId === s.templateId && old.templateVersion === s.templateVersion)
        byVersion.set(key,render(oldTemplate(old,field+".template"),field+".template",bind));
    }
    const terms = byVersion.get(key);
    if (!terms) return problem(field+".templateVersion","WORKFLOW_TEMPLATE_NOT_FOUND","找不到此阶段指定的模板版本。",s.id);
    const role = bind(s.role,field+".role",120);
    const deliverables = s.deliverables.map((v,j)=>bind(v,field+".deliverables["+j+"]",2000));
    const deliveryConditions = s.deliveryConditions.map((v,j)=>bind(v,field+".deliveryConditions["+j+"]",2000));
    return {stage:{...s,role,deliverables,deliveryConditions},terms};
  });
  return {definition,title,objective,stages};
}

export function checkWorkflow(value:unknown,store:Store): {ok:true;definition:WorkflowDefinition}|Failure {
  try { return {ok:true,definition:prepare(value,store).definition}; }
  catch (error) { return failure(error); }
}

export function expandWorkflow(value:unknown,store:Store,options:Options):Expansion|Failure {
  try {
    const {policy,planId,parameters} = options;
    if (!policy || !Number.isSafeInteger(policy.maxAttempts) || policy.maxAttempts < 1 ||
        !Number.isSafeInteger(policy.maxTimeoutSeconds) || policy.maxTimeoutSeconds < 1)
      problem("policy","INVALID_POLICY","无法核实当前轮次和时限策略。");
    if (!identifier.safeParse(planId).success) problem("planId","INVALID_ID","请使用新生成的有效计划编号。");
    const {definition,title,objective,stages} = prepare(value,store,parameters);
    if (typeof options.workspace !== "string" || /^[\\/]{2}/.test(options.workspace.trim()))
      problem("workspace","WORKFLOW_PATH","请选择本机项目目录。");
    const target = resolveDesktopProject(options.workspace);
    if (!target.ok) return problem("workspace",target.code,target.message);
    const workspace = target.identity.realPath;
    const adjustments:string[] = [], templates:Source[] = [];
    const input:StagePlanInput = {id:planId,expectedRevision:null,workspace,title,objective,stages:stages.map(({stage:s,terms}) => {
      const {id,templateId,templateVersion,dependencies,role,deliverables,deliveryConditions} = s;
      templates.push({stageId:id,templateId,templateVersion,templateDigest:terms.digest});
      const maxAttempts = Math.min(s.maxAttempts,policy.maxAttempts,terms.maxAttempts ?? 100);
      const timeoutSeconds = Math.min(s.timeoutSeconds,policy.maxTimeoutSeconds,terms.timeoutSeconds ?? 86400);
      if (s.maxAttempts > maxAttempts) adjustments.push(id+" 受模板或当前策略限制，从 "+s.maxAttempts+" 轮调为 "+maxAttempts+" 轮。");
      if (s.timeoutSeconds > timeoutSeconds) adjustments.push(id+" 受模板或当前策略限制，从 "+s.timeoutSeconds+" 秒调为 "+timeoutSeconds+" 秒。");
      const requiredChecks = terms.checks.map((item):TaskContractCheck => {
        if (item.kind === "semantic") return {...item};
        const check:NodeCheck = item;
        const cwd = path.join(workspace,check.directory ?? "");
        const seconds = Math.min(timeoutSeconds,check.timeoutSeconds ?? timeoutSeconds);
        if (check.timeoutSeconds && seconds < check.timeoutSeconds)
          adjustments.push(id+" 的检查 "+check.id+" 从 "+check.timeoutSeconds+" 秒调为 "+seconds+" 秒。");
        const spec = {executable:process.execPath,args:["--test","--test-reporter=tap",path.join(cwd,check.file)],
          cwd,timeoutSeconds:seconds,inputs:check.inputs.map(v=>path.join(cwd,v))};
        return {id:check.id,kind:"command",definition:JSON.stringify(spec)};
      });
      return {id,role,objective:terms.objective,dependencies,inputRefs:dependencies.map(d=>d.stageId),
        deliverables,deliveryConditions,timeoutSeconds,maxAttempts,requiredChecks,
        scope:{allowedChanges:terms.allowedChanges,permittedMetadata:[]}};
    })};
    const verified = validateStagePlan(input,policy.maxAttempts);
    if (!verified.ok) return verified;
    // A read-only stage can mention a path solely in its objective, outside
    // the scope and check inputs inspected by the stage-plan validator.
    for (const p of definition.parameters) if (p.kind === "path") {
      const file = Object.hasOwn(parameters,p.name) ? parameters[p.name]! : p.defaultValue;
      try { resolveWorkspaceRead(workspace,file); }
      catch { problem("parameters."+p.name,"WORKFLOW_PATH","请核对路径边界和目录或文件链接。"); }
    }
    return {ok:true,input:verified.input,adjustments,templates};
  } catch(error) { return failure(error); }
}
