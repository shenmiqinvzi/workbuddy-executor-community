import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { admitCommandSpecs } from "./command-spec.js";
import { blocksDispatch, type PreflightCheck } from "./dispatch-preflight-types.js";
import { sameDshSelection, type DshCatalog, type DshSelection, type DshSession, type DshTransport } from "./dsh-client.js";
import type { DeepSeekStore } from "./deepseek-store.js";
import { checkPreflightCapabilities } from "./preflight-capabilities.js";
import { inspectProject } from "./project-preflight.js";
import { runtimeVersion } from "./runtime-version.js";

type Reader = Pick<DshTransport, "resolveHostId" | "health" | "session" | "models">;
type Reservations = Pick<DeepSeekStore, "hasOpenRun">;
interface Input {
  hostId?: string;
  sessionId: string;
  workspace: string;
  expectedSelection?: DshSelection;
  acceptanceCommands?: string[];
  clientTools?: unknown;
}

const choose = "用 deepseek_list_models 查看当前宿主的来源、模型、推理档位及价格，请用户确认完整选择。";
const reconnect = "用 deepseek_health 核对宿主和桥接插件，重新连接后复查。";
const idle = "用 deepseek_list_sessions 核对原会话，等待其空闲或选择同一项目下的空闲会话。";
const keys = (s: DshSelection) => [s.providerId, s.modelId, s.reasoningEffort];

export function validDshChoice(choice?: DshSelection): choice is DshSelection {
  const valid = (id: unknown) => typeof id === "string" && id.length > 0 && id.trim() === id;
  return !!choice && valid(choice.providerId) && valid(choice.modelId) &&
    (choice.reasoningEffort === null || valid(choice.reasoningEffort));
}

export function catalogChoice(catalog: DshCatalog, expected: DshSelection) {
  return catalog.models.find(m => m?.providerId === expected.providerId && m.modelId === expected.modelId &&
    Array.isArray(m.reasoningEfforts) && (expected.reasoningEffort === null
      ? m.reasoningEfforts.length === 0 : m.reasoningEfforts.includes(expected.reasoningEffort)));
}

export function sameDshSession(session: DshSession, hostId: string, sessionId: string) {
  return session.sessionId === sessionId && (session.identity === undefined ||
    (session.identity?.hostId === hostId && session.identity.sessionId === sessionId));
}

export function verifiedWorkspace(requested?: string, actual?: string): string | undefined {
  for (const workspace of [requested, actual]) if (workspace && (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory())) throw new Error("workspace must be an existing absolute directory");
  if (requested && actual && fs.realpathSync(requested) !== fs.realpathSync(actual)) throw new Error("Requested workspace does not match the Harness session directory");
  if (requested && !actual) throw new Error("Harness did not verify its workspace; select a session with a known directory");
  return actual ?? requested;
}

/** No writable bridge methods, model preparation, task reservation or project commands. */
async function observe(input: Input, client: Reader, store: Reservations) {
  const observedAt = new Date().toISOString();
  const checks = checkPreflightCapabilities({
    clientTools: input.clientTools,
    requiredTools: { deepseek_list_models: [], deepseek_send_task: [
      "expectedSelection", "preflightFingerprint", "workspace", "sessionId",
      ...(input.hostId ? ["hostId"] : []), ...(input.acceptanceCommands ? ["acceptanceCommands"] : []),
    ] },
  });
  const add = (code: string, source: string, status: PreflightCheck["status"], message: string, next = "", required = true) =>
    checks.push({ code, source, status, message, next, required });
  const { sessionId, workspace, expectedSelection: expected } = input;
  let hostId: string | undefined, session: DshSession | undefined, catalog: DshCatalog | undefined;
  let canSelect: boolean | undefined;
  try {
    hostId = client.resolveHostId(input.hostId);
    if (!hostId || (input.hostId && input.hostId !== hostId)) throw Error();
    const health = await client.health(hostId) as { ok?: boolean; hostId?: string; capabilities?: { selectModel?: boolean } };
    if (health?.ok !== true || health.hostId !== hostId) throw Error();
    canSelect = health.capabilities?.selectModel;
    add("DSH_HOST", "deepseek_health", "ready", "已核对宿主身份。");
  } catch {
    hostId = undefined;
    add("DSH_HOST", "deepseek_health", "blocked", "无法确认唯一、在线并且身份相符的宿主。", reconnect);
  }

  if (hostId) {
    try {
      const busy = store.hasOpenRun(hostId, sessionId);
      add("DSH_RESERVATION", "deepseek_tasks", busy ? "blocked" : "ready",
        busy ? "原会话仍有未结束或结果不明的任务。" : "本地没有占用该会话的未结束任务。",
        busy ? "从 deepseek_list_tasks 找回原任务，使用 deepseek_get_task 同步，勿重复发送。" : "");
    } catch {
      add("DSH_RESERVATION", "deepseek_tasks", "unknown", "无法确认本地会话占用记录。", "检查任务库后重新预检。");
    }
    try {
      const result = await client.session({ hostId, sessionId });
      if (!sameDshSession(result, hostId, sessionId) || result.attached !== true) throw Error();
      session = result;
      add("DSH_SESSION", "Harness session", "ready", "会话已连接且身份相符。");
      const available = session.busy === false && session.running === false;
      add("DSH_IDLE", "Harness session", available ? "ready" : "blocked",
        available ? "会话空闲。" : "会话忙碌、正在执行或未明确空闲。", available ? "" : idle);
    } catch {
      add("DSH_SESSION", "Harness session", "blocked", "无法读取原会话，或会话身份变化、未连接。", idle);
    }
    try {
      const candidate = await client.models(hostId);
      if (!Array.isArray(candidate?.models)) throw Error();
      catalog = candidate;
      add("DSH_CATALOG", "deepseek_list_models", "ready", "已读取该宿主的模型目录。");
    } catch {
      add("DSH_CATALOG", "deepseek_list_models", "unknown", "无法读取模型目录，旧桥接插件可能缺少 models 能力。", reconnect);
    }
  }

  let project: string | undefined;
  const rejection = admitCommandSpecs(input.acceptanceCommands, { workspaceRoot: workspace, field: "acceptanceCommands" });
  if (rejection) add(rejection.code, "acceptanceCommands", "blocked", rejection.position + " 格式不符合 CommandSpec。",
    "请使用完整的 JSON 命令定义，含 executable、args、cwd、timeoutSeconds 和 inputs。");
  if (session) {
    try {
      if (!workspace || !verifiedWorkspace(workspace, session.workspace)) throw Error();
      add("DSH_WORKSPACE", "Harness session", "ready", "实际会话目录与请求的工作区一致。");
      const result = inspectProject({ workspace, checks: rejection ? [] : input.acceptanceCommands ?? [], allowedChanges: [] });
      checks.push(...result.checks);
      project = result.fingerprint;
    } catch {
      add("DSH_WORKSPACE", "Harness session", "blocked", "实际工作目录缺失、不可访问或与请求不符。", "核对会话绑定的真实项目绝对路径后重查。");
    }
  }

  if (!validDshChoice(expected)) {
    add("DSH_SELECTION", "expectedSelection", "blocked", "首次派工需要用户确认的来源、模型与推理档位，无档位时显式传 null。", choose);
  } else if (catalog) {
    const model = catalogChoice(catalog, expected);
    if (!model) {
      add("DSH_SELECTION", "deepseek_list_models", "blocked", "该宿主已无对应来源、模型或推理档位。", choose);
    } else {
      add("DSH_SELECTION", "deepseek_list_models", "ready", "已确认的来源、模型及推理档位存在于当前目录中。");
      const price = catalog.pricingVerified === true && typeof model.credits === "string" && model.credits.trim();
      add("DSH_PRICE", "deepseek_list_models", price ? "ready" : "warning",
        price ? "已核验费率 " + price : "价格未知，不能视为免费。", price ? "" : "确认用户知晓价格未知。", false);
      if (session) {
        if (session.selectedModel !== null && !validDshChoice(session.selectedModel)) {
          add("DSH_BINDING", "Harness session", "unknown", "缺少当前会话的模型绑定证据。", reconnect);
        } else if (sameDshSelection(session.selectedModel, expected)) {
          add("DSH_BINDING", "Harness session", "ready", "当前会话与用户确认的选择一致。");
        } else if (canSelect === true) {
          add("DSH_BINDING", "Harness session", "warning", "当前会话尚未绑定该选择，正式派工时需要准备并核对模型。", "核对已确认的选择，预检不会切换模型。", false);
        } else {
          add("DSH_BINDING", "Harness session", "blocked", "会话尚未绑定该选择且宿主未确认支持选模。", reconnect);
        }
      }
    }
  }

  const ready = !checks.some(blocksDispatch);
  const fingerprint = ready && hostId && session && project && expected && catalog ? createHash("sha256").update(JSON.stringify([
    runtimeVersion.packageVersion, runtimeVersion.codeHash, hostId, sessionId, workspace, project, input.acceptanceCommands ?? [],
    keys(expected), session.selectedModel && keys(session.selectedModel), catalog.pricingVerified,
    catalog.models.map(m => JSON.stringify([m?.providerId, m?.modelId, m?.reasoningEfforts, m?.credits])).sort(),
  ])).digest("hex") : null;
  return { session, catalog, report: { ok: true, readOnly: true, observedAt, ready: fingerprint !== null,
    hostId: hostId ?? null, sessionId, checks, preflightFingerprint: fingerprint } };
}

export async function deepSeekPreflight(input: Input, client: Reader, store: Reservations) {
  return (await observe(input, client, store)).report;
}

/** Only compare with freshly observed facts. No cached report can authorize a send. */
export async function recheckDeepSeekPreflight(input: Input, fingerprint: string, client: Reader, store: Reservations) {
  const { report, session, catalog } = await observe(input, client, store);
  if (!session || !catalog || !report.hostId || !report.ready || report.preflightFingerprint !== fingerprint)
    throw new Error("PREFLIGHT_STALE: Recheck the original host, session, project and selection with deepseek_preflight.");
  return { hostId: report.hostId, session, catalog };
}
