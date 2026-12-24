import { readTaskStatistics } from "./statistics-service.js";
import type { TaskStore } from "./task-store.js";
import { attributeTaskUsage, parseUpstreamUsageEnvelope, readUsageRecords, UPSTREAM_USAGE_LIMITS,
  UPSTREAM_USAGE_SCHEMA, type TaskUsageAttribution } from "./usage-attribution.js";

type CandidateMetrics = {
  seconds: number | null;
  rework: number | null;
  cost: { amount: number; unit: string } | null;
  limitations: string[];
};

// The lazy store.usage getter creates the ledger. Query the existing connection
// directly so even a fresh database can be inspected without a migration.
function workerUsage(store: TaskStore, taskId: string, attemptIds: readonly string[]): TaskUsageAttribution | null {
  const read = readUsageRecords(store.database, { taskId });
  if (!read.present || read.records.length >= UPSTREAM_USAGE_LIMITS.records || !attemptIds.length) return null;
  const records = read.records.filter(r => r.role === "worker");
  const valid = parseUpstreamUsageEnvelope({ schemaVersion: UPSTREAM_USAGE_SCHEMA,
    records: records.map(({ sourceKey, sourceScope, recordedAt, ...record }) => record) });
  if (!valid.ok || records.some(r => r.limitations.some(code =>
    code !== "request_retried" && code !== "reasoning_time_unavailable"))) return null;

  // Exact attribution of the observed lines alone does not mean a cost was
  // reported for every request. A token count is never a price.
  const charged = records.filter(r => r.unit === "credits" || r.unit === "currency");
  const attempts = new Set(charged.map(r => r.attemptId));
  const requests = new Set(charged.map(r => r.sourceScope + "\0" + r.requestId));
  if (attemptIds.some(id => !attempts.has(id)) ||
      records.some(r => !requests.has(r.sourceScope + "\0" + r.requestId))) return null;
  const usage = attributeTaskUsage({ taskId, records, attemptIds });
  if (usage.attribution !== "exact") return null;
  // Currency aggregation rounds to six decimals. A tiny reported charge
  // outside that precision must not turn into an apparent zero-cost run.
  if (charged.some(r => r.value === null || (r.unit === "currency"
    ? Math.round(r.value * 1e6) / 1e6 !== r.value : !Number.isSafeInteger(r.value)))) return null;
  return usage;
}

function measuredCost(usage: TaskUsageAttribution | null): CandidateMetrics["cost"] {
  const amounts = usage?.totals.filter(group => group.unit === "currency" || group.unit === "credits");
  if (amounts?.length !== 1) return null;
  const { amount, unit, currency } = amounts[0]!;
  if (amount === null || !Number.isFinite(amount) || amount > Number.MAX_SAFE_INTEGER) return null;
  if (unit === "currency") return currency ? { amount, unit: currency } : null;
  return { amount, unit };
}

export function candidateMetrics(store: TaskStore, taskId: string): CandidateMetrics {
  const unavailable = (reason: string): CandidateMetrics => ({
    seconds: null, rework: null, cost: null, limitations: [reason],
  });
  try {
    const result = readTaskStatistics({ store, usageFor: (id, attempts) => workerUsage(store, id, attempts) }, taskId);
    if (!result.ok) return unavailable("缺少可核实的任务统计记录。");
    if (result.sources.eventsTruncated) return unavailable("任务事件已截断，无法核实完整统计。");
    if (!result.sources.events || !result.sources.attempts) return unavailable("缺少任务事件或执行轮次。");

    const seconds = result.metrics.timing.wallElapsedSeconds;
    const rounds = result.metrics.rework.rounds;
    const rework = rounds !== null && rounds + 1 === result.sources.attempts ? rounds : null;
    const cost = measuredCost(result.attribution);
    const limitations: string[] = [];
    if (seconds === null) limitations.push("缺少可核实的任务起止时间。");
    if (rework === null) limitations.push("返工事件与执行轮次无法核对。");
    if (cost === null) limitations.push("缺少可精确归属、单位一致的执行费用实测记录。");
    return { seconds, rework, cost, limitations };
  } catch {
    return unavailable("任务统计无法读取。");
  }
}
