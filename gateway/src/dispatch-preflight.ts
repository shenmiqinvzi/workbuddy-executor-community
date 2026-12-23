import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AdmissionError } from "./collaboration.js";
import { capacityClosure, readCapacityOccupant } from "./operation-admission.js";
import { checkPreflightCapabilities } from "./preflight-capabilities.js";
import { inspectProject } from "./project-preflight.js";
import { blocksDispatch, type DispatchPreflight, type PreflightCheck } from "./dispatch-preflight-types.js";
import type { DesktopDraft } from "./desktop-dispatch.js";
import type { DesktopIsolation } from "./desktop-isolation-checks.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function problem(source: string, error: unknown, next: string): PreflightCheck {
  const known = error instanceof AdmissionError;
  return { source, status: known ? "blocked" : "unknown", required: true,
    code: known ? error.code : "OBSERVATION_FAILED", message: known ? error.message : "无法核实此项。", next };
}

function capacity(file: string): PreflightCheck {
  const source = "网关任务库";
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const owner = readCapacityOccupant(db);
      if (owner && !capacityClosure(db, owner.taskId).closed)
        return { code: "CAPACITY_OCCUPIED", status: "blocked", required: true, source,
          message: "原任务仍占用执行名额。", next: "在任务详情核对原生停止和关闭回执，释放后重新预检。" };
      return { code: "CAPACITY_AVAILABLE", required: true, status: "ready", source,
        message: "当前没有未关闭的任务占用执行名额。", next: "" };
    } finally { db.close(); }
  } catch (error) { return problem(source, error, "核对任务库位置和网关版本，再重新检查。"); }
}

interface Observation {
  observedAt: string;
  checks: PreflightCheck[];
  project?: Parameters<typeof inspectProject>[0];
  database?: string;
  projectId: string | null;
  revision?: number;
  capabilityId: string | null;
  terms: unknown;
  prediction?: boolean;
  client?: Parameters<typeof checkPreflightCapabilities>[0];
}

/** No draft, project registry, native session or confirmation is created here. */
export function observeDispatch(input: Observation): DispatchPreflight {
  const checks = checkPreflightCapabilities(input.client ?? { requiredTools: {} });
  if (input.database) checks.push(capacity(input.database));
  checks.push(...input.checks);
  let directoryFingerprint: string | null = null;
  if (input.project) {
    try {
      const result = inspectProject(input.project);
      directoryFingerprint = result.fingerprint;
      checks.push(...result.checks);
    } catch (error) { checks.push(problem("项目目录", error, "检查项目路径和读取权限后重试。")); }
  }
  return { readOnly: true, phase: input.prediction ? "prediction" : "actual", observedAt: input.observedAt,
    ready: !checks.some(blocksDispatch) && !!directoryFingerprint, checks,
    binding: { projectId: input.projectId, revision: input.revision ?? null, directoryFingerprint,
      capabilityId: input.capabilityId, termsDigest: digest(input.terms) } };
}

type DraftTerms = Omit<DesktopDraft, "digest" | "preflight">;
export function observeDraft(draft: DraftTerms, capabilityId: string, database: string | undefined,
    checks: PreflightCheck[], observedAt: string): DispatchPreflight {
  const { workspace, contract, isolation, sessionId, taskId, projectId, revision } = draft;
  const tree: DesktopIsolation | undefined = isolation && { ...isolation, workspace: workspace.realPath,
    modelKey: digest(contract.execution), taskId, sessionId };
  return observeDispatch({ observedAt, checks, capabilityId, database, projectId, revision,
    terms: { taskId, workspace, contract, sessionId, isolation, quote: draft.quote, policyVersion: draft.policyVersion },
    project: { workspace: workspace.realPath, checks: contract.requiredChecks.map(check => check.definition),
      ...contract.scope, isolation: tree } });
}

export function ensureReady(report: DispatchPreflight) {
  if (report.ready) return;
  const item = report.checks.find(blocksDispatch);
  throw new AdmissionError("PREFLIGHT_BLOCKED", item ? item.message + " " + item.next : "缺少目录快照，请重新预检。");
}

/** Recompute at both the confirmation boundary and the worker hand-off. A
 * successful inspection is an observation, never a reservation or a grant. */
export function verifyDraftObservation(draft: DesktopDraft, capabilityId: string, database?: string) {
  if (!draft.preflight) return; // Historical journal entries still follow their original admission rules.
  ensureReady(draft.preflight);
  const latest = observeDraft(draft, capabilityId, database, [], new Date().toISOString());
  ensureReady(latest);
  if (digest(latest.binding) !== digest(draft.preflight.binding))
    throw new AdmissionError("PREFLIGHT_STALE", "项目、检查输入或模型目录已改变，请重新核对任务约定。");
}
