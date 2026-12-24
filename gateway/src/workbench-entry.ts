import { masterFile, listMasters } from "./master-tasks.js";
import { workbenchStagePlans } from "./stage-queue-view.js";
/**
 * Composition root for stage-2 task reads and optional quota observations.
 *
 * Run with the built dist: `node dist/workbench-entry.js`.
 *
 * It constructs the same shared service the MCP server builds (config, store,
 * coordinator) and binds the read-only adapter on the loopback port. It
 * starts no native work, dispatch or model request. The optional background
 * quota collector writes only independent resource observations. HTTP GETs
 * read saved task/resource facts and never start collection.
 *
 * P01: this entry also runs the task convergence pump, so a desktop attempt's
 * journal reaches the task record on a timer instead of only when an external
 * workbuddy_get_task / workbuddy_wait_task / workbuddy_get_messages call
 * happens to arrive. The pump calls the same sync seam those reads call; it
 * never dispatches, selects a model, cancels or retries.
 * A process that cannot resolve its configuration — two WorkBuddy data
 * directories on one machine, for example — still binds its port and answers:
 * health says ready:false with the reason, `/workbench/v1/readiness` reports the
 * five layers and the candidate paths, and every data route answers 503 instead
 * of reading a store that was never opened. That is the difference between a
 * shell that shows why it is not working and a shell that shows a blank page.
 */

import { loadConfig, type Config } from "./config.js";
import { TaskStore, type TaskState } from "./task-store.js";
import { TaskCoordinator } from "./coordinator.js";
import { TaskConvergence, convergenceIntervalFromEnv } from "./task-convergence.js";
import { TaskApplicationService } from "./task-application-service.js";
import { WorkBuddyClient } from "./workbuddy-client.js";
import { runtimeVersion } from "./runtime-version.js";
import { runsDirectory } from "./run-journal.js";
import {
  WorkbenchHttpServer,
  workbenchDegradedHealth,
  workbenchHealth,
  workbenchPortFromEnv,
} from "./workbench-http.js";
import { statisticsSources } from "./statistics-http.js";
import { exportStatisticsFrom, openProductivityRuntime, productivityDirectory } from "./productivity-runtime.js";
import { attributeTaskUsageFromLedger } from "./usage-attribution.js";
import { WorkBuddyQuotaCollector } from "./quota-observation.js";
import { WorkBuddyCreditBalanceCollector } from "./credit-balance.js";
import { configuredDshCoordinator } from "./dsh-runtime.js";
import { desktopJournal } from "./desktop-dispatch-runtime.js";
import { observeReadiness } from "./readiness.js";
import { createReadinessProbes } from "./readiness-probes.js";
import { buildSourceEvidenceDocument } from "./resource-source-evidence.js";

const runtime = { release: runtimeVersion.release, packageVersion: runtimeVersion.packageVersion, startedAt: runtimeVersion.startedAt };

function resolveConfig(): { config: Config } | { error: string } {
  try { return { config: loadConfig() }; }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}

/**
 * Stand-in for a service that was never constructed. Every read throws, so a
 * route that forgot the degraded gate fails loudly instead of inventing data;
 * the adapter's gate means no route reaches it in this state.
 */
function unopenedService(): TaskApplicationService {
  return new Proxy({} as TaskApplicationService, {
    get(): never { throw new Error("The store was never opened in this process; no route reads it."); },
  });
}

async function serveDegraded(reason: string): Promise<void> {
  const degraded = { code: "CONFIG_UNRESOLVED", reason };
  const server = new WorkbenchHttpServer({
    service: unopenedService(),
    degraded,
    // The diagnosis needs no store, so the shell still gets the five answers.
    // With an unresolved config the tool process cannot start either, so no
    // probe is injected: the report names this origin and says it did not run one.
    readiness: { observe: () => observeReadiness({ configError: reason, origin: "workbench-entry (degraded)" }) },
    health: () => workbenchDegradedHealth({ runtime, degraded }),
  });
  const port = workbenchPortFromEnv();
  const bound = await server.listen(port);
  console.log(JSON.stringify({ ok: false, event: "workbench_http_degraded", port: bound, code: degraded.code, readOnly: true }));
  const close = () => server.close().then(() => process.exit(0));
  process.once("SIGINT", () => { void close(); });
  process.once("SIGTERM", () => { void close(); });
}

async function serveFull(config: Config): Promise<void> {
  const store = new TaskStore(config.dbFile, runsDirectory(config));
  const client = new WorkBuddyClient(config);
  const coordinator = new TaskCoordinator(config, store, client);
  // The runs directory resolves exactly like the rest of the execution chain:
  // WORKBUDDY_RUNS_DIR when set, otherwise the runs directory next to the task
  // database. An empty fallback here would make the read paths resolve run
  // records against the process working directory and silently misread them.
  // R12: the dispatch journal is read-only evidence for the panel; the journal
  // constructor never creates the file, and reads return null while it is absent.
  const service = new TaskApplicationService(coordinator, config.maxTaskAttempts ?? 3, runsDirectory(config), configuredDshCoordinator(store, runsDirectory(config)), taskId => desktopJournal(config).leaseByTask(taskId));
  // The statistics surface reads the same database file through a read-only
  // handle per request: a ledger that was never written reports "unavailable"
  // instead of creating the table, so a GET cannot migrate anything.
  const statistics = statisticsSources(store, (taskId, attemptIds) =>
    attributeTaskUsageFromLedger({ file: store.file, taskId, attemptIds }));
  // L06: templates and the notification ledger are read from the config directory.
  // This entry never delivers a notification and never writes a template; a GET
  // only reports what the desktop surface saved earlier.
  const productivity = openProductivityRuntime({
    configDir: productivityDirectory(config),
    store,
    statistics: exportStatisticsFrom(statistics),
  });
  // One memoized pair for the whole process: the page polls readiness, and the
  // probe process must not be started per request. It is built here, after the
  // configuration is resolved, so the child inspects *this* instance instead of
  // whatever a parent shell or a .env file would have selected.
  const readinessProbes = createReadinessProbes({ moduleUrl: import.meta.url, config });
  // P01: a desktop attempt must converge without an external wait/get. The pump
  // calls the same sync seam a reader would call, on a timer, for in-flight
  // attempts only. It never dispatches, selects a model, cancels or retries.
  const convergence = new TaskConvergence(
    async (taskId) => { await coordinator.sync(taskId); },
    ({ states, limit }) => store.listConvergenceCandidates(states as TaskState[], limit),
    { intervalMs: convergenceIntervalFromEnv() },
  );
  // Declared before the server so the evidence route can read whichever
  // collectors the environment later creates; both stay undefined when no source
  // is configured, and the route says so instead of inventing a reading.
  let quota: WorkBuddyQuotaCollector | undefined;
  let credit: WorkBuddyCreditBalanceCollector | undefined;
  const server = new WorkbenchHttpServer({
    service,
    masterTasks: { list: () => listMasters(masterFile(config.dbFile)) },
    stagePlans: workbenchStagePlans(store,runsDirectory(config),config.maxTaskAttempts ?? 3),
    statistics,
    productivity: productivity.sources,
    // L07: the saved automation policy, its revisions, recorded decisions and the
    // audit trail are readable here. Nothing on this surface writes: the policy and
    // dispatch seam is scripts/automation.mjs, and this entry starts unarmed.
    automation: service.automation,
    // A01: the same five-layer diagnosis scripts/readiness.mjs prints, observed
    // again per request. It reads the running process, the runs directory and the
    // desktop shell's pipe; it prepares no model and writes no configuration.
    // The tool and native layers are answered by a short-lived MCP process that
    // calls workbuddy_health; the answer is memoized for a few seconds so the
    // page polling this route does not spawn a process per request.
    readiness: { observe: () => observeReadiness({ config, origin: "workbench-entry", probes: readinessProbes }) },
    // C01: the capability statement is checked against the last payload each
    // collector actually read. Nothing here polls: a reader that arrives before the
    // first poll is told there is no evidence yet, endpoint by endpoint.
    sourceEvidence: {
      observe: () => buildSourceEvidenceDocument({
        now: new Date(),
        collectors: [
          quota
            ? { connectionId: quota.connectionId, endpoint: "usage_remaining" as const, status: quota.evidence ? "ready" as const : "unknown" as const, evidence: quota.evidence, reason: quota.evidence ? null : "no poll has finished in this process yet" }
            : { connectionId: "quota-source", endpoint: "usage_remaining" as const, status: "unknown" as const, evidence: null, reason: "no usage source is configured for this process" },
          credit
            ? { connectionId: credit.connectionId, endpoint: "balance_summary" as const, status: "unknown" as const, evidence: null, reason: "the balance collector keeps no payload-level evidence yet; its snapshot is the only record" }
            : { connectionId: "credit-source", endpoint: "balance_summary" as const, status: "unknown" as const, evidence: null, reason: "no credit source is configured for this process" },
          { connectionId: "models", endpoint: "models" as const, status: "unknown" as const, evidence: null, reason: "the model list is read by the admission-time rate verifier, not by a collector in this process" },
        ],
      }),
    },
    health: () => workbenchHealth({ runtime }),
  });

  const port = workbenchPortFromEnv();
  try {
    if (process.env.WORKBUDDY_QUOTA_SOURCE_URL) {
      try {
        quota = new WorkBuddyQuotaCollector(store.quotas, {
          id: process.env.WORKBUDDY_QUOTA_SOURCE_ID ?? "workbuddy2api-local",
          baseUrl: process.env.WORKBUDDY_QUOTA_SOURCE_URL,
          apiKey: process.env.WORKBUDDY_QUOTA_API_KEY ?? "",
          panelToken: process.env.WORKBUDDY_QUOTA_PANEL_TOKEN,
        });
      } catch {
        try { store.quotas.configurationError(process.env.WORKBUDDY_QUOTA_SOURCE_ID ?? "workbuddy2api-local"); } catch { /* optional source bookkeeping cannot prevent task reads */ }
        console.error(JSON.stringify({ event: "quota_source_configuration_invalid", message: "Quota observation is unavailable; task reads remain available. No source credentials are included." }));
      }
    }
    if (process.env.WORKBUDDY_CREDIT_SOURCE_URL) {
      try {
        credit = new WorkBuddyCreditBalanceCollector(store.creditBalances, {
          id: process.env.WORKBUDDY_CREDIT_SOURCE_ID ?? "workbuddy2api-credit",
          baseUrl: process.env.WORKBUDDY_CREDIT_SOURCE_URL,
          apiKey: process.env.WORKBUDDY_CREDIT_API_KEY ?? "",
        });
      } catch {
        try { store.creditBalances.configurationError(process.env.WORKBUDDY_CREDIT_SOURCE_ID ?? "workbuddy2api-credit"); } catch { /* optional source bookkeeping cannot prevent task reads */ }
        console.error(JSON.stringify({ event: "credit_source_configuration_invalid", message: "Credit observations are unavailable; task reads remain available." }));
      }
    }
    const bound = await server.listen(port);
    quota?.start();
    credit?.start();
    convergence.start();
    console.log(JSON.stringify({ ok: true, event: "workbench_http_listening", port: bound, backend: config.backend, readOnly: true, convergence: convergenceIntervalFromEnv() > 0 }));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, event: "workbench_http_bind_failed", message: error instanceof Error ? error.message : String(error) }));
    store.close();
    process.exit(1);
  }

  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => { await Promise.all([convergence.stop(), quota?.stop(), credit?.stop()]); await server.close(); store.close(); })();
  process.once("SIGINT", () => { void close().then(() => process.exit(0)); });
  process.once("SIGTERM", () => { void close().then(() => process.exit(0)); });
}

const resolved = resolveConfig();
if ("config" in resolved) await serveFull(resolved.config);
else {
  console.error(JSON.stringify({ event: "workbench_config_unresolved", message: resolved.error }));
  await serveDegraded(resolved.error);
}
