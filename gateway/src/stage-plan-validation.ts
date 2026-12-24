import fs from "node:fs";
import path from "node:path";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { TASK_CONTRACT_LIMITS as limits, TASK_CONTRACT_SCHEMA_VERSION, validateTaskContract,
  type TaskContractCheck, type TaskContractScope } from "./task-contract.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

export interface Stage {
  id: string;
  role: string;
  objective: string;
  dependencies: Array<{ stageId: string; requirement: "report" | "accepted" | "adopted" }>;
  inputRefs: string[];
  scope: TaskContractScope;
  deliverables: string[];
  requiredChecks: TaskContractCheck[];
  deliveryConditions: string[];
  timeoutSeconds: number;
  maxAttempts: number;
}
export interface StagePlanInput {
  id: string; workspace: string; expectedRevision: number | null;
  title: string; objective: string; stages: Stage[];
}
export interface StageIssue { stageId: string | null; field: string; code: string; message: string }
type Result = { ok: true; input: StagePlanInput; projectId: string } | { ok: false; issues: StageIssue[] };
type Report = (field: string, code: string, message: string) => void;
const maxBytes = 48 * 1024;
const isId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
const isText = (value: unknown, limit: number) => typeof value === "string" && value.length <= limit &&
  !!value.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// Bound work before touching the filesystem. Only plain JSON data is accepted,
// including when the caller is in-process rather than the desktop transport.
function measure(input: unknown) {
  let bytes = 0;
  function visit(value: unknown, depth: number) {
    if (depth > 6) throw Error();
    if (value === null || typeof value === "boolean" || typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))) {
      bytes += typeof value === "string" && value.length > maxBytes ? value.length : Buffer.byteLength(JSON.stringify(value));
      return;
    }
    if (!value || typeof value !== "object") throw Error();
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw Error();
    const keys = Reflect.ownKeys(value);
    if (array && keys.pop() !== "length") throw Error();
    if (array && keys.length !== value.length) throw Error();
    bytes += 2 + Math.max(0, keys.length - 1);
    for (const [i, key] of keys.entries()) {
      if (bytes > maxBytes) return;
      if (typeof key !== "string" || (array && key !== String(i))) throw Error();
      const property = Object.getOwnPropertyDescriptor(value, key)!;
      if (!property.enumerable || !("value" in property)) throw Error();
      if (!array) bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
      visit(property.value, depth + 1);
    }
  }
  visit(input, 0);
  return bytes;
}

function shape(value: unknown, fields: string[], where: string, report: Report): value is Record<string, unknown> {
  if (!record(value)) { report(where, "INVALID_SHAPE", "请填写完整对象。"); return false; }
  // Never reflect an arbitrary key supplied by a caller into a diagnostic.
  if (Object.keys(value).some(k => !fields.includes(k))) report(where, "UNKNOWN_FIELD", "含不支持的字段，请移除额外内容。");
  for (const key of fields) if (!Object.hasOwn(value, key)) report(where ? where + "." + key : key, "MISSING_FIELD", "缺少必填字段。");
  return true;
}

const privatePart = /^(?:\.git|\.workbuddy|\.codex|\.agents|\.dsh|\.deepseek|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.env|\.mcp|\.config|credentials|secrets)(?:$|[.\-_])/i;
const traversal = /(?:^|[\\/])\.\.(?:$|[\\/])/;
// A stage may create files for a later stage. Verify the existing ancestors
// now, and leave availability of future inputs to execution-time preflight.
function projectPath(root: string, file: string, kind: "file" | "directory" | "argument") {
  try {
    if (!insideDirectory(root, file) || traversal.test(file)) return false;
    const relative = path.relative(root, file);
    if (!relative) return kind !== "file";
    const sensitive = (name: string) => name.split(/[\\/]/).some(p => privatePart.test(p));
    if (sensitive(relative)) return false;
    const actual = resolveWorkspaceRead(root, relative);
    if (sensitive(path.relative(root, actual))) return false;
    const stat = fs.lstatSync(actual, { throwIfNoEntry: false });
    return !stat || (kind !== "directory" && stat.isFile() && stat.nlink === 1) || (kind !== "file" && stat.isDirectory());
  } catch { return false; }
}

function command(root: string, definition: string, field: string, report: Report) {
  const check = parseCommandSpec(definition, { position: field, workspaceRoot: root });
  if (!check.ok) {
    const { code, position } = check.rejection;
    report(code === "COMMAND_SPEC_UNKNOWN_FIELD" ? field : position, code, "请核对五字段命令、参数、目录和输入文件。");
    return;
  }
  const { executable, cwd, inputs, args } = check.spec;
  const invalid = (name: string) => report(field + "." + name, "COMMAND_SPEC_PATH", "检查路径越界、含链接、私有目录或文件类型不符。");
  if (!projectPath(root, cwd, "directory")) { invalid("cwd"); return; }
  if (/^[\\/]{2}/.test(executable) || traversal.test(executable) ||
      (insideDirectory(root, executable) && !projectPath(root, executable, "file"))) invalid("executable");
  const operand = (raw: string, kind: "file" | "argument") => {
    if (traversal.test(raw) || /^[\\/]{2}/.test(raw) || (!path.isAbsolute(raw) && path.win32.isAbsolute(raw))) return false;
    return projectPath(root, path.resolve(cwd, raw.replaceAll("\\", "/")), kind);
  };
  inputs!.forEach((file, i) => { if (!operand(file, "file")) invalid("inputs[" + i + "]"); });
  args.forEach((arg, i) => {
    // Match the structured path arguments recognised by project preflight.
    // Inline scripts, URLs and other opaque arguments are never evaluated.
    const value = arg.replace(/^--?[\w.-]+=/, "");
    const candidate = path.isAbsolute(value) || path.win32.isAbsolute(value) ||
      (!value.startsWith("-") && /^[\p{L}\p{N}_.@ +\-/\\]+$/u.test(value));
    if (traversal.test(value) || /^[A-Za-z]:(?![\\/])/.test(value) || (candidate && !operand(value, "argument")))
      invalid("args[" + i + "]");
  });
}

function terms(root: string, stage: Record<string, unknown>, maxAttempts: number, report: Report) {
  for (const field of ["deliverables", "deliveryConditions"] as const) {
    const list = stage[field];
    if (!Array.isArray(list) || !list.length || list.length > 100) report(field, "INVALID_LIST", "请填写 1 至 100 条内容。");
    else list.forEach((value, i) => {
      if (!isText(value, limits.checkDefinitionCharacters)) report(field + "[" + i + "]", "INVALID_TEXT", "请填写非空内容，每条最多 2000 字。");
    });
  }
  if (!isText(stage.role, limits.titleCharacters)) report("role", "INVALID_ROLE", "请填写阶段角色，最多 120 字。");
  if (!isText(stage.objective, limits.objectiveCharacters)) report("objective", "INVALID_OBJECTIVE", "请填写阶段目标。");
  if (!Number.isSafeInteger(stage.maxAttempts) || (stage.maxAttempts as number) < 1 || (stage.maxAttempts as number) > maxAttempts)
    report("maxAttempts", "ATTEMPT_LIMIT", "轮次须为正整数且不能超过当前策略上限。");
  if (!Array.isArray(stage.requiredChecks) || !stage.requiredChecks.length)
    report("requiredChecks", "CHECKS_REQUIRED", "请至少填写一项必需检查。");

  // Use the same contract rules as task templates. The probe has no execution
  // selection and is discarded, preserving the editor's original array order.
  const probe = validateTaskContract({
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION, taskId: "stage-probe", workspaceId: "stage-probe", model: "stage-probe",
    title: "stage", objective: "stage", timeoutSeconds: stage.timeoutSeconds, maxAttempts: stage.maxAttempts,
    scope: stage.scope, requiredChecks: stage.requiredChecks,
  });
  if (!probe.ok) {
    const { field, code } = probe.rejection;
    const at = code === "unknown_field" ? /^(?:scope|requiredChecks\[\d+\])/.exec(field)?.[0] ?? "" : field;
    const message = field === "timeoutSeconds" ? "超时须为 1 至 86400 的整数秒。"
      : field.startsWith("scope") ? "请填写项目相对文件或以 /** 结尾的目录范围。"
      : field.startsWith("requiredChecks") ? "请核对必需检查的唯一编号、类型和定义，不可预填结论。" : "阶段约定无效。";
    report(at, code === "invalid_scope_path" ? "SCOPE_PATH_INVALID" : code.toUpperCase(), message);
    return;
  }
  const scope = stage.scope as TaskContractScope;
  for (const field of ["allowedChanges", "permittedMetadata"] as const) {
    scope[field] = scope[field].map((entry, i) => {
      const value = entry.trim().replaceAll("\\", "/"), tree = value.endsWith("/**");
      const file = path.join(root, tree ? value.slice(0, -3) : value);
      if (value.length > 500 || !projectPath(root, file, tree ? "directory" : "file"))
        report("scope." + field + "[" + i + "]", "SCOPE_PATH_INVALID", "请核对路径边界、链接、私有目录和文件类型。");
      return value;
    });
  }
  (stage.requiredChecks as TaskContractCheck[]).forEach((check, i) => {
    const field = "requiredChecks[" + i + "]";
    if (!isId(check.id)) report(field + ".id", "INVALID_ID", "请使用有效的检查编号。");
    if (!isText(check.definition, limits.checkDefinitionCharacters)) report(field + ".definition", "INVALID_TEXT", "检查定义含无效字符。");
    else if (check.kind === "command") command(root, check.definition, field + ".definition", report);
  });
}

function dependencies(stage: Record<string, unknown>, ids: Set<string>, report: Report) {
  const links = new Map<string, string>();
  if (!Array.isArray(stage.dependencies)) report("dependencies", "INVALID_LIST", "请使用前置阶段列表。");
  else stage.dependencies.forEach((edge, i) => {
    const field = "dependencies[" + i + "]";
    if (!shape(edge, ["stageId", "requirement"], field, report)) return;
    if (!isId(edge.stageId) || !ids.has(edge.stageId)) report(field + ".stageId", "UNKNOWN_DEPENDENCY", "前置阶段不存在。");
    else if (links.has(edge.stageId)) report(field + ".stageId", "DUPLICATE_DEPENDENCY", "同一前置阶段只能声明一次。");
    else links.set(edge.stageId, field + ".stageId");
    if (!["report", "accepted", "adopted"].includes(edge.requirement as string))
      report(field + ".requirement", "INVALID_REQUIREMENT", "依赖条件须为报告、已验收或已采纳。");
  });
  const seen = new Set<string>();
  if (!Array.isArray(stage.inputRefs)) report("inputRefs", "INPUT_REFS", "请使用输入引用列表。");
  else stage.inputRefs.forEach((id, i) => {
    if (!isId(id) || !links.has(id) || seen.has(id)) report("inputRefs[" + i + "]", "INPUT_REFS", "请引用不重复的前置阶段编号。");
    else seen.add(id);
  });
  if (seen.size !== links.size) report("inputRefs", "INPUT_REFS", "输入引用须覆盖前置阶段。");
  return links;
}

export function validateStagePlan(input: unknown, maxAttempts: number): Result {
  const issues: StageIssue[] = [];
  const report = (stageId: string | null, base: string): Report => (field, code, message) => {
    const where = [base, field].filter(Boolean).join(".") || "plan";
    const safeId = stageId && /^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/i.test(stageId) ? null : stageId;
    if (issues.length < 64 && !issues.some(issue => issue.field === where)) issues.push({ stageId: safeId, field: where, code, message });
  };
  const top = report(null, "");
  let plan: unknown;
  try {
    if (measure(input) > maxBytes) top("", "PLAN_TOO_LARGE", "计划的 UTF-8 编码不能超过 48 KiB。");
    else plan = structuredClone(input);
  } catch { top("", "INVALID_PLAN", "请提供结构完整的 JSON 计划。"); }
  if (issues.length || !shape(plan, ["id", "workspace", "expectedRevision", "title", "objective", "stages"], "", top))
    return { ok: false, issues };
  if (!isId(plan.id)) top("id", "INVALID_ID", "请使用 1 至 64 位有效计划编号。");
  if (!isText(plan.title, limits.titleCharacters)) top("title", "INVALID_TITLE", "请填写标题，最多 120 字。");
  if (!isText(plan.objective, limits.objectiveCharacters)) top("objective", "INVALID_OBJECTIVE", "请填写总目标。");
  if (plan.expectedRevision !== null && (!Number.isSafeInteger(plan.expectedRevision) || (plan.expectedRevision as number) < 1))
    top("expectedRevision", "INVALID_REVISION", "新建时使用 null，修改时填写已有正整数版本号。");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) top("", "ATTEMPT_LIMIT", "无法核实轮次策略。");
  if (!Array.isArray(plan.stages) || plan.stages.length < 1 || plan.stages.length > 32) {
    top("stages", "STAGE_COUNT", "计划须包含 1 至 32 个阶段。");
    return { ok: false, issues };
  }
  const project = resolveDesktopProject(plan.workspace);
  if (!project.ok) {
    top("workspace", project.code, "请重新选择可核验的项目目录。");
    return { ok: false, issues };
  }
  const root = project.identity.realPath, ids = new Set<string>();
  const graph = new Map<string, { links: Map<string, string>; report: Report }>();
  plan.stages.forEach((stage, i) => {
    const id = record(stage) && isId(stage.id) ? stage.id : null;
    const issue = report(id, "stages[" + i + "]");
    if (!id) issue("id", "INVALID_ID", "请使用 1 至 64 位有效阶段编号。");
    else if (ids.has(id)) issue("id", "DUPLICATE_STAGE", "阶段编号重复。");
    else ids.add(id);
  });
  plan.stages.forEach((stage, i) => {
    const id = record(stage) && isId(stage.id) ? stage.id : null;
    const issue = report(id, "stages[" + i + "]");
    if (!shape(stage, ["id", "role", "objective", "dependencies", "inputRefs", "scope", "deliverables",
      "requiredChecks", "deliveryConditions", "timeoutSeconds", "maxAttempts"], "", issue)) return;
    const links = dependencies(stage, ids, issue);
    if (id) graph.set(id, { links, report: issue });
    terms(root, stage, maxAttempts, issue);
  });
  // Report actual cyclic edges rather than blaming stages that only depend on a cycle.
  function reaches(start: string, target: string, seen: Set<string>): boolean {
    if (start === target) return true;
    if (seen.has(start)) return false;
    seen.add(start);
    const node = graph.get(start);
    return !!node && [...node.links.keys()].some(next => reaches(next, target, seen));
  }
  for (const [id, node] of graph) for (const [from, field] of node.links) {
    if (reaches(from, id, new Set())) node.report(field, "DEPENDENCY_CYCLE", "前置阶段形成循环，请调整依赖。");
  }
  if (issues.length) return { ok: false, issues };
  const normalized = { ...plan, workspace: root } as StagePlanInput;
  if (Buffer.byteLength(JSON.stringify(normalized)) > maxBytes) {
    top("", "PLAN_TOO_LARGE", "规范路径后的计划不能超过 48 KiB。");
    return { ok: false, issues };
  }
  return { ok: true, input: normalized, projectId: desktopProjectId(project.identity) };
}
