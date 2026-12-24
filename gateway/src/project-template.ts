/**
 * Versioned project templates.
 *
 * A template is a *preset description*: the objective text a project usually
 * starts from, the scope it usually permits and the checks it usually agrees
 * to. It is deliberately not an agreement, not an authorization and not a
 * task. Instantiating one produces a fresh draft with a fresh identity that
 * still has to pass plan creation, real scope validation and the user's own
 * confirmation.
 *
 * Two invariants are enforced here, not in the page:
 *  - no identity from a template (or from a previous task) is reused, and no
 *    attempt/plan/review/evidence reference can be carried over;
 *  - a template never raises a budget. `maxAttempts` is capped by the caller's
 *    policy and `timeoutSeconds` by the contract limit, and a clamped value is
 *    reported instead of silently applied.
 *
 * Automatic-policy templates (the `policy-suggestion` kind) only record what a
 * future policy engine might propose. Nothing in this line may activate them:
 * instantiation refuses with `policy_activation_unsupported` until line 07
 * supplies the policy engine, and G3 aligns the two lines.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  TASK_CONTRACT_LIMITS,
  TASK_CONTRACT_SCHEMA_VERSION,
  validateTaskContract,
  type NormalizedTaskContract,
  type TaskContractCheck,
  type TaskContractRejection,
  type TaskContractScope,
} from "./task-contract.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

/** Current on-disk/API schema for one template version. */
export const PROJECT_TEMPLATE_SCHEMA = "workbuddy-executor/project-template-2";
/** Earlier prototype schema, still readable so saved presets are not lost. */
export const LEGACY_PROJECT_TEMPLATE_SCHEMA = "workbuddy-executor/project-template-1";
/** Envelope schema of the local template file. */
export const PROJECT_TEMPLATE_FILE_SCHEMA = 1;

export const PROJECT_TEMPLATE_LIMITS = {
  /** Distinct templates kept on disk. */
  templates: 100,
  /** Versions kept per template id. */
  versionsPerTemplate: 20,
  nameCharacters: 120,
  descriptionCharacters: 2000,
  objectiveCharacters: TASK_CONTRACT_LIMITS.objectiveCharacters,
  serializedBytes: 512 * 1024,
} as const;

export type ProjectTemplateKind = "manual" | "policy-suggestion";

/** What a template suggests for a future dispatch. Never applied by itself. */
export interface ProjectTemplateSelectionSuggestion {
  executorId: "workbuddy" | "dsh";
  connectionId: string;
  providerId: string;
  modelId: string;
  reasoningEffort: string | null;
}

/** The saved project preset: objective text, scope and checks. */
export interface ProjectTemplatePreset {
  /** Lexical base for rebasing project paths. Never selects a workspace. */
  workspaceRoot?: string;
  titleTemplate: string;
  objectiveTemplate: string;
  scope: TaskContractScope;
  requiredChecks: TaskContractCheck[];
  timeoutSeconds: number;
  maxAttempts: number;
}

export interface ProjectTemplateMigration {
  from: string;
  notes: string[];
}

export interface ProjectTemplate {
  schemaVersion: typeof PROJECT_TEMPLATE_SCHEMA;
  templateId: string;
  templateVersion: number;
  createdAt: string;
  archivedAt: string | null;
  name: string;
  description: string;
  kind: ProjectTemplateKind;
  project: ProjectTemplatePreset;
  selectionSuggestion: ProjectTemplateSelectionSuggestion | null;
  /** Advice for a policy engine that does not exist in this line yet. */
  policySuggestion: { maxAttempts: number; timeoutSeconds: number; note: string } | null;
  /** Always "unsupported" here: this build cannot activate a policy template. */
  activation: "unsupported";
  migration: ProjectTemplateMigration | null;
}

export interface ProjectTemplateRejection {
  code:
    | "not_an_object"
    | "unknown_field"
    | "unsupported_schema_version"
    | "invalid_type"
    | "invalid_length"
    | "invalid_value"
    | "too_many_items"
    | "duplicate_check_id"
    | "invalid_scope_path"
    | "check_conclusion_not_allowed"
    | "too_large"
    | "unknown_enum"
    | "policy_activation_unsupported"
    | "template_not_found"
    | "template_store_unavailable"
    | "template_store_changed"
    | "template_store_busy"
    | "template_archived";
  field: string;
  message: string;
  allowed?: readonly string[];
}

export type TemplateValidation =
  | { ok: true; template: ProjectTemplate }
  | { ok: false; rejection: ProjectTemplateRejection };

const TEMPLATE_FIELDS = new Set([
  "schemaVersion",
  "templateId",
  "templateVersion",
  "createdAt",
  "archivedAt",
  "name",
  "description",
  "kind",
  "project",
  "selectionSuggestion",
  "policySuggestion",
  "activation",
  "migration",
]);
const PRESET_FIELDS = new Set(["workspaceRoot", "titleTemplate", "objectiveTemplate", "scope", "requiredChecks", "timeoutSeconds", "maxAttempts"]);
const SELECTION_FIELDS = new Set(["executorId", "connectionId", "providerId", "modelId", "reasoningEffort"]);
const POLICY_FIELDS = new Set(["maxAttempts", "timeoutSeconds", "note"]);

const KINDS: readonly ProjectTemplateKind[] = ["manual", "policy-suggestion"];
const EXECUTORS = ["workbuddy", "dsh"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownField(value: Record<string, unknown>, allowed: Set<string>, field: string): ProjectTemplateRejection | null {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return reject("unknown_field", field ? `${field}.${key}` : key, `Unknown field "${key}" is not part of a template.`);
  }
  return null;
}

function reject(code: ProjectTemplateRejection["code"], field: string, message: string, allowed?: readonly string[]): ProjectTemplateRejection {
  return allowed ? { code, field, message, allowed } : { code, field, message };
}

function text(value: unknown, field: string, max: number, options: { allowEmpty?: boolean } = {}): { value: string } | { rejection: ProjectTemplateRejection } {
  if (typeof value !== "string") return { rejection: reject("invalid_type", field, `${field} must be a string.`) };
  const trimmed = value.trim();
  if (!options.allowEmpty && !trimmed.length) return { rejection: reject("invalid_value", field, `${field} must not be empty.`) };
  if (value.length > max) return { rejection: reject("invalid_length", field, `${field} must be at most ${max} characters.`) };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return { rejection: reject("invalid_value", field, `${field} must not contain control characters.`) };
  return { value: options.allowEmpty ? value : trimmed };
}

function integer(value: unknown, field: string, min: number, max: number): { value: number } | { rejection: ProjectTemplateRejection } {
  if (typeof value !== "number" || !Number.isInteger(value)) return { rejection: reject("invalid_type", field, `${field} must be an integer.`) };
  if (value < min || value > max) return { rejection: reject("invalid_value", field, `${field} must be between ${min} and ${max}.`) };
  return { value };
}

/** Stable JSON with sorted keys, so a version hash does not depend on key order. */
export function canonicalTemplateJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (isObject(input)) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) out[key] = walk(input[key]);
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

/** Digest of one template version's content, excluding its own hash. */
export function templateContentHash(template: ProjectTemplate): string {
  const { migration: _migration, ...rest } = template;
  return createHash("sha256").update(canonicalTemplateJson(rest), "utf8").digest("hex");
}

/**
 * Reuse the real contract validator for the parts a template shares with a
 * contract (scope paths, check ids, check kinds, forbidden conclusion fields,
 * size limits). A synthetic probe keeps this honest if either side changes.
 */
function validatePresetShape(preset: Record<string, unknown>): { ok: true; scope: TaskContractScope; checks: TaskContractCheck[]; timeoutSeconds: number; maxAttempts: number } | { ok: false; rejection: ProjectTemplateRejection } {
  const unknown = unknownField(preset, PRESET_FIELDS, "project");
  if (unknown) return { ok: false, rejection: unknown };
  const probe = validateTaskContract({
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    taskId: "template-probe",
    workspaceId: "template-probe",
    title: "template probe",
    objective: "template probe",
    model: "template-probe",
    timeoutSeconds: preset.timeoutSeconds,
    maxAttempts: preset.maxAttempts,
    scope: preset.scope,
    requiredChecks: preset.requiredChecks,
  });
  if (!probe.ok) return { ok: false, rejection: mapContractRejection(probe.rejection) };
  // A command check must already be a CommandSpec: a template must never become a
  // way to smuggle free text into a check that will one day be executed.
  for (const [index, check] of probe.contract.requiredChecks.entries()) {
    if (check.kind !== "command") continue;
    const admitted = parseCommandSpec(check.definition, { position: `project.requiredChecks[${index}]` });
    if (!admitted.ok) {
      return {
        ok: false,
        rejection: reject("invalid_value", admitted.rejection.position, `${admitted.rejection.reason} (${admitted.rejection.code})`),
      };
    }
  }
  return { ok: true, scope: probe.contract.scope, checks: probe.contract.requiredChecks, timeoutSeconds: probe.contract.timeoutSeconds, maxAttempts: probe.contract.maxAttempts };
}

function mapContractRejection(rejection: TaskContractRejection): ProjectTemplateRejection {
  const field = rejection.field.startsWith("project.") ? rejection.field : `project.${rejection.field}`;
  // The template probe supplies its own task identity, so the two contract-level
  // mismatch codes cannot be produced here; if that ever changes they surface as
  // a template value error rather than silently widening the rejection union.
  const code = rejection.code === "task_mismatch" || rejection.code === "objective_mismatch" ? "invalid_value" : rejection.code;
  return { code, field, message: rejection.message };
}

/**
 * Validate one template record. `expectedVersion` is supplied by the store when
 * writing a new version of an existing template; a client cannot choose it.
 */
export function validateProjectTemplate(input: unknown, options: { now?: Date; templateId?: string; templateVersion?: number; createdAt?: string; archivedAt?: string | null } = {}): TemplateValidation {
  if (!isObject(input)) return { ok: false, rejection: reject("not_an_object", "template", "A template must be an object.") };
  if (input.schemaVersion !== undefined && input.schemaVersion !== PROJECT_TEMPLATE_SCHEMA) {
    return { ok: false, rejection: reject("unsupported_schema_version", "schemaVersion", `schemaVersion must be ${PROJECT_TEMPLATE_SCHEMA}.`) };
  }
  const unknown = unknownField(input, TEMPLATE_FIELDS, "template");
  if (unknown) return { ok: false, rejection: unknown };
  // `activation` exists so a stored template can state, truthfully, that it is
  // not an active policy. A client cannot set it to anything but that.
  if (input.activation !== undefined && input.activation !== "unsupported") {
    return { ok: false, rejection: reject("invalid_value", "activation", "activation is fixed to \"unsupported\": this build has no policy engine to activate a template.") };
  }

  const name = text(input.name, "name", PROJECT_TEMPLATE_LIMITS.nameCharacters);
  if ("rejection" in name) return { ok: false, rejection: name.rejection };
  const description = text(input.description ?? "", "description", PROJECT_TEMPLATE_LIMITS.descriptionCharacters, { allowEmpty: true });
  if ("rejection" in description) return { ok: false, rejection: description.rejection };

  const kindValue = input.kind ?? "manual";
  if (typeof kindValue !== "string" || !KINDS.includes(kindValue as ProjectTemplateKind)) {
    return { ok: false, rejection: reject("unknown_enum", "kind", "Unknown template kind.", KINDS) };
  }
  const kind = kindValue as ProjectTemplateKind;

  if (!isObject(input.project)) return { ok: false, rejection: reject("not_an_object", "project", "project must be an object.") };
  const preset = input.project;
  let workspaceRoot: string | undefined;
  if (preset.workspaceRoot !== undefined) {
    const root = text(preset.workspaceRoot, "project.workspaceRoot", 4096);
    if ("rejection" in root) return { ok: false, rejection: root.rejection };
    const lexical = root.value.replaceAll("\\", "/");
    if (!path.isAbsolute(root.value) || /[\x00-\x1f]/.test(lexical) || /^\/\/[?.]\//.test(lexical) ||
        lexical.split("/").some(part => part === "." || part === ".." || /^wb-tree-[a-f0-9-]{36}$/i.test(part))) {
      return { ok: false, rejection: reject("invalid_value", "project.workspaceRoot", "请使用原项目的绝对路径保存模板，不能使用临时隔离目录。") };
    }
    workspaceRoot = root.value;
  }
  const title = text(preset.titleTemplate, "project.titleTemplate", TASK_CONTRACT_LIMITS.titleCharacters);
  if ("rejection" in title) return { ok: false, rejection: title.rejection };
  const objective = text(preset.objectiveTemplate, "project.objectiveTemplate", PROJECT_TEMPLATE_LIMITS.objectiveCharacters);
  if ("rejection" in objective) return { ok: false, rejection: objective.rejection };
  const shape = validatePresetShape(preset);
  if (!shape.ok) return { ok: false, rejection: shape.rejection };

  let selectionSuggestion: ProjectTemplateSelectionSuggestion | null = null;
  if (input.selectionSuggestion !== undefined && input.selectionSuggestion !== null) {
    if (!isObject(input.selectionSuggestion)) return { ok: false, rejection: reject("not_an_object", "selectionSuggestion", "selectionSuggestion must be an object or null.") };
    const selectionUnknown = unknownField(input.selectionSuggestion, SELECTION_FIELDS, "selectionSuggestion");
    if (selectionUnknown) return { ok: false, rejection: selectionUnknown };
    const rawExecutor = input.selectionSuggestion.executorId;
    if (typeof rawExecutor !== "string" || !(EXECUTORS as readonly string[]).includes(rawExecutor)) {
      return { ok: false, rejection: reject("unknown_enum", "selectionSuggestion.executorId", "Unknown executor.", EXECUTORS) };
    }
    const parts: Record<"connectionId" | "providerId" | "modelId", string> = { connectionId: "", providerId: "", modelId: "" };
    for (const key of ["connectionId", "providerId", "modelId"] as const) {
      const parsed = text(input.selectionSuggestion[key] ?? "", `selectionSuggestion.${key}`, TASK_CONTRACT_LIMITS.identifierCharacters, { allowEmpty: true });
      if ("rejection" in parsed) return { ok: false, rejection: parsed.rejection };
      parts[key] = parsed.value;
    }
    const effortRaw = input.selectionSuggestion.reasoningEffort ?? null;
    if (effortRaw !== null && typeof effortRaw !== "string") return { ok: false, rejection: reject("invalid_type", "selectionSuggestion.reasoningEffort", "reasoningEffort must be a string or null.") };
    const effort = effortRaw === null ? null : text(effortRaw, "selectionSuggestion.reasoningEffort", 100, { allowEmpty: true });
    if (effort && "rejection" in effort) return { ok: false, rejection: effort.rejection };
    if (parts.modelId.length === 0) return { ok: false, rejection: reject("invalid_value", "selectionSuggestion.modelId", "A saved selection suggestion needs a model id; it is only a suggestion and is never applied automatically.") };
    selectionSuggestion = { executorId: rawExecutor as "workbuddy" | "dsh", ...parts, reasoningEffort: effort === null ? null : effort.value };
  }

  let policySuggestion: ProjectTemplate["policySuggestion"] = null;
  if (input.policySuggestion !== undefined && input.policySuggestion !== null) {
    if (!isObject(input.policySuggestion)) return { ok: false, rejection: reject("not_an_object", "policySuggestion", "policySuggestion must be an object or null.") };
    const policyUnknown = unknownField(input.policySuggestion, POLICY_FIELDS, "policySuggestion");
    if (policyUnknown) return { ok: false, rejection: policyUnknown };
    const attempts = integer(input.policySuggestion.maxAttempts, "policySuggestion.maxAttempts", 1, 100);
    if ("rejection" in attempts) return { ok: false, rejection: attempts.rejection };
    const timeout = integer(input.policySuggestion.timeoutSeconds, "policySuggestion.timeoutSeconds", 1, TASK_CONTRACT_LIMITS.timeoutSeconds);
    if ("rejection" in timeout) return { ok: false, rejection: timeout.rejection };
    const note = text(input.policySuggestion.note ?? "", "policySuggestion.note", 500, { allowEmpty: true });
    if ("rejection" in note) return { ok: false, rejection: note.rejection };
    policySuggestion = { maxAttempts: attempts.value, timeoutSeconds: timeout.value, note: note.value };
  }
  if (kind === "policy-suggestion" && policySuggestion === null) {
    return { ok: false, rejection: reject("invalid_value", "policySuggestion", "A policy-suggestion template must record the values it suggests.") };
  }

  const templateId = options.templateId ?? (input.templateId === undefined ? `tmpl-${randomUUID()}` : undefined);
  if (input.templateId !== undefined || options.templateId !== undefined) {
    const parsedId = text(options.templateId ?? input.templateId, "templateId", TASK_CONTRACT_LIMITS.identifierCharacters);
    if ("rejection" in parsedId) return { ok: false, rejection: parsedId.rejection };
    if (!/^tmpl-[A-Za-z0-9-]{8,64}$/.test(parsedId.value)) return { ok: false, rejection: reject("invalid_value", "templateId", "templateId must look like tmpl-<identifier>.") };
  }
  const now = options.now ?? new Date();
  const template: ProjectTemplate = {
    schemaVersion: PROJECT_TEMPLATE_SCHEMA,
    templateId: options.templateId ?? (typeof input.templateId === "string" ? input.templateId : templateId!),
    templateVersion: options.templateVersion ?? 1,
    createdAt: options.createdAt ?? now.toISOString(),
    archivedAt: options.archivedAt ?? null,
    name: name.value,
    description: description.value,
    kind,
    project: { ...(workspaceRoot ? { workspaceRoot } : {}), titleTemplate: title.value, objectiveTemplate: objective.value, scope: shape.scope, requiredChecks: shape.checks, timeoutSeconds: shape.timeoutSeconds, maxAttempts: shape.maxAttempts },
    selectionSuggestion,
    policySuggestion,
    activation: "unsupported",
    migration: null,
  };
  if (Buffer.byteLength(canonicalTemplateJson(template), "utf8") > PROJECT_TEMPLATE_LIMITS.serializedBytes) {
    return { ok: false, rejection: reject("too_large", "template", "The template exceeds its serialized size limit.") };
  }
  return { ok: true, template };
}

/**
 * Upgrade the prototype schema (`project-template-1`) to the current one.
 * Fields this build cannot honour are dropped with an explicit note instead of
 * being guessed at: a stored machine path is never resurrected, and a bare
 * model name is not invented into a full execution selection.
 */
export function upgradeLegacyTemplate(input: unknown, options: { now?: Date } = {}): TemplateValidation {
  if (!isObject(input)) return { ok: false, rejection: reject("not_an_object", "template", "A legacy template must be an object.") };
  if (input.schemaVersion !== LEGACY_PROJECT_TEMPLATE_SCHEMA) {
    return { ok: false, rejection: reject("unsupported_schema_version", "schemaVersion", `Legacy upgrade expects ${LEGACY_PROJECT_TEMPLATE_SCHEMA}.`) };
  }
  const notes: string[] = [];
  const nameParsed = text(input.name, "name", PROJECT_TEMPLATE_LIMITS.nameCharacters);
  if ("rejection" in nameParsed) return { ok: false, rejection: nameParsed.rejection };
  const scopePaths = input.scopePaths;
  if (!Array.isArray(scopePaths)) return { ok: false, rejection: reject("invalid_type", "scopePaths", "scopePaths must be an array.") };
  notes.push("旧版 scopePaths 已转换为约定修改范围；机器路径不会从旧模板恢复，实例化时必须重新选择工作区。");
  if (Array.isArray(input.checks)) {
    for (const check of input.checks) {
      if (isObject(check) && typeof check.kind === "string" && !["command", "semantic"].includes(check.kind)) {
        return { ok: false, rejection: reject("unknown_enum", "checks.kind", `Unknown check kind "${check.kind}".`, ["command", "semantic"]) };
      }
    }
  }
  /*
   * Old records stored a shell line in a `command` check. Such a check can never be executed, so it
   * is dropped during the upgrade with a named loss instead of being carried forward as a check that
   * only looks verifiable. A `semantic` check keeps its text: a person still reads it.
   */
  const upgradedChecks = Array.isArray(input.checks) ? input.checks.filter(check => {
    if (!isObject(check) || check.kind !== "command") return true;
    const admitted = parseCommandSpec(check.definition, { position: "checks" });
    if (admitted.ok) return true;
    notes.push(`旧版命令检查「${typeof check.id === "string" ? check.id : "check"}」不是可执行的 CommandSpec（${admitted.rejection.code}），升级时已丢弃；需要真实执行请重新写成五字段 JSON。`);
    return false;
  }) : [];
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : null;
  if (model) notes.push("旧版只保存了模型名，缺少执行器/连接/提供方，升级后不生成执行选择建议，请重新选择。");
  if (typeof input.workspacePath === "string" && input.workspacePath) notes.push("旧版工作区路径已丢弃：工作区必须在派工时由用户重新选定。");
  const candidate = {
    schemaVersion: PROJECT_TEMPLATE_SCHEMA,
    templateId: typeof input.id === "string" && /^tmpl-[A-Za-z0-9-]{8,64}$/.test(input.id) ? input.id : `tmpl-${randomUUID()}`,
    name: nameParsed.value,
    description: typeof input.description === "string" ? input.description : "",
    kind: "manual",
    project: {
      titleTemplate: typeof input.title === "string" && input.title.trim() ? input.title : nameParsed.value,
      objectiveTemplate: typeof input.objective === "string" && input.objective.trim() ? input.objective : `按模板「${nameParsed.value}」推进项目。`,
      scope: { allowedChanges: scopePaths, permittedMetadata: [] },
      requiredChecks: upgradedChecks,
      timeoutSeconds: typeof input.timeoutSeconds === "number" ? input.timeoutSeconds : 3600,
      maxAttempts: typeof input.maxAttempts === "number" ? input.maxAttempts : 3,
    },
    selectionSuggestion: null,
    policySuggestion: null,
  };
  const validated = validateProjectTemplate(candidate, options);
  if (!validated.ok) return validated;
  return { ok: true, template: { ...validated.template, migration: { from: LEGACY_PROJECT_TEMPLATE_SCHEMA, notes } } };
}

export interface TemplateSummary {
  templateId: string;
  templateVersion: number;
  name: string;
  kind: ProjectTemplateKind;
  activation: "unsupported";
  archivedAt: string | null;
  createdAt: string;
  scopeItems: number;
  checks: number;
  contentHash: string;
  migrationNotes: string[];
}

export function summarizeTemplate(template: ProjectTemplate): TemplateSummary {
  return {
    templateId: template.templateId,
    templateVersion: template.templateVersion,
    name: template.name,
    kind: template.kind,
    activation: template.activation,
    archivedAt: template.archivedAt,
    createdAt: template.createdAt,
    scopeItems: template.project.scope.allowedChanges.length,
    checks: template.project.requiredChecks.length,
    contentHash: templateContentHash(template),
    migrationNotes: template.migration?.notes ?? [],
  };
}

export interface TemplateInstantiationOptions {
  workspaceId: string;
  taskId?: string;
  title?: string;
  objective?: string;
  /** Server policy, never a client field. */
  policyMaxAttempts?: number;
  /** Server policy ceiling for the run deadline, never a client field. */
  policyMaxTimeoutSeconds?: number;
  now?: Date;
}

export interface TemplateDraft {
  kind: "template-draft";
  draftId: string;
  template: { templateId: string; templateVersion: number; contentHash: string; kind: ProjectTemplateKind };
  contract: NormalizedTaskContract;
  selectionSuggestion: ProjectTemplateSelectionSuggestion | null;
  /** Null by construction: a template carries no authorization. */
  authorization: null;
  requires: readonly ["plan_create", "user_confirmation"];
  budget: { requested: number; policy: number; applied: number; clamped: boolean; timeout: { requested: number; policy: number; applied: number; clamped: boolean } };
  notes: string[];
}

export type TemplateInstantiation =
  | { ok: true; draft: TemplateDraft }
  | { ok: false; rejection: ProjectTemplateRejection };

/**
 * Turn a saved template into a fresh draft. Every identity in the draft is new;
 * no attempt, plan, review, evidence or authorization reference exists in the
 * output at all (the shape has no field for them), and the probe below proves
 * it after serialization.
 */
export function instantiateTemplate(template: ProjectTemplate, options: TemplateInstantiationOptions): TemplateInstantiation {
  if (template.archivedAt) return { ok: false, rejection: reject("template_archived", "templateId", "This template version was archived; save a new version before using it.") };
  if (template.kind === "policy-suggestion") {
    return { ok: false, rejection: reject("policy_activation_unsupported", "kind", "Automatic-policy templates are saved as suggestions only. The policy engine is not delivered in this line, so no rule can be activated or applied.", ["manual"]) };
  }
  const workspace = text(options.workspaceId, "workspaceId", TASK_CONTRACT_LIMITS.identifierCharacters);
  if ("rejection" in workspace) return { ok: false, rejection: workspace.rejection };
  const title = text(options.title ?? template.project.titleTemplate, "title", TASK_CONTRACT_LIMITS.titleCharacters);
  if ("rejection" in title) return { ok: false, rejection: title.rejection };
  const objective = text(options.objective ?? template.project.objectiveTemplate, "objective", PROJECT_TEMPLATE_LIMITS.objectiveCharacters);
  if ("rejection" in objective) return { ok: false, rejection: objective.rejection };
  const policyMaxAttempts = Math.max(1, Math.min(options.policyMaxAttempts ?? 3, 100));
  const applied = Math.max(1, Math.min(template.project.maxAttempts, policyMaxAttempts));
  // The deadline is a budget too: a template may ask for longer than the
  // server policy allows, and the draft must not carry a larger one.
  const policyTimeout = Math.max(1, Math.min(options.policyMaxTimeoutSeconds ?? TASK_CONTRACT_LIMITS.timeoutSeconds, TASK_CONTRACT_LIMITS.timeoutSeconds));
  const timeoutSeconds = Math.max(1, Math.min(template.project.timeoutSeconds, policyTimeout));

  const raw = {
    schemaVersion: TASK_CONTRACT_SCHEMA_VERSION,
    taskId: options.taskId ?? randomUUID(),
    workspaceId: workspace.value,
    title: title.value,
    objective: objective.value,
    model: template.selectionSuggestion?.modelId ?? "template-unselected",
    timeoutSeconds,
    maxAttempts: applied,
    scope: template.project.scope,
    requiredChecks: template.project.requiredChecks,
  };
  const validated = validateTaskContract(raw);
  if (!validated.ok) return { ok: false, rejection: mapContractRejection(validated.rejection) };

  const notes: string[] = ["模板只提供预设；派工仍需创建方案并由用户确认。"];
  if (applied !== template.project.maxAttempts) notes.push(`模板建议 ${template.project.maxAttempts} 次尝试，当前策略上限 ${policyMaxAttempts} 次，已按策略取 ${applied} 次。`);
  if (timeoutSeconds !== template.project.timeoutSeconds) notes.push(`模板预设 ${template.project.timeoutSeconds} 秒时限，当前策略上限 ${policyTimeout} 秒，已按策略取 ${timeoutSeconds} 秒。`);
  if (template.selectionSuggestion) notes.push("执行器/模型建议仅供参考，未写入授权；实际选择仍需用户在派工面板确认。");
  if (template.policySuggestion) notes.push("模板保存了政策建议，但本线不具备政策引擎，建议未生效。");

  const draft: TemplateDraft = {
    kind: "template-draft",
    draftId: randomUUID(),
    template: { templateId: template.templateId, templateVersion: template.templateVersion, contentHash: templateContentHash(template), kind: template.kind },
    contract: validated.contract,
    selectionSuggestion: template.selectionSuggestion,
    authorization: null,
    requires: ["plan_create", "user_confirmation"],
    budget: { requested: template.project.maxAttempts, policy: policyMaxAttempts, applied, clamped: applied !== template.project.maxAttempts, timeout: { requested: template.project.timeoutSeconds, policy: policyTimeout, applied: timeoutSeconds, clamped: timeoutSeconds !== template.project.timeoutSeconds } },
    notes,
  };
  const leak = findCarriedIdentity(draft);
  if (leak) throw new Error(`template instantiation produced a carried identity field: ${leak}`);
  return { ok: true, draft };
}

const FORBIDDEN_DRAFT_KEYS = new Set(["attemptId", "operationId", "planId", "reviewId", "reviewedAt", "authorizedAt", "authorizationSource", "evidenceRefs", "inputHashes", "agreementVersion", "contractHash", "consumedBy"]);

/** Returns the first forbidden key found in a draft, or null. Test seam. */
export function findCarriedIdentity(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) { const found = findCarriedIdentity(item); if (found) return found; }
    return null;
  }
  if (!isObject(value)) return null;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_DRAFT_KEYS.has(key)) return key;
    const found = findCarriedIdentity(item);
    if (found) return found;
  }
  return null;
}

export type FeedbackDecision = {
  id: string;
  evidenceDigest: string;
  evidence: string[];
  action: "ignore" | "defer" | "adopt" | "rollback";
  templateId: string;
  sourceVersion: number;
  sourceDigest: string;
  projectId: string;
  checkId: string;
  from: string;
  to: string;
  resultVersion: number | null;
  resultDigest: string | null;
};

type FeedbackResult = { ok: true; record: FeedbackDecision } | { ok: false; rejection: ProjectTemplateRejection };
interface TemplateFile { schemaVersion: 1; templates: unknown[]; feedback?: FeedbackDecision[] }
const feedbackFields = [
  "id", "evidenceDigest", "evidence", "action", "templateId", "sourceVersion", "sourceDigest",
  "projectId", "checkId", "from", "to", "resultVersion", "resultDigest",
] as const;
const hash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const privatePath = /^(?:\.git|\.workbuddy|\.codex|\.agents|\.dsh|\.deepseek|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.npmrc|\.netrc|\.env|\.mcp|\.config|credentials|secrets|node_modules)(?:$|[.\-_])/i;
function feedbackPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 500 || value.normalize("NFKC") !== value) return false;
  if (value === ".") return true;
  return value.split("/").every(part => /^[\p{L}\p{N}_.-][\p{L}\p{N}_. -]*$/u.test(part) &&
    !/[. ]$/.test(part) && !privatePath.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
}

// Refuse both client-supplied result fields and non-data properties which a
// JSON round trip could drop or evaluate during the final write.
function feedbackShape(item: unknown, stored: boolean): ProjectTemplateRejection | null {
  const invalid = (field: string) => reject("invalid_value", field, "请重新核对建议编号、模板版本、检查项和目录。");
  if (!isObject(item) || ![Object.prototype, null].includes(Object.getPrototypeOf(item))) return invalid("feedback");
  for (const key of Reflect.ownKeys(item)) {
    if (!feedbackFields.some(name => name === key)) return reject("unknown_field", "feedback", "建议不能添加其他字段。");
  }
  for (const field of feedbackFields) {
    const descriptor = Object.getOwnPropertyDescriptor(item, field);
    if (!descriptor?.enumerable || !("value" in descriptor)) return invalid(field);
  }
  for (const key of ["id", "sourceDigest", "evidenceDigest"]) if (!hash(item[key])) return invalid(key);
  const refs = item.evidence;
  if (!Array.isArray(refs) || Object.getPrototypeOf(refs) !== Array.prototype || refs.length < 3 || refs.length > 10 ||
      Reflect.ownKeys(refs).length !== refs.length + 1) return invalid("evidence");
  const seen = new Set<string>();
  for (let i = 0; i < refs.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(refs, i);
    if (!entry?.enumerable || typeof entry.value !== "string" || !/^[0-9a-f]{24}$/.test(entry.value) ||
        seen.has(entry.value)) return invalid("evidence");
    seen.add(entry.value);
  }
  if (typeof item.templateId !== "string" || !/^tmpl-[A-Za-z0-9-]{8,64}$/.test(item.templateId)) return invalid("templateId");
  if (typeof item.projectId !== "string" || !/^project-[0-9a-f]{32}$/.test(item.projectId)) return invalid("projectId");
  if (typeof item.checkId !== "string" || !item.checkId || item.checkId.trim() !== item.checkId ||
      item.checkId.length > TASK_CONTRACT_LIMITS.checkIdCharacters || /[\p{Cc}\p{Cf}]/u.test(item.checkId)) return invalid("checkId");
  const version = item.sourceVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 || version > Number.MAX_SAFE_INTEGER - 3)
    return invalid("sourceVersion");
  if (!feedbackPath(item.from)) return invalid("from");
  if (!feedbackPath(item.to) || item.to === "." || (item.from !== "." && !item.to.startsWith(item.from + "/"))) return invalid("to");
  if (typeof item.action !== "string" || !["defer", "ignore", "adopt", "rollback"].includes(item.action)) return invalid("action");
  const added = stored && (item.action === "adopt" || item.action === "rollback");
  const resultVersion = added ? version + (item.action === "adopt" ? 1 : 2) : null;
  if (item.resultVersion !== resultVersion) return invalid("resultVersion");
  if (added ? !hash(item.resultDigest) : item.resultDigest !== null) return invalid("resultDigest");
  return null;
}

function follows(prior: FeedbackDecision | undefined, input: FeedbackDecision) {
  if (!prior) return input.action !== "rollback";
  if (!feedbackFields.every(k => k === "action" || k === "resultVersion" || k === "resultDigest" || k === "evidence" ||
      prior[k] === input[k]) || canonicalTemplateJson(prior.evidence) !== canonicalTemplateJson(input.evidence)) return false;
  return prior.action === "defer" ? input.action === "adopt" || input.action === "ignore"
    : prior.action === "adopt" && input.action === "rollback";
}

function readDecisions(value: unknown): FeedbackDecision[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error();
  const latest = new Map<string, FeedbackDecision>();
  for (const item of value) {
    if (feedbackShape(item, true) || !follows(latest.get(item.id), item)) throw Error();
    latest.set(item.id, item);
  }
  return value;
}

function safeFeedbackStore(file: string | null | undefined, root: string) {
  if (!file) return true;
  const absolute = path.resolve(file);
  if (insideDirectory(root, absolute)) return false;
  // A directory link or short-name alias must not put the lock, backup or
  // temporary file inside the selected project.
  for (let dir = path.dirname(absolute); ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || insideDirectory(root, fs.realpathSync.native(dir)))) return false;
    if (dir === path.dirname(dir)) return true;
  }
}

function feedbackCommand(source: ProjectTemplate, input: FeedbackDecision, file?: string | null): string | null {
  const root = source.project.workspaceRoot;
  if (!root || /^[\\/]{2}/.test(root)) return null;
  const current = resolveDesktopProject(root);
  if (!current.ok || current.linked || desktopProjectId(current.identity) !== input.projectId ||
      path.relative(current.identity.realPath, root) || !safeFeedbackStore(file, root)) return null;
  const check = source.project.requiredChecks.find(row => row.id === input.checkId);
  if (!check || check.kind !== "command") return null;
  // Reject repeated JSON keys. parseCommandSpec also rejects any extra key.
  if (check.definition.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length !== 6) return null;
  const parsed = parseCommandSpec(check.definition, { workspaceRoot: root });
  if (!parsed.ok) return null;
  const { cwd, inputs, args, executable } = parsed.spec;
  const expected = input.from === "." ? path.resolve(root) : resolveWorkspaceRead(root, input.from);
  const target = resolveWorkspaceRead(root, input.to);
  const exact = (a: string, b: string) => a.split(path.sep).join("/") === b.split(path.sep).join("/");
  if (!exact(cwd, expected) || !fs.lstatSync(expected).isDirectory() || !fs.lstatSync(target).isDirectory() ||
      !insideDirectory(expected, target) || !path.relative(expected, target) || !exact(target, path.join(root, input.to))) return null;
  const regular = (name: string) => {
    if (!path.isAbsolute(name) || !insideDirectory(target, name)) return false;
    const relative = path.relative(root, name).split(path.sep).join("/");
    if (!feedbackPath(relative) || !exact(name, path.resolve(root, relative))) return false;
    const actual = resolveWorkspaceRead(root, relative);
    const entry = fs.lstatSync(actual);
    return exact(name, actual) && entry.isFile() && entry.nlink === 1;
  };
  if (!regular(path.join(target, "package.json")) || executable !== process.execPath ||
      args.length !== 3 || args[0] !== "--test" || args[1] !== "--test-reporter=tap" ||
      !/\.(?:js|mjs|cjs)$/i.test(args[2]!) || !inputs?.includes(args[2]!) || !inputs.every(regular)) return null;
  const result = JSON.stringify({ ...parsed.spec, cwd: target });
  return parseCommandSpec(result, { workspaceRoot: root }).ok ? result : null;
}

function templateBytes(file: string): Buffer | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Template store must be a regular, private file.");
  // If the file disappears after lstat, the read failed. Do not mistake this
  // race (or any other I/O error) for a confirmed empty store.
  return fs.readFileSync(file);
}

function fileDigest(bytes: Buffer | null): string | null {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

function changedStore() {
  return reject("template_store_changed", "template", "模板文件已被其他窗口修改或此前未能读取。请重新打开工作台，核对最新版本后再保存。");
}

// Only the local store can restore version metadata. New client submissions
// still receive their version and timestamps from save() and archive().
function readTemplateVersion(entry: unknown, now: Date): TemplateValidation {
  if (!isObject(entry)) return validateProjectTemplate(entry);
  if (entry.schemaVersion === LEGACY_PROJECT_TEMPLATE_SCHEMA) return upgradeLegacyTemplate(entry, { now });
  const version = integer(entry.templateVersion ?? 1, "templateVersion", 1, Number.MAX_SAFE_INTEGER - 1);
  if ("rejection" in version) return { ok: false, rejection: version.rejection };
  const createdAt = entry.createdAt ?? now.toISOString(), archivedAt = entry.archivedAt ?? null;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)))
    return { ok: false, rejection: reject("invalid_value", "createdAt", "Invalid template creation date.") };
  if (archivedAt !== null && (typeof archivedAt !== "string" || !Number.isFinite(Date.parse(archivedAt))))
    return { ok: false, rejection: reject("invalid_value", "archivedAt", "Invalid template archive date.") };
  return validateProjectTemplate(entry, { templateVersion: version.value, createdAt, archivedAt, now });
}

export type TemplateSaveResult =
  | { ok: true; template: ProjectTemplate; created: boolean }
  | { ok: false; rejection: ProjectTemplateRejection };

/**
 * Bounded local template store. A missing or corrupt file is reported through
 * `issues()` and treated as empty; a corrupt record never blocks saving a new
 * template and never invents a preset. Writes are atomic (tmp + rename, 0600).
 */
export class ProjectTemplateStore {
  private cache: ProjectTemplate[] = [];
  private decisions: FeedbackDecision[] = [];
  private invalidFeedback = false;
  // undefined means no successful read, null means a verified absent file.
  private observed: string | null | undefined;
  private stale = false;
  private readFailed = false;
  private needsBackup = false;
  private readonly problems: string[] = [];
  private readonly limit: number;
  private readonly now: () => Date;
  constructor(private readonly options: { file?: string | null; now?: () => Date; limit?: number } = {}) {
    this.limit = Math.max(1, Math.min(options.limit ?? PROJECT_TEMPLATE_LIMITS.templates, PROJECT_TEMPLATE_LIMITS.templates));
    this.now = options.now ?? (() => new Date());
  }

  issues(): string[] {
    const issues = [...this.problems];
    if (this.readFailed) issues.push("无法读取模板文件，已暂停保存。请检查权限和文件占用情况后重新打开工作台。");
    else if (this.stale) issues.push(changedStore().message);
    return issues;
  }

  /** Latest version of every template, newest first. */
  list(options: { includeArchived?: boolean } = {}): ProjectTemplate[] {
    const all = this.load();
    const latest = new Map<string, ProjectTemplate>();
    for (const template of all) {
      const current = latest.get(template.templateId);
      if (!current || current.templateVersion < template.templateVersion) latest.set(template.templateId, template);
    }
    return [...latest.values()]
      .filter(template => options.includeArchived === true || template.archivedAt === null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(item => structuredClone(item));
  }

  versions(templateId: string): ProjectTemplate[] {
    return structuredClone(this.load().filter(template => template.templateId === templateId).sort((a, b) => b.templateVersion - a.templateVersion));
  }

  get(templateId: string, version?: number): ProjectTemplate | null {
    this.load();
    return structuredClone(this.fromCache(templateId, version));
  }

  /** Decisions live alongside versions, never inside the reusable preset. */
  feedback(templateId: string): FeedbackDecision[] {
    this.load();
    return structuredClone(this.decisions.filter(d => d.templateId === templateId));
  }

  decideFeedback(input: FeedbackDecision): FeedbackResult {
    const fail = (rejection: ProjectTemplateRejection): FeedbackResult => ({ ok: false, rejection });
    const shape = feedbackShape(input, false);
    if (shape) return fail(shape);
    const record = structuredClone(input);
    const problem = this.writeProblem();
    if (problem) return fail(problem);
    const { templateId, sourceVersion, sourceDigest, action } = record;
    const changed = () => fail(reject("template_store_changed", "sourceVersion", "建议或模板版本已变化，请重新核对。"));
    const source = this.fromCache(templateId, sourceVersion), latest = this.fromCache(templateId);
    if (!source || !latest || this.needsBackup || templateContentHash(source) !== sourceDigest) return changed();
    if (latest.archivedAt || source.archivedAt) return fail(reject("template_archived", "templateId", "已归档的模板不能采纳建议。"));
    if (source.kind !== "manual") return fail(reject("policy_activation_unsupported", "kind", "建议只适用于手动模板。"));
    const previous = this.decisions.filter(item => item.id === record.id).at(-1);
    if (!follows(previous, record)) return changed();
    if (action === "rollback") {
      if (previous?.resultVersion !== latest.templateVersion || previous.resultDigest !== templateContentHash(latest)) return changed();
    } else if (latest !== source) return changed();

    const command = () => {
      try { return feedbackCommand(source, record, this.options.file); }
      catch { return null; }
    };
    const updated = command();
    if (!updated) return fail(reject("invalid_value", "checkId", "请核对项目身份、模板保存位置、模块目录和 Node 测试输入。"));
    const guard = () => command() === updated;
    const history = [...this.decisions, record];
    if (action === "ignore" || action === "defer") {
      const error = this.publish(this.cache, history, guard);
      return error ? fail(error) : { ok: true, record: structuredClone(record) };
    }

    // Reconstruct the only legal edit from the original. On rollback even a
    // valid but unrelated newer template must never be overwritten.
    const adopted = structuredClone(source);
    adopted.templateVersion++;
    adopted.project.requiredChecks.find(check => check.id === record.checkId)!.definition = updated;
    if (action === "rollback" && templateContentHash(adopted) !== previous!.resultDigest) return changed();
    const target = action === "rollback" ? source : adopted;
    const next = validateProjectTemplate(target, { templateId, templateVersion: latest.templateVersion + 1, createdAt: source.createdAt });
    if (!next.ok) return fail(next.rejection);
    record.resultVersion = next.template.templateVersion;
    record.resultDigest = templateContentHash(next.template);
    const saved = this.appendVersion(next.template, history, guard);
    return saved.ok ? { ok: true, record: structuredClone(record) } : fail(saved.rejection);
  }

  private fromCache(templateId: string, version?: number): ProjectTemplate | null {
    const matches = this.cache.filter(template => template.templateId === templateId);
    if (!matches.length) return null;
    if (version !== undefined) return matches.find(template => template.templateVersion === version) ?? null;
    return matches.reduce((best, item) => (item.templateVersion > best.templateVersion ? item : best));
  }

  private prepare(input: unknown): TemplateValidation {
    const problem = this.writeProblem();
    if (problem) return { ok: false, rejection: problem };
    const parsedId = isObject(input) && typeof input.templateId === "string" ? input.templateId : null;
    const previous = parsedId ? this.fromCache(parsedId) : null;
    if (parsedId && previous === null) return { ok: false, rejection: reject("template_not_found", "templateId", "No template with that identity exists; omit templateId to create one.") };
    return validateProjectTemplate(input, {
      now: this.now(),
      templateId: previous?.templateId,
      templateVersion: previous ? previous.templateVersion + 1 : 1,
      createdAt: previous?.createdAt,
      archivedAt: null,
    });
  }

  save(input: unknown): TemplateSaveResult {
    const validated = this.prepare(input);
    if (!validated.ok) return { ok: false, rejection: validated.rejection };
    return this.appendVersion(validated.template);
  }

  private appendVersion(template: ProjectTemplate, decisions = this.decisions, guard?: () => boolean): TemplateSaveResult {
    const all = this.cache;
    const sameId = all.filter(item => item.templateId === template.templateId);
    const kept = sameId.length >= PROJECT_TEMPLATE_LIMITS.versionsPerTemplate
      ? sameId.sort((a, b) => a.templateVersion - b.templateVersion).slice(sameId.length - PROJECT_TEMPLATE_LIMITS.versionsPerTemplate + 1)
      : sameId;
    const others = all.filter(item => item.templateId !== template.templateId);
    let next = [...others, ...kept, template];
    if (!sameId.length && new Set(others.map(item => item.templateId)).size >= this.limit) {
      const oldest = this.list({ includeArchived: true }).at(-1);
      if (oldest) next = next.filter(item => item.templateId !== oldest.templateId);
    }
    const retained = new Set(next.map(t => t.templateId + "@" + t.templateVersion));
    const history = decisions.filter(d => retained.has(d.templateId + "@" + d.sourceVersion));
    const problem = this.publish(next, history, guard);
    if (problem) return { ok: false, rejection: problem };
    return { ok: true, template: structuredClone(template), created: sameId.length === 0 };
  }

  private publish(templates: ProjectTemplate[], decisions: FeedbackDecision[], guard?: () => boolean) {
    try {
      const problem = this.persist(templates, decisions, guard);
      if (problem) return problem;
    } catch {
      return reject("template_store_unavailable", "template", "模板未保存。请检查配置目录的写入权限、可用空间和文件占用情况后重试。");
    }
    this.cache = templates;
    this.decisions = decisions;
    return null;
  }

  /**
   * Validate a template without minting an identity or writing anything.
   *
   * The window calls this before it asks a person to confirm a save: a template
   * the gateway would reject should never reach the dialog, because the tick
   * records that someone approved something that then fails.
   */
  check(input: unknown): { ok: true } | { ok: false; rejection: ProjectTemplateRejection } {
    const validated = this.prepare(input);
    return validated.ok ? { ok: true } : { ok: false, rejection: validated.rejection };
  }

  /**
   * Read-only twin of archive(): says whether the archive would be refused,
   * without bumping the version or writing the file. Archiving an already
   * archived template is a no-op that succeeds, so it passes here too.
   */
  checkArchive(templateId: string): { ok: true; template: ProjectTemplate } | { ok: false; rejection: ProjectTemplateRejection } {
    const problem = this.writeProblem();
    if (problem) return { ok: false, rejection: problem };
    const previous = this.fromCache(templateId);
    if (!previous) return { ok: false, rejection: reject("template_not_found", "templateId", "No template with that identity exists.") };
    return { ok: true, template: structuredClone(previous) };
  }

  archive(templateId: string, now: Date = this.now()): TemplateSaveResult {
    const checked = this.checkArchive(templateId);
    if (!checked.ok) return checked;
    const previous = checked.template;
    if (previous.archivedAt) return { ok: true, template: previous, created: false };
    const archived: ProjectTemplate = { ...previous, templateVersion: previous.templateVersion + 1, archivedAt: now.toISOString(), createdAt: previous.createdAt };
    return this.appendVersion(archived);
  }

  private writeProblem(): ProjectTemplateRejection | null {
    this.load();
    if (this.invalidFeedback) return reject("template_store_unavailable", "feedback", "无法核对建议记录，已暂停写入模板文件。");
    if (this.readFailed) return reject("template_store_unavailable", "template", "无法核对模板文件。请检查读取权限和文件占用情况后重新打开工作台。");
    return this.stale ? changedStore() : null;
  }

  private load(): ProjectTemplate[] {
    const file = this.options.file;
    if (!file) return this.cache;
    let raw: Buffer | null;
    try { raw = templateBytes(file); }
    catch {
      this.readFailed = true;
      if (this.observed === undefined) this.stale = true;
      return this.cache;
    }
    this.readFailed = false;
    const digest = fileDigest(raw);
    if (this.observed === digest) return this.cache;
    // Reads follow external updates. A window which showed an earlier version
    // cannot silently approve an edit or archive of the replacement.
    if (this.observed !== undefined) this.stale = true;
    this.observed = digest;
    this.cache = [];
    this.decisions = [];
    this.invalidFeedback = false;
    this.problems.length = 0;
    this.needsBackup = false;
    if (!raw) return this.cache;
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Partial<TemplateFile>;
      if (!parsed || parsed.schemaVersion !== PROJECT_TEMPLATE_FILE_SCHEMA || !Array.isArray(parsed.templates)) throw Error("shape");
      try { this.decisions = readDecisions(parsed.feedback); }
      catch {
        this.invalidFeedback = true;
        this.problems.push("模板建议记录无法核对，已保留原文件并暂停写入。");
      }
      for (const entry of parsed.templates) {
        const validated = readTemplateVersion(entry, this.now());
        if (!validated.ok) {
          this.needsBackup = true;
          this.problems.push(`已跳过一条无法解释的模板记录：${validated.rejection.field} ${validated.rejection.code}。原始文件未被改写。`);
          continue;
        }
        this.cache.push(validated.template);
      }
      this.cache.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    catch {
      this.needsBackup = true;
      this.problems.push("模板文件格式无效，已按空目录继续；损坏文件保持原样以便人工检查。");
      this.cache = [];
    }
    return this.cache;
  }

  private persist(templates: ProjectTemplate[], feedback: FeedbackDecision[], guard?: () => boolean): ProjectTemplateRejection | null {
    const file = this.options.file;
    if (guard && !guard()) return changedStore();
    if (!file) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lock = file + ".lock", temporary = `${file}.tmp-${randomUUID()}`;
    let fd: number;
    try { fd = fs.openSync(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return reject("template_store_busy", "template", "另一窗口正在保存模板，请稍后重试。如持续占用，请检查模板目录中的 .lock 文件。");
      throw error;
    }
    let ownsTemporary = false;
    try {
      const raw = templateBytes(file);
      if (this.stale || this.readFailed || this.observed !== fileDigest(raw)) return changedStore();
      const body: TemplateFile = { schemaVersion: PROJECT_TEMPLATE_FILE_SCHEMA, templates, ...(feedback.length ? { feedback } : {}) };
      const next = Buffer.from(`${JSON.stringify(body, null, 2)}\n`);
      const temp = fs.openSync(temporary, "wx", 0o600);
      ownsTemporary = true;
      try { fs.writeFileSync(temp, next); fs.fsyncSync(temp); } finally { fs.closeSync(temp); }
      if (this.needsBackup && raw) {
        // Preserve the exact bytes, even malformed UTF-8 or partially valid
        // records. Never replace a previous recovery copy.
        const backup = `${file}.bak-${randomUUID()}`;
        fs.writeFileSync(backup, raw, { mode: 0o600, flag: "wx", flush: true });
        if (!fs.readFileSync(backup).equals(raw)) throw Error("Template backup verification failed.");
      }
      if ((guard && !guard()) || this.observed !== fileDigest(templateBytes(file))) return changedStore();
      if (raw === null) fs.linkSync(temporary, file); // exclusive first publication
      else { fs.renameSync(temporary, file); ownsTemporary = false; }
      this.observed = fileDigest(next);
      if (this.needsBackup) {
        this.needsBackup = false;
        this.problems.splice(0, this.problems.length, "原模板文件包含损坏记录，完整备份已保存在同目录，文件名含 .bak-。");
      }
      return null;
    } finally {
      if (ownsTemporary) try { fs.unlinkSync(temporary); } catch { /* never remove the published file */ }
      try { fs.closeSync(fd); fs.unlinkSync(lock); }
      catch { this.problems.push("模板写入锁未能释放，请检查配置目录中的 .lock 文件。"); }
    }
  }
}
