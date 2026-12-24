/**
 * Local read-only HTTP adapter (`/workbench/v1`), task stage-2 plus quota-1.
 *
 * Contract source: docs/INTERFACE_CONTRACT.md section 1; stage scope fixed by
 * the 2026-10-23 development handoff, task T1.
 *
 * What this adapter serves:
 *   - GET /workbench/v1/health       — stored service facts, no dispatch.
 *   - GET /workbench/v1/tasks        — stable createdAt+taskId cursor list.
 *   - GET /workbench/v1/tasks/:taskId — one stage view snapshot.
 *
 * What this adapter deliberately does not serve:
 *   - Task events use the T2 persistent cross-attempt cursor. Resource quota
 *     reads use a separate versioned cache populated only by its collector.
 *   - No POST /tasks, rework, cancel, reviews or accept: write entries depend
 *     on later-stage idempotency, exclusivity and evidence binding; any
 *     non-GET method on a known path answers 405.
 *   - No /workspaces or /tasks/:taskId/export yet: they open per real
 *     registration/artifact sources, item by item, and currently answer 501.
 *
 * Everything here is transport only: the business facts and read rules stay
 * in TaskApplicationService (which stays snapshot-only), and no path in this
 * file syncs, dispatches, migrates, triggers a model request or writes to the
 * task store or the run directories.
 *
 * Access boundary (all checked before any handler runs):
 *   - Loopback addresses only: 127.0.0.1 / ::1 / ::ffff:127.0.0.1.
 *   - Host header must be a loopback host (any port, optional bracket form);
 *     a DNS name pointing at loopback is still rejected because the browser
 *     would expose this server to whatever resolves that name.
 *   - Cross-origin browser reads are refused: Origin present and not a
 *     loopback-web-origin (http/https + loopback host) answers 403.
 *   - Content-Type of a request is never parsed: no request body is read on
 *     any path in this stage.
 *
 * Error envelope follows the contract: {error:{code,message,retryable,
 * taskId,attemptId,operationId},view:null}. Messages carry no path, no
 * stored record content and no database text.
 */

import http from "node:http";
import { serveWorkbenchAsset } from "./workbench-assets.js";
import { readEmbedConfig, type EmbedConfig } from "./embed-panel.js";
import type { AddressInfo } from "node:net";
import { TaskApplicationService } from "./task-application-service.js";
import { STAGE_TASK_VIEW_SCHEMA_VERSION, STAGE_TASK_VIEW_UNAVAILABLE, type StageTaskView } from "./task-view-stage.js";
import type { StageListItem } from "./task-application-service.js";
import { handleStatisticsRequest } from "./statistics-http.js";
import type { StatisticsSources } from "./statistics-service.js";
import { handleProductivityRequest } from "./productivity-service.js";
import type { ProductivitySources } from "./productivity-service.js";
import { AUTOMATION_PATH, handleAutomationRequest } from "./automation-http.js";
import type { AutomationService } from "./automation.js";

/** Default local port for the workbench HTTP surface (contract section 1). */
export const WORKBENCH_DEFAULT_PORT = 18493;

/** Configurable, so tests can bind an ephemeral port; default is the contract port. */
export function workbenchPortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WORKBUDDY_WORKBENCH_PORT?.trim();
  if (!raw) return WORKBENCH_DEFAULT_PORT;
  // The value must be a complete decimal integer: parseInt alone would accept
  // "18493junk" or "18493.5" as 18493, silently starting on a port the
  // operator did not configure. Whitespace was already trimmed above.
  if (!/^\d+$/.test(raw)) {
    throw new Error("WORKBUDDY_WORKBENCH_PORT must be a decimal integer between 1 and 65535.");
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("WORKBUDDY_WORKBENCH_PORT must be a decimal integer between 1 and 65535.");
  }
  return value;
}

/**
 * Build the health body from real facts only.
 *
 * ready is true exactly when the shared service opened its store (the
 * composition root calls this only after constructing it); capabilities stay
 * false until independently verified, per the contract. No field here
 * claims that a model or the native app is reachable.
 */
export function workbenchHealth(input: { runtime: { release: string; packageVersion: string; startedAt: string } }): WorkbenchHealth {  return {
    schemaVersion: STAGE_TASK_VIEW_SCHEMA_VERSION,
    ready: true,
    runtime: input.runtime,
    // The shared-gateway capacity is 1 per the contract; the occupant id
    // needs the persistent exclusive lease machinery (T4) and stays null
    // rather than guessed.
    capacity: { limit: 1, occupiedByTaskId: null },
    modelPolicy: {
      nativeModelBound: false,
      note: "Model binding verification arrives with real dispatch wiring (T3); no model readiness is claimed here.",
    },
    capabilities: {
      nativePermissionResponse: false,
      nativeSessionNavigation: false,
      readOnlyHttp: true,
      taskEventsHttp: true,
    },
    unavailable: [...STAGE_TASK_VIEW_UNAVAILABLE],
  };
}

/**
 * Health for a process that started but could not open its stores.
 *
 * The point of answering at all is that the shell (and the operator) get a
 * reason instead of a blank page: ready is false, the reason is named, and the
 * readiness route — which needs no store — still answers in full. Nothing here
 * claims a count of tasks, and no route reads a database that was never opened.
 */
export function workbenchDegradedHealth(input: {
  runtime: { release: string; packageVersion: string; startedAt: string };
  degraded: { code: string; reason: string };
}): WorkbenchHealth {
  return {
    schemaVersion: STAGE_TASK_VIEW_SCHEMA_VERSION,
    ready: false,
    runtime: input.runtime,
    capacity: { limit: 1, occupiedByTaskId: null },
    modelPolicy: {
      nativeModelBound: false,
      note: "No model readiness is claimed: this process never opened its stores.",
    },
    capabilities: {
      nativePermissionResponse: false,
      nativeSessionNavigation: false,
      readOnlyHttp: true,
      taskEventsHttp: false,
    },
    unavailable: [...STAGE_TASK_VIEW_UNAVAILABLE],
    degraded: input.degraded,
  };
}

/** The health body. ready means "this process opened its stores", nothing more. */
export interface WorkbenchHealth {
  schemaVersion: typeof STAGE_TASK_VIEW_SCHEMA_VERSION;
  ready: boolean;
  runtime: { release: string; packageVersion: string; startedAt: string };
  capacity: { limit: 1; occupiedByTaskId: string | null };
  modelPolicy: {
    /** Always false in this stage: no verified native model binding exists. */
    nativeModelBound: false;
    note: string;
  };
  capabilities: {
    /** Contract section 1: false until verified; this stage cannot verify them. */
    nativePermissionResponse: false;
    nativeSessionNavigation: false;
    /** Stage surface facts: T2 opens the read-only event stream. */
    readOnlyHttp: boolean;
    /** False when this process could not open its store: no event stream exists. */
    taskEventsHttp: boolean;
  };
  unavailable: typeof STAGE_TASK_VIEW_UNAVAILABLE;
  /**
   * Present only when this process started without opening its stores. Absent on
   * a healthy process, so a client can tell "no store" from "empty store".
   */
  degraded?: { code: string; reason: string };
}

interface WorkbenchAdapterOptions {
  /** The shared application service; the adapter holds no second store. */
  service: TaskApplicationService;
  /** Health facts supplied by the composition root, not discovered here. */
  health: (service: TaskApplicationService) => WorkbenchHealth;
  /** Loopback enforced by default; tests may pass their own predicate. */
  requestAllowed?: (remoteAddress: string | undefined, host: string | undefined, origin: string | undefined) => boolean;
  /** Embedded-panel settings; read from the environment when omitted. */
  embed?: EmbedConfig;
  /**
   * Read-only statistics surface. When absent, no statistics route exists and
   * every other route keeps its current behaviour.
   */
  statistics?: StatisticsSources;
  /**
   * Read-only productivity surface: saved template catalog/detail, the
   * notification snapshot and the delivery-export preview. Absent means the
   * routes do not exist; their write counterparts are desktop commands only.
   */
  productivity?: ProductivitySources;
  /**
   * Read-only automation surface: the saved dispatch policy, its revisions, the
   * recorded automatic decisions and the audit trail. Absent means the routes do
   * not exist. Every mutation (save, revise, revoke, dispatch) is a trusted local
   * CLI operation, so this surface has no write verb by construction.
   */
  automation?: AutomationService;
  masterTasks?: { list: () => unknown };
  stagePlans?: { list: () => unknown; get: (id: string, revision?: number) => unknown; detail?: (id: string, revision?: number) => unknown };
  /**
   * Read-only runtime readiness. Each GET observes the live process, the runs
   * directory and the desktop shell again; it prepares no model, opens no
   * session and writes no configuration. Absent means the route does not exist.
   */
  readiness?: { observe: () => Promise<unknown> };
  /**
   * Read-only source evidence: what the collectors' last polls of the fixed
   * loopback endpoints actually saw. Absent means the route does not exist, and a
   * GET here never starts a poll or opens a connection.
   */
  sourceEvidence?: { observe: () => unknown };
  /**
   * Set when this process could not open its stores. Health, embed and readiness
   * still answer 鈥?they need no database 鈥?and every other route answers 503 with
   * this reason instead of pretending to read an unopened store.
   */
  degraded?: { code: string; reason: string };
}

/**
 * The readiness read: five separate answers (tool, native bridge, project
 * session, deployed code, desktop page) instead of one "is it working?".
 */
const READINESS_PATH = "/workbench/v1/readiness";

/** One {code,message} pair per failure shape, kept stable. */
function errorBody(code: string, message: string, options: { taskId?: string } = {}) {
  return {
    error: { code, message, retryable: false, taskId: options.taskId ?? null, attemptId: null, operationId: null },
    view: null,
  };
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  // Strip a trailing :port (IPv6 hosts arrive bracketed). "localhost" is a
  // name, not a loopback literal: a DNS entry could resolve elsewhere, so it
  // is rejected here exactly like any other name.
  const bare = host.startsWith("[")
    ? host.slice(1, host.includes("]") ? host.indexOf("]") : undefined)
    : host.replace(/:\d+$/, "");
  return bare === "127.0.0.1" || bare === "::1";
}

function isLoopbackWebOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Same-origin GET / non-browser fetches send no Origin.
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "127.0.0.1" || url.hostname === "::1");
  } catch {
    return false;
  }
}

function isLoopbackRemote(address: string | undefined): boolean {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function defaultRequestAllowed(remoteAddress: string | undefined, host: string | undefined, origin: string | undefined): boolean {
  return isLoopbackRemote(remoteAddress) && isLoopbackHostHeader(host) && isLoopbackWebOrigin(origin);
}

/** Path shape shared by list and detail parsing. */
const TASKS_PREFIX = "/workbench/v1/tasks";
const HEALTH_PATH = "/workbench/v1/health";
const EMBED_PATH = "/workbench/v1/embed";

/** Parse {limit, afterTaskId} from the list query string. */
export function parseListQuery(query: string): { ok: true; limit: number; afterTaskId?: string } | { ok: false; code: string; message: string } {
  const params = new URLSearchParams(query);
  const rawLimit = params.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    if (!/^\d{1,4}$/.test(rawLimit)) return { ok: false, code: "INVALID_LIMIT", message: "limit must be a non-negative integer." };
    limit = Number.parseInt(rawLimit, 10);
    if (limit < 1) return { ok: false, code: "INVALID_LIMIT", message: "limit must be at least 1." };
    if (limit > 100) return { ok: false, code: "INVALID_LIMIT", message: "limit must be at most 100." };
  }
  const rawAfter = params.get("afterTaskId");
  if (rawAfter !== null) {
    if (rawAfter.length === 0 || rawAfter.length > 200) return { ok: false, code: "INVALID_CURSOR", message: "afterTaskId must be 1-200 characters." };
    return { ok: true, limit, afterTaskId: rawAfter };
  }
  return { ok: true, limit };
}

/** The stage list body (contract: {tasks, nextAfterTaskId}). */
export interface StageListBody {
  schemaVersion: typeof STAGE_TASK_VIEW_SCHEMA_VERSION;
  unavailable: typeof STAGE_TASK_VIEW_UNAVAILABLE;
  /**
   * One entry per listed task. A read failure for one task keeps that entry
   * as {ok:false, taskId, code, field, message}; it never becomes an empty
   * view, a masked failure or an empty page.
   */
  tasks: StageListItem[];
  nextAfterTaskId: string | null;
}

/** Map HTTP status codes for the named stage failure codes. */
function statusForStageFailure(code: string): number {
  switch (code) {
    case "task_not_found":
      return 404;
    case "invalid_task_id":
    case "invalid_cursor":
    case "evidence_stale":
    case "state_corrupt":
    case "cancel_corrupt":
      return 400;
    case "state_unreadable":
    case "cancel_unreadable":
    case "store_unavailable":
    case "review_unavailable":
    case "contract_integrity":
    case "read_conflict":
      return 503;
    default:
      return 500;
  }
}
export class WorkbenchHttpServer {
  private readonly server: http.Server;
  private readonly allowed: NonNullable<WorkbenchAdapterOptions["requestAllowed"]>;
  private readonly embed: EmbedConfig;

  constructor(private readonly options: WorkbenchAdapterOptions) {
    this.allowed = options.requestAllowed ?? defaultRequestAllowed;
    this.embed = options.embed ?? readEmbedConfig();
    this.server = http.createServer((request, response) => { void this.handle(request, response); });
    // A read server must not hang on dead clients; the default agent timeout
    // is irrelevant here because no upstream connection exists.
    this.server.requestTimeout = 10_000;
    this.server.headersTimeout = 10_000;
  }

  /** Bind to loopback only. Resolves with the actual bound port. */
  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => { this.server.off("listening", onListening); reject(error); };
      const onListening = () => {
        this.server.off("error", onError);
        const address = this.server.address() as AddressInfo;
        resolve(address.port);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, "127.0.0.1");
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close(error => (error ? reject(error) : resolve()));
    });
  }

  private send(response: http.ServerResponse, status: number, body: unknown): void {
    if (response.headersSent) { response.end(); return; }
    const payload = JSON.stringify(body, null, 2);
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(payload);
  }

  private refuse(response: http.ServerResponse, status: number, code: string, message: string, taskId?: string): void {
    this.send(response, status, errorBody(code, message, { taskId }));
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const host = request.headers.host;
      const origin = request.headers.origin;
      if (!this.allowed(request.socket.remoteAddress, typeof host === "string" ? host : undefined, typeof origin === "string" ? origin : undefined)) {
        this.refuse(response, 403, "FORBIDDEN", "This endpoint serves local loopback clients only.");
        return;
      }
      const method = (request.method ?? "").toUpperCase();
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      if (method !== "GET" && method !== "HEAD") {
        // Known read-shaped contract paths answer 405 with the methods that
        // would be legal; POST write entries (tasks submit, rework, cancel,
        // reviews, accept) are not opened in this stage at all.
        const isKnownPath = pathname === "/workbench/v1/master-tasks" || pathname === "/workbench/v1/stage-plans" || pathname === HEALTH_PATH
          || pathname === EMBED_PATH
          || pathname.startsWith("/workbench/v1/panel/")
          || pathname === "/workbench" || pathname.startsWith("/workbench/") && !pathname.startsWith("/workbench/v1/")
          || pathname === "/workbench/v1/resources/quotas"
          || pathname === "/workbench/v1/resources/credit-balances"
          || pathname === "/workbench/v1/resources/capacity"
        || pathname === "/workbench/v1/resources/routing"
          || pathname === "/workbench/v1/resources/source-evidence"
          || pathname === "/workbench/v1/resources/plan-reference"
          || pathname === TASKS_PREFIX
          || pathname === "/workbench/v1/statistics"
          || pathname.startsWith("/workbench/v1/statistics/")
          || pathname === "/workbench/v1/templates"
          || pathname.startsWith("/workbench/v1/templates/")
          || pathname === "/workbench/v1/notifications"
          || pathname.startsWith("/workbench/v1/export-preview/")
          || pathname === AUTOMATION_PATH
          || pathname.startsWith(`${AUTOMATION_PATH}/`)
          || pathname === READINESS_PATH
          || /^\/workbench\/v1\/tasks\/[^/]+(\/(rework|cancel|reviews|accept|events|export))?$/.test(pathname);
        if (isKnownPath) {
          response.setHeader("allow", "GET, HEAD");
          this.refuse(response, 405, "METHOD_NOT_ALLOWED", "Only read (GET) access is available in this stage.");
          return;
        }
        this.refuse(response, 404, "NOT_FOUND", "No such endpoint.");
        return;
      }
      if (pathname === "/workbench/v1/stage-plans" && this.options.stagePlans) {
        try {
          const query = url.searchParams, id = query.get("id"), version = query.get("revision");
          if ([...query.keys()].some(key => !["id","revision"].includes(key) || query.getAll(key).length !== 1) ||
              (id !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) ||
              (version !== null && (!id || !/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))))) {
            this.refuse(response,400,"STAGE_QUERY","Invalid plan identifier or revision.");
          } else if (id === null) {
            this.send(response,200,{plans:this.options.stagePlans.list()});
          } else {
            const revision = version === null ? undefined : Number(version);
            const plans = this.options.stagePlans;
            const detail = plans.detail ? plans.detail(id,revision) : {plan:plans.get(id,revision)};
            if (detail && typeof detail === "object" && "plan" in detail && detail.plan) this.send(response,200,detail);
            else this.refuse(response,404,"STAGE_NOT_FOUND","No such plan or revision.");
          }
        } catch { this.refuse(response,503,"STAGE_STORE_UNAVAILABLE","Could not read the stage plan store."); }
        return;
      }
      if (pathname === "/workbench/v1/master-tasks" && this.options.masterTasks) {
        try { this.send(response, 200, { masterTasks: this.options.masterTasks.list() }); }
        catch { this.refuse(response, 503, "MASTER_TASKS_UNAVAILABLE", "The master task store could not be read."); }
        return;
      }
      if (pathname === "/workbench/desktop/capabilities") {
        this.send(response, 200, { ok: true, value: { available: false, confirmation: "native_required" } }); return;
      }
      if (pathname === EMBED_PATH) {
        // The page asks once at boot; an installer who configured nothing gets
        // a null panel and the workbench simply shows no extra view.
        this.send(response, 200, { ok: true, value: { panel: this.embed.panel } }); return;
      }
      if (serveWorkbenchAsset(pathname, response, this.embed.origins)) return;
      if (this.options.statistics) {
        // The statistics handler answers only its own prefix and returns null
        // for everything else, so this cannot capture another route.
        const statistics = handleStatisticsRequest(this.options.statistics, pathname, url.search);
        if (statistics) { this.send(response, statistics.status, statistics.body); return; }
      }
      if (this.options.productivity) {
        // Same contract: templates, the notification snapshot and the export
        // preview are reads. Every write lives behind a desktop command.
        const productivity = handleProductivityRequest(this.options.productivity, pathname, url.search);
        if (productivity) { this.send(response, productivity.status, productivity.body); return; }
      }
      if (this.options.automation) {
        // The policy, its revisions, the recorded decisions and the audit trail
        // are reads too. Nothing on this prefix writes, and the handler answers
        // null outside its own prefix, so it cannot capture another route.
        const automation = handleAutomationRequest(this.options.automation, pathname, url.search);
        if (automation) { this.send(response, automation.status, automation.body); return; }
      }
      if (pathname === READINESS_PATH && this.options.readiness) {
        if ([...url.searchParams.keys()].length) {
          this.refuse(response, 400, "INVALID_READINESS_QUERY", "The readiness report takes no query parameters.");
          return;
        }
        try {
          this.send(response, 200, { ok: true, value: await this.options.readiness.observe() });
        } catch {
          // A failed observation is not a partial success: no layer is reported
          // as ready and the caller sees an explicit 503 instead of a stale copy.
          this.refuse(response, 503, "READINESS_UNAVAILABLE", "The readiness report could not be observed; no layer is reported as ready.");
        }
        return;
      }
      if (this.options.degraded && pathname !== HEALTH_PATH) {
        // Health (answered below with ready:false), the embed settings and the
        // readiness report need no store and have already been served or are
        // still allowed. Everything past here would read one that never opened.
        this.refuse(response, 503, "SURFACE_DEGRADED", this.options.degraded.reason);
        return;
      }
      if (pathname.startsWith("/workbench/v1/panel/scenarios/")) {
        const id = /^\/workbench\/v1\/panel\/scenarios\/([a-f0-9]{64})$/.exec(pathname)?.[1];
        const taskId = url.searchParams.get("taskId");
        if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin") {
          this.refuse(response,403,"FORBIDDEN","Images are available only from this workbench."); return;
        }
        if (!id || !taskId || taskId.length > 200 || /[\u0000-\u001f]/.test(taskId) || url.searchParams.size !== 1) {
          this.refuse(response,400,"INVALID_SCENARIO","Invalid scenario reference."); return;
        }
        try {
          const data = this.options.service.readScenarioPng(taskId,id);
          if (data) {
            response.writeHead(200,{"content-type":"image/png","content-length":data.length,
              "cache-control":"no-store","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'",
              "cross-origin-resource-policy":"same-origin","referrer-policy":"no-referrer"});
            response.end(method === "HEAD" ? undefined : data); return;
          }
        } catch { /* Do not disclose local paths, task state or validation details. */ }
        this.refuse(response,404,"SCENARIO_UNAVAILABLE","Refresh the original check and verify its evidence."); return;
      }
      const trees = /^\/workbench\/v1\/panel\/worktrees(?:\/([^/]+))?$/.exec(pathname);
      if (trees) {
        // A dot segment is removed by the URL parser, even as %2E. Only
        // these two literal MCP identifiers need a non-path representation.
        let taskId: string | undefined;
        if (!trees[1] && (url.search === "?taskId=." || url.search === "?taskId=..")) {
          taskId = url.searchParams.get("taskId")!;
        } else if (url.search) {
          this.refuse(response, 400, "INVALID_WORKTREE_QUERY", "Use the worktree path or a single literal dot-only task ID."); return;
        }
        if (trees[1]) {
          try { taskId = decodeURIComponent(trees[1]); } catch { /* rejected below */ }
          if (!taskId || taskId.length > 200 || /[\u0000-\u001f]/.test(taskId)) {
            this.refuse(response, 400, "INVALID_TASK_ID", "Use a valid task identifier."); return;
          }
        }
        try {
          const value = taskId ? this.options.service.readPanelWorktree(taskId) : this.options.service.listPanelWorktrees();
          this.send(response, 200, { ok: true, readOnly: true, value });
        } catch (error) {
          const candidate = (error as { code?: unknown })?.code;
          const code = typeof candidate === "string" && /^(WORKTREE_[A-Z_]+|READ_CONFLICT)$/.test(candidate)
            ? candidate : taskId ? "WORKTREE_PREVIEW_UNAVAILABLE" : "WORKTREE_STORAGE_UNAVAILABLE";
          this.refuse(response, code === "WORKTREE_UNKNOWN" ? 404 : 503, code, "Unable to read the isolated changes. Check the task database and original directories, then refresh.");
        }
        return;
      }
      if (pathname === "/workbench/v1/panel/tasks") {
        const parsed = parseListQuery(url.search);
        if (!parsed.ok) { this.refuse(response, 400, parsed.code, parsed.message); return; }
        const result = url.searchParams.get("recent") === "1" && !parsed.afterTaskId
          ? this.options.service.listRecentPanelTasks(parsed.limit)
          : this.options.service.listPanelTasks({ limit: parsed.limit, afterTaskId: parsed.afterTaskId });
        if (!result.ok) { this.refuse(response, statusForStageFailure(result.code), result.code.toUpperCase(), result.message); return; }
        this.send(response, 200, result); return;
      }
      const panelDetail = /^\/workbench\/v1\/panel\/tasks\/([^/]+)$/.exec(pathname);
      if (panelDetail) {
        let taskId: string;
        try { taskId = decodeURIComponent(panelDetail[1]!); }
        catch { this.refuse(response, 400, "INVALID_TASK_ID", "The encoded task identifier is malformed."); return; }
        const result = this.options.service.readPanelTask(taskId);
        if (!result.ok) { this.refuse(response, statusForStageFailure(result.code), result.code.toUpperCase(), result.message, result.taskId); return; }
        this.send(response, 200, result); return;
      }
      if (pathname === HEALTH_PATH) {
        this.send(response, 200, this.options.health(this.options.service));
        return;
      }
      if (pathname === "/workbench/v1/resources/quotas") {
        const connectionId=url.searchParams.get("connectionId")??undefined;
        const modelId=url.searchParams.get("modelId")??undefined;
        const rawLimit=url.searchParams.get("limit");
        if ((connectionId!==undefined&&(!connectionId||connectionId.length>200)) || (modelId!==undefined&&(!modelId||modelId.length>200)) ||
            (rawLimit!==null&&(!/^\d{1,3}$/.test(rawLimit)||Number(rawLimit)<1||Number(rawLimit)>200)) ||
            [...url.searchParams.keys()].some(key=>!["connectionId","modelId","limit"].includes(key))) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","Use registered connection/model identifiers and a limit from 1 to 200.");return;
        }
        try {this.send(response,200,this.options.service.readQuotaResources({connectionId,modelId,limit:rawLimit===null?undefined:Number(rawLimit)}));}
        catch {this.refuse(response,503,"RESOURCE_STORE_UNAVAILABLE","The saved quota resource view could not be read.");}
        return;
      }
      if (pathname === "/workbench/v1/resources/credit-balances") {
        const connectionId=url.searchParams.get("connectionId")??undefined;
        if ((connectionId!==undefined&&(!connectionId||connectionId.length>200))||[...url.searchParams.keys()].some(key=>key!=="connectionId")) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","Use a registered credit connection identifier.");return;
        }
        try {this.send(response,200,this.options.service.readCreditBalances(connectionId));}
        catch {this.refuse(response,503,"RESOURCE_STORE_UNAVAILABLE","The saved credit balance view could not be read.");}
        return;
      }
      if (pathname === "/workbench/v1/resources/capacity") {
        if ([...url.searchParams.keys()].length) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","The capacity resource takes no query parameters.");return;
        }
        try {this.send(response,200,this.options.service.readCapacity());}
        catch {this.refuse(response,503,"RESOURCE_STORE_UNAVAILABLE","The saved execution capacity could not be read; it is not reported as a free slot.");}
        return;
      }
      if (pathname === "/workbench/v1/resources/routing") {
        if ([...url.searchParams.keys()].length) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","The routing evidence resource takes no query parameters.");return;
        }
        try {this.send(response,200,this.options.service.readRoutingEvidence());}
        catch {this.refuse(response,503,"RESOURCE_STORE_UNAVAILABLE","The routing evidence could not be read; no mapping is reported as verified.");}
        return;
      }
      if (pathname === "/workbench/v1/resources/source-evidence") {
        if ([...url.searchParams.keys()].length) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","The source evidence resource takes no query parameters.");return;
        }
        try {this.send(response,200,this.options.sourceEvidence?.observe() ?? null);}
        catch {this.refuse(response,503,"SOURCE_EVIDENCE_UNAVAILABLE","The source evidence could not be read; no reading is reported as current.");}
        return;
      }
      if (pathname === "/workbench/v1/resources/plan-reference") {
        const allowed = ["executorId", "connectionId", "providerId", "modelId", "reasoningEffort"];
        const value = (name: string) => url.searchParams.get(name) ?? undefined;
        const executorId = value("executorId"), connectionId = value("connectionId"), providerId = value("providerId"), modelId = value("modelId"), reasoningEffort = value("reasoningEffort");
        const bounded = (item: string | undefined, max: number) => item === undefined || (item.length > 0 && item.length <= max);
        if ([...url.searchParams.keys()].some(key => !allowed.includes(key))
          || (executorId !== "workbuddy" && executorId !== "dsh")
          || !bounded(connectionId, 200) || !bounded(providerId, 200) || !bounded(modelId, 200) || !bounded(reasoningEffort, 100)
          || connectionId === undefined || providerId === undefined || modelId === undefined) {
          this.refuse(response,400,"INVALID_RESOURCE_QUERY","Name the exact executor, connection, provider and model of the prepared plan.");return;
        }
        try {
          this.send(response,200,this.options.service.readPlanResourceReference({executorId,connectionId,providerId,modelId,reasoningEffort:reasoningEffort ?? null}));
        } catch {this.refuse(response,503,"RESOURCE_STORE_UNAVAILABLE","The saved resource views could not be read; no link is reported as verified.");}
        return;
      }
      if (pathname === TASKS_PREFIX) {
        const parsed = parseListQuery(url.search);
        if (!parsed.ok) { this.refuse(response, 400, parsed.code, parsed.message); return; }
        const result = this.options.service.listStageViews({ limit: parsed.limit, afterTaskId: parsed.afterTaskId });
        if (!result.ok) {
          // A store failure is a 503, a cursor problem a 400; neither is
          // rewritten into the other.
          this.refuse(response, statusForStageFailure(result.code), result.code.toUpperCase(), result.message);
          return;
        }
        const body: StageListBody = { schemaVersion: result.schemaVersion, unavailable: result.unavailable, tasks: result.tasks, nextAfterTaskId: result.nextAfterTaskId };
        this.send(response, 200, body);
        return;
      }
      const detailMatch = /^\/workbench\/v1\/tasks\/([^/]+)$/.exec(pathname);
      if (detailMatch) {
        const taskId = decodeURIComponent(detailMatch[1]!);
        if (taskId.length === 0 || taskId.length > 200) {
          this.refuse(response, 400, "INVALID_TASK_ID", "The task id must be 1-200 characters.");
          return;
        }
        const result = this.options.service.readStageView(taskId);
        if (!result.ok) {
          this.refuse(response, statusForStageFailure(result.code), result.code.toUpperCase(), result.message, result.taskId || undefined);
          return;
        }
        this.send(response, 200, result.view);
        return;
      }
      // T2 opens the read-only event stream: afterEventId exclusive cursor,
      // limit 1-200 (default 100), ascending eventId, nothing written.
      const eventsMatch = /^\/workbench\/v1\/tasks\/([^/]+)\/events$/.exec(pathname);
      if (eventsMatch) {
        const taskId = decodeURIComponent(eventsMatch[1]!);
        if (taskId.length === 0 || taskId.length > 200) {
          this.refuse(response, 400, "INVALID_TASK_ID", "The task id must be 1-200 characters.");
          return;
        }
        const afterEventIdRaw = url.searchParams.get("afterEventId");
        if (afterEventIdRaw !== null && !/^\d+$/.test(afterEventIdRaw)) {
          this.refuse(response, 400, "INVALID_CURSOR", "afterEventId must be a non-negative integer.");
          return;
        }
        const limitRaw = url.searchParams.get("limit");
        if (limitRaw !== null && !/^\d{1,4}$/.test(limitRaw)) {
          this.refuse(response, 400, "INVALID_CURSOR", "limit must be an integer between 1 and 200.");
          return;
        }
        const afterEventId = afterEventIdRaw === null ? 0 : parseInt(afterEventIdRaw, 10);
        const limit = limitRaw === null ? 100 : parseInt(limitRaw, 10);
        const result = this.options.service.listTaskEvents(taskId, { afterEventId, limit });
        if (!result.ok) {
          const status = result.code === "task_not_found" ? 404
            : result.code === "invalid_task_id" || result.code === "invalid_cursor" ? 400
            : 503;
          this.refuse(response, status, result.code.toUpperCase(), result.message, taskId);
          return;
        }
        this.send(response, 200, { events: result.events, nextEventId: result.nextEventId });
        return;
      }
      if (/^\/workbench\/v1\/tasks\/[^/]+\/export$/.test(pathname)) {
        this.refuse(response, 501, "EXPORT_NOT_IMPLEMENTED", "Export opens per real artifact sources in a later stage.");
        return;
      }
      if (pathname === "/workbench/v1/workspaces") {
        this.refuse(response, 501, "WORKSPACES_NOT_IMPLEMENTED", "Workspace listing opens with real workspace registration binding in a later stage.");
        return;
      }
      this.refuse(response, 404, "NOT_FOUND", "No such endpoint.");
    } catch {
      // Never leak a stack, path or record content into the response.
      this.refuse(response, 500, "INTERNAL_ERROR", "The read-only endpoint failed to produce a response.");
    }
  }
}

/** Re-exported for tests and callers that need the display-state union. */
export type { TaskViewDisplayState } from "./task-view.js";
