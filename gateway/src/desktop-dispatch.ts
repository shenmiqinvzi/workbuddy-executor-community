import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError, enforceModelPolicy, type ModelPolicy } from "./collaboration.js";
import { validateSupportedTaskContract, type ExecutionSelection, type NormalizedTaskContractV2 } from "./task-contract.js";
import { panelChecks } from "./command-spec.js";
export { panelChecks } from "./command-spec.js";
import { ensureReady, observeDispatch, observeDraft, problem, verifyDraftObservation } from "./dispatch-preflight.js";
import type { DispatchPreflight, PreflightCheck } from "./dispatch-preflight-types.js";
import { admitContractCommandChecks, commandSpecAdmissionMessage } from "./command-spec.js";
import { ConfirmationLedger, type DesktopConfirmation } from "./desktop-confirmation.js";
import { contextualObjective, type DesktopMemory, type MemoryContext } from "./desktop-memory.js";
import type { DesktopStagePlans } from "./desktop-stage-plans.js";
import { checkDesktopDraft, checkDesktopTarget, checkTemplateScope, mapIsolatedChecks, mapTemplateChecks, type DesktopIsolation } from "./desktop-isolation-checks.js";
import {
  DesktopProjectStore, desktopProjectId, matchDesktopProject, resolveDesktopProject, verifyDesktopProject,
  type DesktopProject, type DesktopProjectCandidate, type DesktopProjectIdentity, type DesktopProjectMatch,
} from "./desktop-projects.js";

export interface DesktopModel {
  key: string;
  execution: ExecutionSelection;
  credits: string | null;
  pricingVerified: boolean;
  blockedReason: string | null;
}
export interface DesktopSession { hostId: string; sessionId: string; workspace: string; attached: boolean; busy: boolean; availability?: "idle" | "busy" | "disconnected" | "unknown" }
export interface DesktopCatalogDiagnostic { source: "workbuddy" | "dsh"; code: string; message: string }
export interface DesktopCatalogSource {
  models: Omit<DesktopModel, "key" | "blockedReason">[];
  sessions: DesktopSession[];
  policy: ModelPolicy;
  requiredFreeModel: string | null;
  /** Absent means "the pin carries the legacy free-only rule" (requireZeroRate = !!requiredFreeModel). */
  requireZeroRate?: boolean;
  dispatchEnabled: boolean;
  errors: string[];
  diagnostics?: DesktopCatalogDiagnostic[];
}
/**
 * Catalog state is deliberately split. A source can be listed (online) while
 * this installation may not dispatch to it, and no catalog read can prove a
 * source is stoppable. Those three answers are never collapsed into one
 * "available" flag.
 */
export type DesktopSourceState = "online" | "disabled" | "unverified" | "unavailable" | "unknown";
export interface DesktopSourceView {
  sourceId: string;
  executorId: string;
  connectionId: string;
  providerId: string;
  label: string;
  state: DesktopSourceState;
  stateReason: string | null;
  dispatchable: boolean;
  stoppable: "unknown";
  models: DesktopModel[];
}
export interface DesktopCatalog extends DesktopCatalogSource {
  catalogId: string;
  supportsPreflight?: boolean;
  capabilityId?: string;
  observedAt: string;
  expiresAt: string;
  models: DesktopModel[];
  sources: DesktopSourceView[];
  /** Remembered identities; still "unverified" until the selection re-reads them. */
  projects: DesktopProjectCandidate[];
  projectIssues: string[];
}
export interface DesktopProjectSelection { workspace?: string; projectId?: string }
export interface DesktopDraft {
  memory?: MemoryContext;
  originalObjective?: string;
  preflight?: DispatchPreflight;
  draftId: string; digest: string; revision: number; taskId: string; operationId: string; expiresAt: string;
  projectId: string;
  workspace: { realPath: string; device: string; inode: string };
  isolation?: Pick<DesktopIsolation, "source" | "base">;
  /** Enables repeated path checks only. A template never grants dispatch authority. */
  templateId?: string;
  contract: NormalizedTaskContractV2;
  sessionId: string | null;
  quote: { credits: string | null; pricingVerified: boolean; observedAt: string };
  policyVersion: string;
  /** Places where the objective and the declared scope disagree. They are
   * shown for the user to fix; they never widen the scope themselves. */
  warnings: DesktopDraftWarning[];
}
export interface DesktopDraftWarning { code: string; message: string }
export interface DesktopReceipt {
  requestId: string; taskId: string; operationId: string;
  state: "launch_requested" | "dispatching" | "submitted" | "failed" | "outcome_unknown";
  code?: string; message?: string;
  /** True only when nothing reached an executor and the same plan may be
   * corrected and checked again under the same task and operation identity. */
  retryable?: boolean;
}
export interface DesktopProjectRegistry {
  candidates(): DesktopProjectCandidate[];
  find(projectId: string): DesktopProject | null;
  remember(identity: DesktopProjectIdentity, hint?: string | null): DesktopProject;
  issues?(): string[];
}
export interface DesktopDispatchDependencies {
  memory?: DesktopMemory;
  stagePlans?: DesktopStagePlans;
  catalog(preferredSessionIds?: readonly string[], mode?: "read" | "refresh"): Promise<DesktopCatalogSource>;
  isolationDatabase?: string;
  enqueue(draft: DesktopDraft): Promise<DesktopReceipt>;
  receipt(requestId: string): DesktopReceipt | null;
  latest?(): DesktopReceipt | null;
  observe?(requestId: string): Promise<{taskId: string; observedAt: string}>;
  /** Unset means the composer runs without a remembered project list. */
  projects?: DesktopProjectRegistry;
  /** Production sessions set this: a commit without a native confirmation is refused. */
  requireConfirmation?: boolean;
  now?: () => number;
}
export function normalizedDesktopCatalog(source: DesktopCatalogSource): DesktopCatalogSource {
  return { ...source, models: source.models.map(model => {
    const verified = model.pricingVerified && typeof model.credits === "string" && /^x\d+(?:\.\d+)?(?: credits)?$/i.test(model.credits.trim());
    return { ...model, credits: verified ? model.credits!.trim() : null, pricingVerified: verified };
  }) };
}
const hash = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function fail(code: string, message: string): never { throw new AdmissionError(code, message); }
const zero = (rate: string | null) => rate !== null && /^x0(?:\.0+)?(?: credits)?$/i.test(rate.trim());
export function desktopExact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(value, key))) fail("INVALID_REQUEST", "请求字段不完整或包含未支持的操作。");
}
/** Revision patches may omit terms, but never invent new fields. */
function desktopKnown(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail("INVALID_REQUEST", "请求字段不完整或包含未支持的操作。");
}
/** Same shape as `desktopExact`, except that a listed-but-optional field may be
 * omitted by callers written before the field existed. */
function desktopFields(value: unknown, allowed: string[], required: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) fail("INVALID_REQUEST", "请求字段不完整或包含未支持的操作。");
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) fail("INVALID_REQUEST", "请填写有效的任务内容。");
  return value.trim();
}
function lines(value: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(value) || value.length > max) fail("INVALID_REQUEST", "任务条目超过允许数量。");
  return value.map(item => text(item, itemMax));
}
/** The verbs that usually mean "this task will change files". Matching one does
 * not authorize anything: it only tells the user their scope looks empty. */
const WRITE_INTENT = /(修改|新建|创建|新增|添加|删除|重命名|移动|重构|写入|改写|生成|实现|修复|更新|替换)/;
const PATH_TOKEN = /[A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-/]*\.[A-Za-z0-9]{1,8}/g;
/** True when a path mentioned in the prose is inside the declared scope. */
function coveredByScope(target: string, allowed: string[]): boolean {
  const path = target.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  return allowed.some(item => {
    const rule = item.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
    if (!rule) return false;
    if (rule.endsWith("/**")) return path === rule.slice(0, -3) || path.startsWith(rule.slice(0, -2));
    return path === rule;
  });
}
/**
 * Points where the objective and the structured scope disagree. The prose is
 * never read as authorization (F-CONTRACT-1): these warnings ask the user to
 * fix the scope, and the dispatch stays exactly as narrow as it was declared.
 */
function scopeWarnings(objective: string, allowed: string[]): DesktopDraftWarning[] {
  const warnings: DesktopDraftWarning[] = [];
  if (!allowed.length && WRITE_INTENT.test(objective)) {
    warnings.push({ code: "scope_not_declared", message: "目标看起来要改动文件，但允许修改范围为空：派工后按只读执行，越界改动会被拒绝。如果确实要改文件，请在下方的范围里显式填写精确路径或 目录/**。" });
  }
  const seen = new Set<string>();
  for (const raw of objective.match(PATH_TOKEN) ?? []) {
    if (warnings.length >= 6) break;
    if (seen.has(raw)) continue;
    seen.add(raw);
    if (coveredByScope(raw, allowed)) continue;
    warnings.push({ code: "scope_path_not_covered", message: `目标提到 ${raw}，但它不在允许修改范围里；正文提到路径不会获得写权限。需要改动时请把该路径加入范围。` });
  }
  return warnings;
}
export function desktopWorkspace(directory: string) {
  if (!path.isAbsolute(directory)) fail("WORKSPACE_CONFLICT", "请选择已有项目的绝对路径。");
  const realPath = fs.realpathSync.native(directory), stat = fs.statSync(realPath, { bigint: true });
  if (!stat.isDirectory()) fail("WORKSPACE_CONFLICT", "项目路径必须是目录。");
  return { realPath, device: String(stat.dev), inode: String(stat.ino) };
}
function blocked(model: Omit<DesktopModel, "key" | "blockedReason">, source: DesktopCatalogSource): string | null {
  try { enforceModelPolicy(source.policy, model.execution); }
  catch { return "当前部署的模型政策不允许此选择"; }
  const requireZeroRate = source.requireZeroRate ?? !!source.requiredFreeModel;
  if (model.execution.executorId === "workbuddy" && source.requiredFreeModel && model.execution.modelId !== source.requiredFreeModel) return "当前 WorkBuddy 部署限定了其他精确模型";
  if ((source.policy.requireFree || model.execution.executorId === "workbuddy" && requireZeroRate) && (!model.pricingVerified || !zero(model.credits))) return "当前部署要求已核实的零费率，此模型费用尚未满足要求";
  return null;
}
function catalogTerms(source: DesktopCatalogSource) {
  return {
    models: source.models.map(({ execution, credits, pricingVerified }) => ({
      execution, credits, pricingVerified, blockedReason: blocked({ execution, credits, pricingVerified }, source),
    })),
    policy: source.policy, requiredFreeModel: source.requiredFreeModel ?? null,
    requireZeroRate: source.requireZeroRate ?? null, dispatchEnabled: source.dispatchEnabled,
  };
}
export const desktopCapabilityId = (source: DesktopCatalogSource) => `cat-${hash(catalogTerms(source)).slice(0, 40)}`;
const sourceOf = (execution: ExecutionSelection) => JSON.stringify([execution.executorId, execution.connectionId, execution.providerId]);
const sourceLabel = (execution: Pick<ExecutionSelection, "executorId" | "connectionId" | "providerId">) => execution.executorId === "workbuddy" ? "WorkBuddy · 本机原生来源" : `DSH · ${execution.providerId} · ${execution.connectionId}`;
const diagnosticState = (code: string): DesktopSourceState =>
  code === "source_disabled" ? "disabled"
    : ["host_ambiguous", "host_missing", "registry_unverified", "source_unverified"].includes(code) ? "unverified"
      : ["source_unavailable", "catalog_unavailable", "sessions_unavailable", "catalog_too_large"].includes(code) ? "unavailable"
        : "unknown";
/** Group the flattened catalog into per-source rows, keeping failure reasons per source. */
function sourceViews(source: DesktopCatalogSource, models: DesktopModel[]): DesktopSourceView[] {
  const groups = new Map<string, DesktopModel[]>();
  for (const model of models) { const key = sourceOf(model.execution); groups.set(key, [...(groups.get(key) ?? []), model]); }
  const views: DesktopSourceView[] = [...groups].map(([sourceId, list]) => {
    const execution = list[0]!.execution;
    return { sourceId, executorId: execution.executorId, connectionId: execution.connectionId, providerId: execution.providerId, label: sourceLabel(execution),
      state: "online" as DesktopSourceState, stateReason: null, dispatchable: source.dispatchEnabled && list.some(model => !model.blockedReason), stoppable: "unknown" as const, models: list };
  });
  for (const diagnostic of source.diagnostics ?? []) {
    const covered = views.some(view => view.executorId === diagnostic.source);
    const state = diagnosticState(diagnostic.code);
    if (covered) {
      for (const view of views.filter(item => item.executorId === diagnostic.source)) {
        view.state = state === "online" ? "unknown" : state;
        view.stateReason = diagnostic.message;
        view.dispatchable = false;
      }
      continue;
    }
    views.push({ sourceId: "diagnostic-" + diagnostic.source, executorId: diagnostic.source, connectionId: "", providerId: "", label: diagnostic.source === "workbuddy" ? "WorkBuddy · 本机原生来源" : "DSH · 未核验来源",
      state, stateReason: diagnostic.message, dispatchable: false, stoppable: "unknown", models: [] });
  }
  return views;
}

/** Drafts are memory-only. Reading choices or reviewing a proposal never opens
 * a writing executor store, prepares a model, registers a project or dispatches. */
export class DesktopDispatchSession {
  private readonly isolations = new Map<string, DesktopIsolation>();
  private readonly catalogs = new Map<string, DesktopCatalog>();
  private readonly drafts = new Map<string, DesktopDraft>();
  private readonly superseded = new Map<string, Set<string>>();
  private readonly commits = new Map<string, Promise<DesktopReceipt>>();
  private readonly inFlight = new Set<string>();
  /** One dispatch per agreed plan: a second task with the same terms is refused. */
  private readonly consumedPlans = new Map<string, { draftId: string; taskId: string }>();
  /**
   * Preparation failures that never reached an executor. They are definite, so
   * the plan claim is released and the same task identity can be corrected and
   * checked again; an uncertain outcome is never recorded here.
   */
  private readonly failures = new Map<string, { taskId: string; operationId: string; code: string; message: string; at: number }>();
  private readonly now: () => number;
  /** Every identity a confirmation window displayed, and whether it was spent. */
  private readonly confirmations: ConfirmationLedger;
  constructor(private readonly dependencies: DesktopDispatchDependencies) { this.now = dependencies.now ?? Date.now; this.confirmations = new ConfirmationLedger(this.now); }
  get memory() { return this.dependencies.memory; }
  get stagePlans() { return this.dependencies.stagePlans; }
  private get requireConfirmation(): boolean { return this.dependencies.requireConfirmation === true; }
  /** Called by the private host after an explicitly confirmed creation. No
   * web request can introduce its own task id, target path or DSH session. */
  bindIsolation(value: DesktopIsolation): void {
    desktopExact(value, ["taskId", "source", "workspace", "base", "sessionId", "modelKey"]);
    const taskId = text(value.taskId, 200);
    if (taskId !== value.taskId || this.isolations.has(taskId) || !/^[a-f0-9]{64}$/.test(value.modelKey) ||
        (value.sessionId !== null && text(value.sessionId, 512) !== value.sessionId))
      fail("WORKTREE_BINDING", "隔离任务身份已使用或无效，请核对原任务。");
    checkDesktopTarget(this.dependencies.isolationDatabase, value.workspace, value);
    this.isolations.set(taskId, structuredClone(value));
  }
  async catalog(mode: "read" | "refresh" = "read"): Promise<DesktopCatalog> {
    const preferred = [...this.isolations.values()].reverse().flatMap(item => item.sessionId ? [item.sessionId] : []);
    const source = normalizedDesktopCatalog(await this.dependencies.catalog(preferred, mode));
    if (source.models.length > 1000 || source.sessions.length > 200) fail("CATALOG_TOO_LARGE", "模型或会话目录过大，请检查来源配置。");
    const observedAt = new Date(this.now()).toISOString();
    const models: DesktopModel[] = source.models.map(model => ({ ...structuredClone(model), credits: model.pricingVerified ? model.credits : null, key: hash(model.execution), blockedReason: blocked(model, source) }));
    const projects = this.dependencies.projects?.candidates() ?? [];
    const projectIssues = this.dependencies.projects?.issues?.() ?? [];
    // The identity follows the content, not the read: a random id per read made the
    // confirmation report `catalog_changed` every single time, so a reviewed
    // agreement could never be confirmed. It covers the terms a person agrees to —
    // which models may be used, at which observed rate, under which policy, for which
    // projects. Session availability, source diagnostics and error prose move on their
    // own and are re-checked by preview/commit, so they stay out of the identity;
    // when they were included, a busy DSH session voided an agreement just read.
    const capabilities = catalogTerms(source);
    // Preview updates the recent-project list. That list belongs to the full
    // catalog, but does not change the model choices used by a recommendation.
    const capabilityId = `cat-${hash(capabilities).slice(0, 40)}`;
    const catalogId = `cat-${hash({ ...capabilities, projects: projects.map(({ projectId, realPath }) => ({ projectId, realPath })), projectIssues }).slice(0, 40)}`;
    const catalog: DesktopCatalog = { ...structuredClone(source), catalogId, capabilityId, observedAt, supportsPreflight: true, expiresAt: new Date(this.now() + 300_000).toISOString(), models,
      sources: sourceViews(source, models),
      projects,
      projectIssues };
    if (!this.catalogs.has(catalogId) && this.catalogs.size >= 4) this.catalogs.delete(this.catalogs.keys().next().value!);
    this.catalogs.set(catalogId, catalog);
    return structuredClone(catalog);
  }
  /** A form can be incomplete or pre-checkout. Read fresh facts without
   * extending the original catalog expiry or remembering the selected project. */
  async inspect(input: unknown): Promise<DispatchPreflight> {
    const fields = ["catalogId", "modelKey", "sessionId", "checks", "allowedChanges", "permittedMetadata", "predictIsolation"];
    desktopFields(input, [...fields, "workspace", "projectId", "isolationId", "templateId"], fields);
    if (typeof input.predictIsolation !== "boolean" || (input.predictIsolation && input.isolationId !== undefined))
      fail("INVALID_REQUEST", "请选择创建前预测或实际目录检查。");
    const prediction = input.predictIsolation;
    const checks: PreflightCheck[] = [];
    const rawChecks = lines(input.checks, 20, 2000);
    const allowedChanges = lines(input.allowedChanges, 100, 500);
    const permittedMetadata = lines(input.permittedMetadata, 100, 500);
    if (!prediction && !rawChecks.length) checks.push({ code: "CHECKS_REQUIRED", required: true, status: "blocked",
      source: "验收要求", message: "尚未填写验收要求。", next: "至少添加一项命令检查或人工核对。" });
    const catalog = this.catalogs.get(text(input.catalogId, 100));
    const sessionId = this.sessionId(input);
    const modelKey = text(input.modelKey, 128);
    const model = catalog?.models.find(m => m.key === modelKey);
    const tree = input.isolationId === undefined ? undefined : this.isolations.get(text(input.isolationId, 200));
    let project: DesktopProjectIdentity | undefined;
    let workspace: string | undefined;
    try {
      project = this.selectProject(input);
      if (input.isolationId !== undefined && (!tree || tree.source !== project.realPath || tree.modelKey !== modelKey || tree.sessionId !== sessionId))
        fail("WORKTREE_BINDING", "隔离目录与原项目、所选模型或会话不匹配。");
      workspace = tree?.workspace ?? project.realPath;
      checkDesktopTarget(this.dependencies.isolationDatabase, workspace, tree);
    } catch (error) { checks.push(problem("项目身份", error, "重新选择项目或核对原隔离目录。")); }

    let current: DesktopCatalogSource | undefined;
    try {
      current = normalizedDesktopCatalog(await this.dependencies.catalog(sessionId ? [sessionId] : [], "read"));
      if (!catalog || Date.parse(catalog.expiresAt) <= this.now()) fail("CATALOG_EXPIRED", "模型目录已过期。");
      if (!model) fail("MODEL_SELECTION_REQUIRED", "原目录中没有所选的来源、模型和推理档位。");
      checks.push(...inspectExecution(current, model.execution, workspace, sessionId, prediction));
      if (desktopCapabilityId(current) !== catalog.capabilityId) fail("CATALOG_CHANGED", "模型目录、费率或政策已发生变化。");
    } catch (error) { checks.push(problem("模型目录", error, "刷新来源与费率，重新核对选择。")); }
    return observeDispatch({
      database: this.dependencies.isolationDatabase, checks, prediction, observedAt: new Date(this.now()).toISOString(),
      projectId: project ? desktopProjectId(project) : null, capabilityId: current ? desktopCapabilityId(current) : null,
      project: workspace ? { workspace, checks: rawChecks, allowedChanges, permittedMetadata,
        isolation: tree, predictIsolation: prediction } : undefined,
      terms: input,
    });
  }
  /**
   * `preview` prepares one agreement. Passing `draftId` + `digest` revises that
   * agreement instead of creating a second one: the task identity is kept, the
   * revision advances, the old digest stops reviewing and the deadline is not
   * extended. Switching model or source is not a revision — it needs a fresh
   * preview so the new quote is read and confirmed again.
   */
  preview(input: unknown): DesktopDraft {
    const required = ["catalogId", "modelKey", "workspace", "title", "objective", "allowedChanges", "permittedMetadata", "checks", "maxAttempts", "timeoutSeconds", "sessionId"];
    const allowed = [...required, "projectId", "isolationId", "templateId"];
    if (input && typeof input === "object" && ("draftId" in input || "digest" in input)) {
      desktopFields(input, [...allowed, "draftId", "digest"], [...required, "draftId", "digest"]);
      const record = input as Record<string, unknown>, patch: Record<string, unknown> = {};
      for (const key of allowed) if (Object.hasOwn(record, key)) patch[key] = record[key];
      return this.revise(record.draftId, record.digest, patch);
    }
    desktopFields(input, allowed, required);
    return this.create(input);
  }
  revise(draftId: unknown, digest: unknown, patch: unknown): DesktopDraft {
    const identity = { draftId: text(draftId, 100), digest: text(digest, 128) };
    desktopKnown(patch, ["catalogId", "modelKey", "workspace", "projectId", "isolationId", "templateId", "title", "objective", "allowedChanges", "permittedMetadata", "checks", "maxAttempts", "timeoutSeconds", "sessionId"]);
    const original = this.drafts.get(identity.draftId);
    if (!original) fail("DRAFT_CHANGED", "任务约定已失效，请重新核对。");
    if (this.superseded.get(identity.draftId)?.has(identity.digest) || original.digest !== identity.digest) fail("DRAFT_CHANGED", "该版本的任务约定已被新版本取代，请核对当前版本。");
    // The expiry is part of the message: "expired" alone leaves the operator
    // guessing whether the draft is still alive, and the panel has to explain
    // why the next preview becomes a new task identity.
    if (Date.parse(original.expiresAt) <= this.now()) fail("DRAFT_EXPIRED", `确认时间已过（有效至 ${new Date(original.expiresAt).toISOString()}），请重新生成任务约定。`);
    if (this.inFlight.has(identity.draftId) || this.commits.has(identity.draftId)) fail("DRAFT_CONSUMED", "该任务约定已提交派工，不能再修改。");
    if (patch.modelKey !== undefined && patch.modelKey !== hash(original.contract.execution)) fail("MODEL_SWITCH_REQUIRES_PREVIEW", "更换模型或档位需要重新读取目录并重新核对费用，不能在原方案上直接替换。");
    // A project is selected exactly one way: the remembered identity wins over
    // the remembered path whenever both are offered.
    const projectId = typeof patch.projectId === "string" ? patch.projectId : null;
    const workspace = projectId ? null : typeof patch.workspace === "string" ? patch.workspace : original.isolation?.source ?? original.workspace.realPath;
    const isolationId = original.isolation ? original.taskId : undefined;
    if (Object.hasOwn(patch, "isolationId") && patch.isolationId !== isolationId)
      fail("WORKTREE_BINDING", "不能替换此草稿的隔离目录或改为直接派工。请新建草稿。");
    if (Object.hasOwn(patch, "templateId") && patch.templateId !== original.templateId)
      fail("DRAFT_CHANGED", "载入模板需要新建草稿，请重新核对任务。");
    const merged: Record<string, unknown> = {
      catalogId: patch.catalogId ?? this.catalogFor(original.contract.execution, original.policyVersion)?.catalogId,
      modelKey: hash(original.contract.execution),
      workspace, projectId, isolationId, templateId: original.templateId,
      title: patch.title ?? original.contract.title,
      objective: original.originalObjective && patch.objective === original.contract.objective
        ? original.originalObjective : patch.objective ?? original.originalObjective ?? original.contract.objective,
      allowedChanges: patch.allowedChanges ?? [...original.contract.scope.allowedChanges],
      permittedMetadata: patch.permittedMetadata ?? [...original.contract.scope.permittedMetadata],
      checks: patch.checks ?? original.contract.requiredChecks.map(check => check.definition),
      maxAttempts: patch.maxAttempts ?? original.contract.maxAttempts, timeoutSeconds: patch.timeoutSeconds ?? original.contract.timeoutSeconds,
      sessionId: Object.hasOwn(patch, "sessionId") ? patch.sessionId : original.sessionId,
    };
    if (merged.catalogId === undefined) fail("CATALOG_EXPIRED", "原模型目录已过期，请刷新后重新核对。");
    const value = this.build(merged, { taskId: original.taskId, operationId: original.operationId, revision: original.revision + 1, expiresAt: original.expiresAt });
    this.supersede(identity.draftId, identity.digest);
    this.drafts.set(value.draftId, value);
    // A corrected revision replaces the earlier preparation failure: the user
    // is looking at terms that were never handed to an executor.
    this.failures.delete(identity.draftId);
    return structuredClone(value);
  }
  private create(input: Record<string, unknown>): DesktopDraft {
    const taskId = Object.hasOwn(input, "isolationId") ? text(input.isolationId, 200) : "desktop-" + crypto.randomUUID();
    if (this.consumedPlans.has("isolation:" + taskId)) fail("DRAFT_CONSUMED", "该隔离任务已有派工请求，请查看原回执。");
    const value = this.build(input, { taskId, operationId: "desktop-send-" + crypto.randomUUID(), revision: 1 });
    if (value.isolation) {
      for (const old of this.drafts.values()) if (old.taskId === taskId) this.supersede(old.draftId, old.digest);
    }
    if (this.drafts.size >= 16) {
      const oldest = [...this.drafts.keys()].find(id => !this.inFlight.has(id));
      if (!oldest) fail("DRAFT_LIMIT", "请先等待原确认请求返回。");
      this.drafts.delete(oldest); this.commits.delete(oldest); this.superseded.delete(oldest); this.failures.delete(oldest);
    }
    this.drafts.set(value.draftId, value);
    return structuredClone(value);
  }
  private build(input: Record<string, unknown>, identity: { taskId: string; operationId: string; revision: number; expiresAt?: string }): DesktopDraft {
    const catalog = this.catalogs.get(text(input.catalogId, 100));
    if (!catalog || Date.parse(catalog.expiresAt) <= this.now()) fail("CATALOG_EXPIRED", "模型目录已过期，请刷新后重新选择。");
    const model = catalog.models.find(candidate => candidate.key === input.modelKey);
    if (!model) fail("MODEL_SELECTION_REQUIRED", "请选择来源、精确模型和推理档位；原档位已不在当前目录中时需要重新选择。");
    if (model.blockedReason) fail("MODEL_POLICY_BLOCKED", model.blockedReason);
    const source = this.selectProject(input);
    const tree = input.isolationId === undefined ? undefined : this.isolations.get(identity.taskId);
    if (input.isolationId !== undefined && (!tree || tree.taskId !== input.isolationId || tree.source !== source.realPath || tree.modelKey !== model.key ||
        tree.sessionId !== this.sessionId(input) || (model.execution.executorId === "dsh") !== Boolean(tree.sessionId)))
      fail("WORKTREE_BINDING", "请使用创建隔离目录时确认的原项目、执行器、模型、推理档位和会话。");
    checkDesktopTarget(this.dependencies.isolationDatabase, tree?.workspace ?? source.realPath, tree);
    const project = tree ? desktopWorkspace(tree.workspace) : source;
    DesktopDispatchSession.checkSession(catalog, model.execution, project.realPath, this.sessionId(input));
    if (!Number.isInteger(input.maxAttempts) || Number(input.maxAttempts) < 1 || Number(input.maxAttempts) > catalog.policy.maxAttempts || !Number.isInteger(input.timeoutSeconds) || Number(input.timeoutSeconds) < 1 || Number(input.timeoutSeconds) > catalog.policy.maxTimeoutSeconds) fail("BUDGET_EXCEEDED", "轮次或执行时限超过当前部署的上限。");
    const checks = lines(input.checks, 20, 2000);
    if (!checks.length) fail("INVALID_REQUEST", "请至少填写一项独立验收要求。");
    // Admit the command rows here, at preview time. Without this the first
    // rejection happened at send — after the native confirmation, inside the
    // dispatch worker — so the user had already agreed to a contract the gate
    // would never accept.
    const templateId = input.templateId === undefined ? undefined : text(input.templateId, 80);
    if (templateId && !/^tmpl-[A-Za-z0-9-]{8,64}$/.test(templateId)) fail("INVALID_REQUEST", "模板编号格式不正确。");
    let requiredChecks = panelChecks(checks);
    if (tree) requiredChecks = mapIsolatedChecks(tree, requiredChecks);
    if (templateId) requiredChecks = mapTemplateChecks(project.realPath, requiredChecks);
    const commandAdmission = admitContractCommandChecks(requiredChecks, project.realPath);
    if (commandAdmission) fail(commandAdmission.code, commandSpecAdmissionMessage(commandAdmission));
    const originalObjective = text(input.objective, 8000), allowedChanges = lines(input.allowedChanges, 100, 500);
    let memory: MemoryContext | undefined;
    const warnings = scopeWarnings(originalObjective, allowedChanges);
    try { memory = this.memory?.select(source, allowedChanges, originalObjective, tree?.workspace); }
    catch (error) {
      if (!(error instanceof AdmissionError) || error.code !== "MEMORY_INTEGRITY") throw error;
      warnings.push({ code: error.code, message: "本机记忆不可用，当前草稿未引用项目记忆。" });
    }
    const valid = validateSupportedTaskContract({ schemaVersion: "workbuddy-executor/vnext-2", taskId: identity.taskId, workspaceId: "desktop-" + hash(project.realPath).slice(0,32), title: text(input.title, 200), objective: contextualObjective(originalObjective, memory),
      execution: model.execution, collaboration: { planId: "pending", expectedPlanRevision: "pending" }, timeoutSeconds: input.timeoutSeconds, maxAttempts: input.maxAttempts,
      scope: { allowedChanges, permittedMetadata: lines(input.permittedMetadata, 100, 500) }, requiredChecks });
    if (!valid.ok || !("execution" in valid.contract)) fail("INVALID_CONTRACT", "任务约定未通过校验，请检查允许修改范围和验收条目。");
    if (templateId) checkTemplateScope(project.realPath, valid.contract.scope);
    // Remembering the identity is local bookkeeping only; the next selection
    // still re-reads the directory before anything is dispatched.
    try { this.dependencies.projects?.remember(source, typeof input.workspace === "string" ? input.workspace : null); } catch { /* the registry is a cache, never the identity */ }
    const value = { draftId: crypto.randomUUID(), taskId: identity.taskId, operationId: identity.operationId, revision: identity.revision, expiresAt: identity.expiresAt ?? catalog.expiresAt,
      projectId: desktopProjectId(source), workspace: project, contract: valid.contract as NormalizedTaskContractV2, sessionId: this.sessionId(input),
      ...(tree ? { isolation: { source: tree.source, base: tree.base } } : {}),
      ...(templateId ? { templateId } : {}),
      ...(memory ? { memory, originalObjective } : {}),
      quote: { credits: model.credits, pricingVerified: model.pricingVerified, observedAt: catalog.observedAt }, policyVersion: catalog.policy.version,
      warnings };
    const preflight = observeDraft(value, catalog.capabilityId!, this.dependencies.isolationDatabase,
      inspectExecution(catalog, model.execution, project.realPath, value.sessionId, false), new Date(this.now()).toISOString());
    const reviewed = { ...value, preflight };
    return { ...reviewed, digest: hash(reviewed) };
  }
  private sessionId(input: Record<string, unknown>): string | null { return input.sessionId === null || input.sessionId === undefined ? null : text(input.sessionId, 512); }
  private selectProject(input: Record<string, unknown>): DesktopProjectIdentity {
    const byId = typeof input.projectId === "string", byPath = typeof input.workspace === "string";
    if (byId === byPath) fail("PROJECT_SELECTION_REQUIRED", "请选择一个已登记项目，或填写项目文件夹的绝对路径。");
    if (byId) {
      const project = this.dependencies.projects?.find(text(input.projectId, 100));
      if (!project) fail("PROJECT_NOT_REGISTERED", "该项目登记已不可用，请重新选择文件夹。");
      const verified = verifyDesktopProject(project);
      if (!verified.ok) fail(verified.code, verified.message);
      return verified.identity;
    }
    const resolution = resolveDesktopProject(input.workspace);
    if (!resolution.ok) fail(resolution.code, resolution.message);
    return resolution.identity;
  }
  private catalogFor(execution: ExecutionSelection, policyVersion: string): DesktopCatalog | null {
    const key = hash(execution);
    for (const catalog of [...this.catalogs.values()].reverse()) {
      if (catalog.policy.version !== policyVersion) continue;
      if (catalog.models.some(model => model.key === key)) return catalog;
    }
    return null;
  }
  private supersede(draftId: string, digest: string) {
    const set = this.superseded.get(draftId) ?? new Set<string>();
    set.add(digest); this.superseded.set(draftId, set);
  }
  /**
   * Reading the agreement the confirmation window is about to show. The reply
   * carries the identity of that one window; commit must echo it back, so an
   * agreement nobody was shown cannot be dispatched.
   */
  review(draftId: string, digest: string): DesktopDraft & { confirmationId: string } {
    const draft = this.checked(draftId, digest);
    if (draft.preflight) ensureReady(draft.preflight);
    checkDesktopDraft(this.dependencies.isolationDatabase, draft);
    this.checkOriginalProject(draft);
    const confirmation = this.confirmations.issue({ action: "dispatch", subject: draftId, digest, taskId: draft.taskId, revision: String(draft.revision) });
    return { ...structuredClone(draft), confirmationId: confirmation.confirmationId };
  }
  /** The read-only half of `review`, used before the window exists. */
  private checked(draftId: string, digest: string): DesktopDraft {
    const draft = this.drafts.get(draftId);
    if (!draft || this.superseded.get(draftId)?.has(digest)) fail("DRAFT_CHANGED", "任务约定已失效，请核对当前版本后重新确认。");
    if (draft.digest !== digest) fail("DRAFT_CHANGED", "任务约定已失效，请核对当前版本后重新确认。");
    if (Date.parse(draft.expiresAt) <= this.now()) fail("DRAFT_EXPIRED", "确认时间已过，请重新生成任务约定。");
    return structuredClone(draft);
  }
  /** The confirmation the window displayed, and whether it was spent. */
  confirmation(confirmationId: string): DesktopConfirmation | null { return this.confirmations.read(confirmationId); }
  /** Only the trusted native confirmation handler invokes this operation. */
  commit(draftId: string, digest: string, confirmationId?: string): Promise<DesktopReceipt> {
    const original = this.drafts.get(draftId);
    if (!original || original.digest !== digest) return Promise.reject(new AdmissionError("DRAFT_CHANGED", "任务约定已失效。"));
    if (this.commits.has(draftId)) return this.commits.get(draftId)!;
    // Checked before the ticket is claimed: a draft that has already expired
    // must not spend the operator's confirmation. Without this the window asks
    // them to approve a decision the gateway has already refused.
    if (Date.parse(original.expiresAt) <= this.now()) return Promise.reject(new AdmissionError("DRAFT_EXPIRED", `确认时间已过（有效至 ${new Date(original.expiresAt).toISOString()}），请重新生成任务约定。`));
    // The window's identity is checked before anything is claimed: a refusal here
    // leaves the task identity, the plan and the executor untouched.
    try { this.confirmations.claim(confirmationId, { action: "dispatch", subject: draftId, digest, required: this.requireConfirmation }); }
    catch (error) { return Promise.reject(error); }
    let reviewed: DesktopDraft;
    try { reviewed = this.checked(draftId, digest); } catch (error) { return Promise.reject(error); }
    const planKey = this.planKey(reviewed);
    const consumed = this.consumedPlans.get(planKey);
    if (consumed && consumed.draftId !== draftId) return Promise.reject(new AdmissionError("PLAN_ALREADY_CONSUMED", `同一份任务约定已在任务 ${consumed.taskId} 上派工，不能换一个任务身份重复提交。请修改任务内容后重新核对。`));
    // Claimed before the first asynchronous observation can complete, so two
    // confirmations of the same plan cannot both reach an executor.
    this.consumedPlans.set(planKey, { draftId, taskId: original.taskId });
    this.confirmations.consume(draftId);
    const operation = this.commitOnce(reviewed, planKey);
    // Any unknown outcome remains bound to this original identity; it is never auto-retried.
    this.commits.set(draftId, operation);
    this.inFlight.add(draftId); void operation.then(() => this.inFlight.delete(draftId), () => this.inFlight.delete(draftId));
    return operation;
  }
  /**
   * The plan identity is the agreement without its task identity: the same
   * project, model, scope, checks, budget, rate and policy may be dispatched
   * once. Two task ids over one agreement are the same plan.
   */
  private planKey(draft: DesktopDraft): string {
    if (draft.isolation) return "isolation:" + draft.taskId;
    // The same directory reached by path or by remembered identity is the same
    // project (workspaceId already encodes it), and a re-read of the same rate
    // is the same cost term: neither may be used to slip a second dispatch in.
    const { taskId, ...rest } = draft.contract;
    return hash({ contract: rest, sessionId: draft.sessionId, credits: draft.quote.credits, pricingVerified: draft.quote.pricingVerified, policyVersion: draft.policyVersion });
  }
  /**
   * Everything is re-read before the hand-off, and only the hand-off itself can
   * be uncertain. A refusal here means no executor was asked, so the identity
   * stays usable: the failure is reported against this exact task and operation
   * and the plan claim is released for a corrected revision.
   */
  private async commitOnce(draft: DesktopDraft, planKey: string): Promise<DesktopReceipt> {
    try {
      await this.preflight(draft);
    } catch (error) {
      const code = error instanceof AdmissionError ? error.code : "DISPATCH_PREPARATION_FAILED";
      const message = error instanceof Error && error.message ? error.message : "派工准备没有完成，请修正后重新核对。";
      this.failures.set(draft.draftId, { taskId: draft.taskId, operationId: draft.operationId, code, message, at: this.now() });
      if (this.consumedPlans.get(planKey)?.draftId === draft.draftId) this.consumedPlans.delete(planKey);
      this.commits.delete(draft.draftId);
      throw error;
    }
    const receipt = await this.dependencies.enqueue(draft);
    // A prepared dispatch supersedes earlier preparation failures.
    this.failures.clear();
    return receipt;
  }
  private checkOriginalProject(draft: DesktopDraft): void {
    const original = resolveDesktopProject(draft.isolation?.source ?? draft.workspace.realPath);
    if (!original.ok || desktopProjectId(original.identity) !== draft.projectId)
      fail("PROJECT_IDENTITY_CHANGED", "原项目目录已变化，请重新选择文件夹后再确认。");
    this.memory?.assertCurrent(draft);
  }
  private async preflight(draft: DesktopDraft): Promise<void> {
    const current = normalizedDesktopCatalog(await this.dependencies.catalog(draft.sessionId ? [draft.sessionId] : []));
    if (!current.dispatchEnabled) fail("DISPATCH_NOT_ENABLED", "当前安装仅支持查看。派工能力需先完成网关部署核验。");
    const model = current.models.find(candidate => hash(candidate.execution) === hash(draft.contract.execution));
    if (!model || blocked(model, current)) fail("MODEL_UNVERIFIED", "所选模型或档位已不可用，或被当前政策阻止，请重新核对。");
    if (current.policy.version !== draft.policyVersion || (model.pricingVerified ? model.credits : null) !== draft.quote.credits || model.pricingVerified !== draft.quote.pricingVerified) fail("QUOTE_CHANGED", "模型政策或费率已变化，请重新核对并确认。");
    if (hash(desktopWorkspace(draft.workspace.realPath)) !== hash(draft.workspace)) fail("WORKSPACE_CONFLICT", "项目目录的身份已变化，请重新选择。");
    DesktopDispatchSession.checkSession(current, draft.contract.execution, draft.workspace.realPath, draft.sessionId);
    checkDesktopDraft(this.dependencies.isolationDatabase, draft);
    this.checkOriginalProject(draft);
    verifyDraftObservation(draft, desktopCapabilityId(current), this.dependencies.isolationDatabase);
    if (Date.parse(draft.expiresAt) <= this.now()) fail("DRAFT_EXPIRED", "确认时间已过，请重新生成任务约定。");
  }
  receipt(requestId: string): DesktopReceipt | null {
    const receipt=this.dependencies.receipt(requestId);if(receipt)return receipt;
    const draft=this.drafts.get(requestId);
    if(draft&&this.inFlight.has(requestId))return{requestId,taskId:draft.taskId,operationId:draft.operationId,state:"outcome_unknown",message:"原确认请求仍在处理中。请保留同一编号查询，不要重新派工。"};
    const failure=this.failures.get(requestId);
    return failure?{requestId,taskId:failure.taskId,operationId:failure.operationId,state:"failed",code:failure.code,message:failure.message,retryable:true}:null;
  }
  latest(): DesktopReceipt | null {
    const pending=[...this.inFlight][0]; if(pending)return this.receipt(pending);
    const failed=[...this.failures.keys()].at(-1); if(failed)return this.receipt(failed);
    return this.dependencies.latest?.()??null;
  }
  observe(requestId: string) {
    if (!this.dependencies.observe || this.receipt(requestId)?.state !== "submitted") fail("OPERATION_PENDING", "原派工请求尚未明确，请先查询原回执，不能重派或接管。");
    return this.dependencies.observe(requestId);
  }
  static checkSession(source: DesktopCatalogSource, execution: ExecutionSelection, workspace: string, sessionId: string | null) {
    if (execution.executorId === "workbuddy") { if (sessionId !== null) fail("INVALID_REQUEST", "WorkBuddy 使用本任务独立的执行身份，无需指定 DSH 会话。"); return; }
    const sameHost = source.sessions.filter(s => s.hostId === execution.connectionId);
    const candidates = sameHost.filter(s => s.sessionId === sessionId);
    if (!sessionId) fail("SESSION_REQUIRED", sameHost.length ? "请选择一个属于当前项目、已连接且空闲的 DSH 原会话。" : "没有可用于这个项目的 DSH 会话，请在原应用打开项目后刷新。");
    if (candidates.length === 0) fail("SESSION_REQUIRED", "所选会话已不在目录中，请刷新后重新选择。");
    if (candidates.length > 1) fail("SESSION_REQUIRED", "该会话身份不唯一，无法确认是哪一次原生对话，请先关闭重复会话。");
    const candidate = candidates[0]!;
    const state = candidate.availability ?? (!candidate.attached ? "disconnected" : candidate.busy ? "busy" : "idle");
    if (state === "disconnected") fail("SESSION_REQUIRED", "所选会话未连接，请先在原应用恢复连接。");
    if (state === "busy") fail("SESSION_REQUIRED", "所选会话正在执行其他任务，当前不可用。");
    if (state === "unknown") fail("SESSION_REQUIRED", "无法确认所选会话的状态，请刷新后重新选择。");
    let candidateWorkspace:string;
    try { candidateWorkspace=desktopWorkspace(candidate.workspace).realPath; }
    catch { return fail("SESSION_REQUIRED", "无法核验该会话所属的项目，请检查原会话后刷新。"); }
    if (candidateWorkspace !== workspace) fail("SESSION_REQUIRED", "该会话不属于当前项目，请选择匹配的原会话。");
  }
}

/** Read only the selected source. Unrelated executor diagnostics are not blockers. */
export function inspectExecution(source: DesktopCatalogSource, execution: ExecutionSelection, workspace: string | undefined,
    sessionId: string | null, prediction: boolean, desktop = true): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  if (desktop && !source.dispatchEnabled)
    checks.push({ code: "DISPATCH_NOT_ENABLED", status: "blocked", required: true, source: "桌面网关",
      message: "当前安装仅支持查看。", next: "核对网关部署与桌面派工开关。" });
  const selected = source.models.filter(candidate => hash(candidate.execution) === hash(execution));
  const issue = selected.length === 1 ? blocked(selected[0]!, source)
    : source.diagnostics?.find(d => d.source === execution.executorId)?.message ?? "无法唯一核对所选来源、模型和推理档位。";
  checks.push({ code: issue ? "MODEL_UNVERIFIED" : "MODEL_VERIFIED", status: issue ? "blocked" : "ready",
    required: true, source: "模型目录", message: issue ?? "执行器、来源、模型和推理档位与当前目录匹配。",
    next: issue ? "刷新来源与费率，核对选择和部署政策。" : "" });
  if (!issue && !selected[0]!.pricingVerified) checks.push({ code: "PRICE_UNKNOWN", status: "warning", required: false,
    source: "费率", message: "模型费用未知，可能计费。", next: "请在确认前核对费用要求。" });
  if (execution.executorId === "dsh" && prediction) {
    checks.push({ code: "SESSION_PENDING", status: "unknown", required: false, source: "隔离会话",
      message: "尚未创建隔离目录的专属会话。", next: "创建后按实际会话和目录复查。" });
  } else if (workspace) {
    try {
      DesktopDispatchSession.checkSession(source, execution, workspace, sessionId);
      checks.push({ code: "SESSION_VERIFIED", status: "ready", required: true, source: "执行会话",
        message: execution.executorId === "dsh" ? "会话已连接、空闲且属于目标目录。" : "WorkBuddy 将使用本任务的独立身份。", next: "" });
    } catch (error) { checks.push(problem("执行会话", error, "核对宿主、工作目录与会话状态，刷新后复查。")); }
  }
  return checks;
}

/** Default bounded registry for the desktop host. */
export function desktopProjectRegistry(file: string | null, limit = 20): DesktopProjectStore {
  return new DesktopProjectStore({ file, limit });
}
export type { DesktopProject, DesktopProjectCandidate, DesktopProjectIdentity, DesktopProjectMatch };
