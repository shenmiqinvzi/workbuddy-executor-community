import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DshClient } from "./dsh-client.js";
import { DeepSeekStore, type DeepSeekTask } from "./deepseek-store.js";
import { DeepSeekCoordinator } from "./deepseek-coordinator.js";
import { summarizeDeepSeekEvents } from "./deepseek-evidence.js";
import { COMMAND_SPEC_EXAMPLE } from "./command-spec.js";
import { runtimeVersion } from "./runtime-version.js";
import { clientToolsSchema } from "./preflight-capabilities.js";
import { deepSeekPreflight } from "./deepseek-preflight.js";
import { listDeepSeekRecovery } from "./deepseek-recovery.js";

const dbFile = process.env.DEEPSEEK_DB_FILE ?? fileURLToPath(new URL("../data/deepseek/tasks.sqlite", import.meta.url));
const client = new DshClient(); const store = new DeepSeekStore(dbFile); const coordinator = new DeepSeekCoordinator(store, client);
const server = new McpServer({ name: "codex-deepseek-gateway", version: runtimeVersion.packageVersion });
const taskId = z.string().min(1).max(200); const hostId = z.string().min(1).max(200).optional();
const detail = z.enum(["brief", "full"]).optional().default("brief");
const id = z.string().min(1).refine(value => value.trim() === value, "Use an exact non-blank catalog ID");
const expectedSelection = z.object({ providerId: id, modelId: id, reasoningEffort: id.nullable() }).strict().optional()
  .describe("User-confirmed catalog choice. Required for new tasks and unbound legacy rework. Use null only when no reasoning options exist.");
const timeoutSeconds = z.number().int().min(1).max(86400).optional();
const acceptanceCheck = z.string().describe(`One JSON CommandSpec with executable, args, cwd, timeoutSeconds and inputs; free text or a shell line is rejected before dispatch. Example: ${COMMAND_SPEC_EXAMPLE}`);
server.tool("deepseek_health", "Probe authenticated Harness bridge. A reachable plugin does not prove model availability, an active turn or successful output. Never expose the local registry token.", { hostId }, ({ hostId }) => guard(async () => {
  const hosts = client.hosts().map(({ hostId, pid, version, profile, runtimeSource, processAlive }) => ({ hostId, pid, version, profile, runtimeSource, processAlive }));
  const candidates = hosts.filter((host) => host.processAlive !== false);
  if (!hostId && !client.defaultHostId && candidates.length > 1) return { ok: true, online: false, selectionRequired: true, hosts, dbFile, message: "Multiple live Harness hosts are registered. Select hostId explicitly; no host was probed." };
  try { const selectedHostId = client.resolveHostId(hostId); return { ok: true, hosts, selectedHostId, health: await client.health(selectedHostId), dbFile }; }
  catch (error) { return { ok: false, hosts, dbFile, error: error instanceof Error ? error.message : String(error) }; }
}));
server.tool("deepseek_list_models", "Read the selected host's model catalog without preparing a session. Unknown pricing is not free. Ask the user to confirm the exact source, model and reasoning choice.", { hostId }, ({ hostId }) => guard(async () => {
  const selected = client.resolveHostId(hostId);
  const { models, pricingVerified } = await client.models(selected);
  return { ok: true, hostId: selected, models, pricingVerified };
}));
server.tool("deepseek_list_sessions", "List real Harness sessions. Select an explicit host/session before dispatch; busy sessions cannot receive overlapping tasks.", { hostId }, ({ hostId }) => guard(async () => ({ ok: true, hostId: client.resolveHostId(hostId), ...await client.sessions(hostId) })));
server.tool("deepseek_create_session", "Create a new visible Harness conversation in an existing absolute workspace. Creation is explicit and does not dispatch a task.", { hostId, workspace: z.string().min(1), title: z.string().min(1).max(200).optional() }, ({ hostId, workspace, title }) => guard(async () => {
  if (!path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error("workspace must be an existing absolute directory");
  return { ok: true, hostId: client.resolveHostId(hostId), session: await client.create({ hostId, workspace, title }) };
}));
server.tool("deepseek_preflight", "Read-only first-dispatch checks for the current host, session, project and exact confirmed selection. No model preparation, task reservation or project commands. Pass the returned preflightFingerprint to send_task for a fresh comparison. This never authorizes dispatch.", {
  hostId, sessionId: id, workspace: z.string().min(1), expectedSelection, clientTools: clientToolsSchema,
  acceptanceCommands: z.array(acceptanceCheck).max(30).optional(),
}, input => guard(() => deepSeekPreflight(input, client, store)));
server.tool("deepseek_send_task", "Supply the user's exact expectedSelection. Persist attempt identity before dispatching into a real Harness session. Repeated taskId never dispatches twice. On uncertain transport, synchronize the same task; never resend.", {
  preflightFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("From a ready deepseek_preflight. Rechecks current facts before reserving a new task."),
  taskId: taskId.optional(), hostId, expectedSelection, sessionId: z.string().min(1), objective: z.string().min(1).max(100000), workspace: z.string().optional(), constraints: z.array(z.string()).max(30).optional(), acceptanceCommands: z.array(acceptanceCheck).max(30).optional(), timeoutSeconds, detail,
}, ({ detail, ...input }) => guard(() => coordinator.send(input), detail));
server.tool("deepseek_get_task", "Explicitly synchronize the original open request from persisted Harness events. recovery shows before/after receipts, missing evidence and next actions. For local-only diagnosis use deepseek_list_tasks. brief returns status/result, evidence adds bounded tool evidence, full includes raw local history.", { taskId, detail: z.enum(["brief", "evidence", "full", "recovery"]).optional().default("brief"), eventLimit: z.number().int().min(1).max(500).optional().default(100) }, ({ taskId, detail, eventLimit }) => guard(async () => {
  if (detail === "recovery") return { ok: true, task: await coordinator.observeRecovery(taskId) };
  const task = await coordinator.sync(taskId);
  const checkComparisons = detail === "full" || detail === "evidence" ? store.checkComparisons(task) : undefined;
  return { ok: true, task, checkComparisons, ...(detail === "full" ? { attempts: store.attempts(taskId), events: store.events(task.attemptId, eventLimit) } : detail === "evidence" ? { events: summarizeDeepSeekEvents(store.events(task.attemptId, eventLimit)), eventScope: `Evidence from the last ${eventLimit} locally synchronized events of the current attempt; raw history remains available with detail=full.` } : {}), acceptance: "A completed turn is needs_review. Inspect actual files/sources and relevant checks before acceptance." };
}, detail));
server.tool("deepseek_wait", "Wait at most 55 seconds for progress. Harness execution continues independently of the MCP process. Repeat wait until terminal/input state, then independently verify outputs.", { taskId, timeoutSeconds: z.number().int().min(0).max(55).optional().default(20), detail }, ({ taskId, timeoutSeconds, detail }) => guard(() => coordinator.wait(taskId, timeoutSeconds), detail));
server.tool("deepseek_list_tasks", "Local receipts only. With taskId and detail=draft, return an advisory rework draft from current independent evidence without contacting Harness or dispatching. Use taskId and detail=recovery to diagnose an interruption without contacting Harness or changing tasks. Use deepseek_get_task or wait to explicitly synchronize events. Never resend.", {
  taskId: taskId.optional(), limit: z.number().int().min(1).max(100).optional().default(20),
  detail: z.enum(["brief", "full", "recovery", "draft"]).optional().default("brief"),
}, ({ taskId, limit, detail }) => guard(async () => {
  if (detail === "draft") {
    if (!taskId || !store.get(taskId)) throw new Error("A known taskId is required for a rework draft.");
    return { ok: true, readOnly: true, taskId, reworkDraft: store.reworkDraft(taskId) };
  }
  if (detail === "recovery") return listDeepSeekRecovery(store, taskId, limit);
  return { ok: true, tasks: taskId ? [store.get(taskId)].filter(Boolean) : store.list(limit) };
}, detail));
server.tool("deepseek_continue_task", "Use expectedDraftId when submitting edited draft feedback. Dispatch reviewed corrections into the same Harness conversation, preserving objective and scope. Checks append by default; acceptanceMode=replace requires the complete nonempty revised list when criteria change. Refuses active or uncertain runs.", { taskId, expectedSelection, expectedDraftId: z.string().regex(/^[a-f0-9]{64}$/).optional(), feedback: z.string().min(1).max(20000), acceptanceCommands: z.array(acceptanceCheck).max(30).optional(), acceptanceMode: z.enum(["append", "replace"]).optional().default("append"), timeoutSeconds, detail }, ({ detail, ...input }) => guard(() => coordinator.continue(input), detail));
server.tool("deepseek_cancel_task", "Request cancellation and record uncertainty. cancelled is recorded only after Harness confirms the run stopped; a request alone cannot unlock the session.", { taskId, reason: z.string().max(1000).optional(), detail }, ({ taskId, reason, detail }) => guard(() => coordinator.cancel(taskId, reason), detail));
server.tool("deepseek_accept_task", "Record acceptance after independently inspecting actual artifacts and running relevant checks. Evidence is your audit statement; this tool only verifies supplied artifact paths exist and are nonempty.", { taskId, note: z.string().min(1).max(2000), evidence: z.array(z.string().min(1)).min(1).max(30), artifactPaths: z.array(z.string().min(1)).max(100).optional(), detail }, ({ taskId, note, evidence, artifactPaths, detail }) => guard(async () => ({ ok: true, task: await coordinator.accept(taskId, note, evidence, artifactPaths) }), detail));
function briefTask(task: DeepSeekTask) {
  return { taskId: task.taskId, hostId: task.hostId, sessionId: task.sessionId, workspace: task.workspace, state: task.state,
    expectedSelection: task.expectedSelection, modelEvidence: task.modelEvidence, modelMismatch: task.modelMismatch,
    attemptId: task.attemptId, attempt: task.attempt, requestId: task.requestId, turnId: task.turnId, runOpen: task.runOpen,
    dispatchState: task.dispatchState, deadlineAt: task.deadlineAt, lastEventSeq: task.lastEventSeq, updatedAt: task.updatedAt,
    blockingReason: task.blockingReason, blockingKind: task.blockingKind, syncError: task.syncError, cancelRequested: task.cancelRequested, artifacts: task.artifacts,
    report: clip(task.report), lastProgress: clip(task.lastProgress), evidence: task.evidence, reviewNote: task.reviewNote };
}
function clip(value?: string) { return value && value.length > 2000 ? `${value.slice(0, 2000)}\n[truncated; use deepseek_get_task detail=full for the complete local record]` : value; }
async function guard(action: () => Promise<unknown>, detail: "brief" | "evidence" | "full" | "recovery" | "draft" = "brief") {
  let result: unknown;
  try { result = await action(); } catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  if (result && typeof result === "object") {
    const value = result as Record<string, unknown>;
    value.runtime = runtimeVersion;
    const present = (task: DeepSeekTask) => ({
      ...(detail === "full" ? task : briefTask(task)),
      acceptanceSource: task.state === "accepted" ? "deepseek_caller_evidence" : null,
    });
    if (detail !== "recovery") {
      if (value.task) value.task = present(value.task as DeepSeekTask);
      if (Array.isArray(value.tasks)) value.tasks = (value.tasks as DeepSeekTask[]).map(present);
    }
  }
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
}
await server.connect(new StdioServerTransport());
process.once("SIGINT", () => { store.close(); process.exit(0); });
process.once("SIGTERM", () => { store.close(); process.exit(0); });
