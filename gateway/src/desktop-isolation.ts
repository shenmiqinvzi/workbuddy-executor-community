import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { AdmissionError } from "./collaboration.js";
import { ConfirmationLedger } from "./desktop-confirmation.js";
import { desktopExact, desktopWorkspace, type DesktopDispatchSession } from "./desktop-dispatch.js";
import { checkDatabase } from "./desktop-worktrees.js";
import { desktopProjectId } from "./desktop-projects.js";
import { DshClient } from "./dsh-client.js";
import { TaskStore } from "./task-store.js";
import { digest, refuse, repository } from "./worktree-git.js";

type Selection = { workspace: string; projectId?: string; catalogId: string; modelKey: string };
type Pending = Selection & { taskId: string; repoDigest: string; dbIdentity: string };
type Dispatch = Pick<DesktopDispatchSession, "catalog" | "bindIsolation">;

function selectedRepository(directory: string) {
  const root = desktopWorkspace(directory).realPath;
  if (!fs.existsSync(path.join(root, ".git")))
    refuse("WORKTREE_ROOT", "请选择可信 Git 项目的顶层目录。需要直接修改时，请自行切换模式。");
  try { return repository(root); }
  catch (error) {
    if (error instanceof AdmissionError && error.code === "WORKTREE_IDENTITY") throw error;
    refuse("WORKTREE_ROOT", "无法读取 Git 基线。请检查 Git 和目录权限，确保项目已有至少一次提交。");
  }
}

// Creation is separate from dispatch. No file checkout, session or model
// preparation takes place just because someone selected the isolated mode.
export class DesktopIsolationSession {
  private readonly pending = new Map<string, Pending>();
  private readonly confirmations = new ConfirmationLedger();
  constructor(private readonly config: Config, private readonly dispatch: Dispatch,
    private readonly client: Pick<DshClient,"create" | "session"> = new DshClient(
      process.env.WORKBUDDY_DSH_REGISTRY_DIR, process.env.WORKBUDDY_DSH_HOST_ID)) {}

  private async choice(input: Selection) {
    const catalog = await this.dispatch.catalog();
    if (!catalog.dispatchEnabled) refuse("DISPATCH_NOT_ENABLED", "当前安装只能查看隔离修改。");
    if (input.projectId !== undefined && (!catalog.projects?.some(item => item.projectId === input.projectId && item.realPath === input.workspace) ||
        desktopProjectId(desktopWorkspace(input.workspace)) !== input.projectId))
      refuse("PROJECT_IDENTITY_CHANGED", "项目登记或目录身份已变化，请重新选择项目后再创建隔离目录。");
    const model = catalog.models.find(item => item.key === input.modelKey);
    if (catalog.catalogId !== input.catalogId || !model)
      refuse("QUOTE_CHANGED", "来源、模型、项目或费率已改变，请刷新后重新核对。");
    if (model.blockedReason) refuse("MODEL_POLICY_BLOCKED", model.blockedReason);
    return model;
  }

  async review(input: unknown) {
    const registered = typeof input === "object" && input !== null && Object.hasOwn(input, "projectId");
    desktopExact(input, ["workspace", "catalogId", "modelKey", ...(registered ? ["projectId"] : [])]);
    if (registered && (typeof input.projectId !== "string" || !/^project-[a-f0-9]{32}$/.test(input.projectId)))
      refuse("INVALID_REQUEST", "请重新选择已登记的项目。");
    const selected = registered ? { projectId: input.projectId as string } : {};
    const { workspace, catalogId, modelKey } = input;
    if (typeof workspace !== "string" || typeof catalogId !== "string" || typeof modelKey !== "string")
      refuse("INVALID_REQUEST", "请选择原项目和本次任务的执行模型。");
    const dbIdentity = checkDatabase(this.config);
    const repo = selectedRepository(workspace);
    const model = await this.choice({ workspace, catalogId, modelKey, ...selected });
    const { executorId, connectionId, providerId, modelId, reasoningEffort } = model.execution;
    const taskId = "desktop-" + randomUUID();
    const pending = { ...selected, taskId, catalogId, modelKey, workspace: repo.root, repoDigest: digest(repo), dbIdentity };
    const confirmation = this.confirmations.issue({ action: "isolate", subject: taskId, taskId, revision: catalogId, digest: digest(pending) });
    if (this.pending.size >= 32) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(confirmation.confirmationId, pending);
    const rate = model.pricingVerified && model.credits !== null ? "观察费率 " + model.credits : "费用未知，可能计费";
    const text = ["从当前提交创建独立的 Git 工作树", "原项目　" + repo.root, "基线　" + repo.base,
      "未提交的修改、本地依赖和忽略文件不会自动复制。两个目录共享 Git 元数据，仅限可信项目。",
      "执行器与来源　" + [executorId, connectionId, providerId].join(" / "),
      "模型　" + modelId + "　推理档位　" + (reasoningEffort ?? "未提供"), rate,
      executorId === "dsh" ? "同时为此目录创建独立的 DSH 空会话，不复用其他项目会话。" : "",
      "本次不会派工。确认任务约定后才能执行。离开草稿后可从「待处理 → 隔离修改」找回目录。",
    ].filter(Boolean).join("\n");
    return { confirmation, text };
  }

  async commit(input: unknown) {
    desktopExact(input, ["confirmationId"]);
    const id = input.confirmationId;
    const pending = typeof id === "string" && this.pending.get(id);
    if (!pending || typeof id !== "string") refuse("CONFIRMATION_REQUIRED", "请重新核对原项目并在桌面窗口确认。");
    const { taskId, dbIdentity, workspace: source, repoDigest } = pending;
    const ticket = this.confirmations.claim(id, { action: "isolate", subject: taskId, digest: digest(pending), required: true })!;
    this.pending.delete(id);
    this.confirmations.consume(taskId);
    const model = await this.choice(pending);
    const age = Date.now() - Date.parse(ticket.issuedAt);
    if (age < 0 || age >= 300_000 || checkDatabase(this.config) !== dbIdentity)
      refuse("WORKTREE_STALE", "确认已过期或任务库已变化，请重新核对。");
    const store = new TaskStore(this.config.dbFile);
    try {
      let tree;
      try { tree = store.worktrees.prepare(taskId, source, repoDigest); }
      catch (error) {
        const code = (error as { code?:string }).code;
        if (code === "WORKTREE_BUSY") refuse(code, "这个项目还有待处理的工作树，请先打开「待处理 → 隔离修改」核对并处理。");
        if (code === "WORKTREE_STALE") throw error;
        const hint = code === "WORKTREE_PATH" ? "请检查子模块、链接或不明确的文件路径。"
          : code === "WORKTREE_LIMIT" ? "项目文件数量或大小超出隔离上限。"
          : "请检查 Git、目录权限和磁盘空间。";
        refuse("WORKTREE_CREATE_FAILED", hint + " 未派工。请先在「隔离修改」核对是否留下目录。");
      }
      const { workspace, base } = tree;
      if (!base || tree.stage !== "open") refuse("WORKTREE_STALE", "目录状态已变化，请查看隔离修改。");
      let sessionId: string | null = null;
      if (model.execution.executorId === "dsh") {
        const hostId = model.execution.connectionId;
        try {
          const created = await this.client.create({ hostId, workspace, title: "隔离任务 " + taskId });
          if (!created.sessionId) throw Error();
          const live = await this.client.session({ hostId, sessionId: created.sessionId });
          if (live.sessionId !== created.sessionId || live.attached !== true || live.busy !== false ||
              (live as {running?:boolean}).running === true || !live.workspace ||
              fs.realpathSync.native(live.workspace) !== workspace) throw Error();
          sessionId = live.sessionId;
        } catch {
          refuse("SESSION_REQUIRED", "隔离目录已创建，但无法确认 DSH 会话空闲且属于此目录。未派工，请检查连接并从「隔离修改」核对目录。");
        }
      }
      store.worktrees.assertWorkspace(taskId, workspace);
      const binding = { taskId, source, workspace, base, sessionId };
      this.dispatch.bindIsolation({ ...binding, modelKey: pending.modelKey });
      return binding;
    } finally { store.close(); }
  }
}
