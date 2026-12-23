import { z } from "zod";
import { AdmissionError } from "./collaboration.js";
import { admitCommandSpecs, commandSpecAdmissionMessage } from "./command-spec.js";
import { desktopCapabilityId, desktopWorkspace, inspectExecution, type DesktopCatalogSource } from "./desktop-dispatch.js";
import { checkDesktopTarget, type DesktopIsolation } from "./desktop-isolation-checks.js";
import { desktopProjectId } from "./desktop-projects.js";
import { observeDispatch, problem } from "./dispatch-preflight.js";
import type { PreflightCheck } from "./dispatch-preflight-types.js";
import { clientToolsSchema } from "./preflight-capabilities.js";
import { contractExecution, validateSupportedTaskContract, validateTaskScope } from "./task-contract.js";
import type { TaskStore } from "./task-store.js";
import { digest } from "./worktree-git.js";

export const gatewayPreflightFields = {
  taskId: z.string().min(1).max(200).optional(), workspace: z.string().min(1),
  sessionId: z.string().min(1).optional(), model: z.string().trim().min(1).optional(),
  acceptanceCommands: z.array(z.string()).max(30).optional(),
  scope: z.object({ allowedChanges: z.array(z.string()).max(100), permittedMetadata: z.array(z.string()).max(100) }).strict().optional(),
  contract: z.unknown().optional(), clientTools: clientToolsSchema,
};
type Request = z.infer<z.ZodObject<typeof gatewayPreflightFields>>;

/** Validate the same explicit target a caller would supply to send_task.
 * The observer cannot register a workspace, create a plan or authorize it. */
export async function inspectGatewayRequest(input: Request, store: TaskStore, database: string,
    readCatalog: (preferred: string[]) => Promise<DesktopCatalogSource>) {
  const checks: PreflightCheck[] = [];
  const validated = input.contract === undefined ? undefined : validateSupportedTaskContract(input.contract);
  if (validated && !validated.ok)
    throw new AdmissionError("INVALID_CONTRACT", validated.rejection.field + " " + validated.rejection.message);
  const contract = validated?.contract;
  if (contract && (input.model !== undefined || input.scope !== undefined || input.acceptanceCommands !== undefined ||
      (input.taskId !== undefined && input.taskId !== contract.taskId)))
    throw new AdmissionError("INVALID_CONTRACT", "请使用原任务约定，不要附加其他任务编号、模型、范围或命令。");
  const execution = contract ? contractExecution(contract) : input.model ? {
    executorId: "workbuddy" as const, connectionId: "local-workbuddy", providerId: "workbuddy-native",
    modelId: input.model, reasoningEffort: null,
  } : null;
  const scope = validateTaskScope(contract?.scope ?? input.scope ?? { allowedChanges: [], permittedMetadata: [] });
  if (!scope.ok) throw new AdmissionError("INVALID_SCOPE", scope.rejection.message);
  const taskId = contract?.taskId ?? input.taskId;
  const sessionId = input.sessionId ?? null;
  const commands = contract ? contract.requiredChecks.filter(c => c.kind === "command").map(c => c.definition) : input.acceptanceCommands ?? [];
  let workspace: string | undefined, projectId: string | null = null, isolation: DesktopIsolation | undefined;
  try {
    const target = desktopWorkspace(input.workspace);
    workspace = target.realPath;
    projectId = desktopProjectId(target);
    if (taskId) {
      store.worktrees.assertWorkspace(taskId, workspace);
      try {
        const tree = store.worktrees.status(taskId);
        if (!tree.base) throw new AdmissionError("WORKTREE_BINDING", "原隔离任务没有有效的基线。");
        isolation = { taskId, source: tree.source, workspace, base: tree.base, sessionId, modelKey: digest(execution) };
      } catch (error) {
        if (!(error instanceof AdmissionError && error.code === "WORKTREE_UNKNOWN")) throw error;
      }
    }
    checkDesktopTarget(database, workspace, isolation);
  } catch (error) { checks.push(problem("工作目录", error, "核对任务编号、项目目录和原隔离工作树。")); }
  const rejection = admitCommandSpecs(commands, { workspaceRoot: workspace, field: "acceptanceCommands" });
  if (rejection) checks.push({ code: rejection.code, source: rejection.position, status: "blocked", required: true,
    message: commandSpecAdmissionMessage(rejection), next: "请按五字段 CommandSpec 修正后重查。" });
  let capabilityId: string | null = null;
  try {
    if (!execution) throw new AdmissionError("MODEL_SELECTION_REQUIRED", "请指定经用户确认的模型或任务约定。");
    const catalog = await readCatalog(sessionId ? [sessionId] : []);
    capabilityId = desktopCapabilityId(catalog);
    checks.push(...inspectExecution(catalog, execution, workspace, sessionId, false, false));
    if (validated) {
      try {
        // prepare() reads the registered workspace and the existing authorization.
        // Only admit() consumes a plan, and is never called by the observer.
        const admission = store.collaboration.prepare(validated.contract, validated.contractHash, catalog.policy, execution.executorId);
        if (admission.workspace.realPath !== workspace)
          throw new AdmissionError("WORKSPACE_CONFLICT", "工作目录与任务约定登记的项目不一致。");
        checks.push({ code: "CONTRACT_VERIFIED", source: "任务约定", status: "ready", required: true,
          message: "项目登记和当前协作约定相符。", next: "" });
      } catch (error) { checks.push(problem("任务约定", error, "核对原项目、协作计划版本及本次确认。")); }
    }
  } catch (error) { checks.push(problem("模型目录", error, "核对来源、会话和模型后重新预检。")); }
  const report = observeDispatch({ database, observedAt: new Date().toISOString(), checks, projectId, capabilityId,
    terms: { taskId, workspace, sessionId, execution, scope: scope.scope, commands, contractHash: validated?.contractHash },
    project: workspace ? { workspace, isolation, checks: commands, ...scope.scope } : undefined,
    client: { clientTools: input.clientTools, requiredTools: {
      workbuddy_send_task: [contract ? "contract" : "model", "workspace", "preflightFingerprint",
        ...(execution?.executorId === "dsh" || sessionId ? ["sessionId"] : []),
        ...(["scope", "taskId", "acceptanceCommands"] as const).filter(key => input[key] !== undefined)],
      ...(execution?.executorId === "dsh" ? { workbuddy_list_dsh_sessions: ["workspace"] } : { workbuddy_list_models: [] }),
    } },
  });
  return { ok: true, ...report, preflightFingerprint: report.ready ? digest(report.binding) : null };
}
