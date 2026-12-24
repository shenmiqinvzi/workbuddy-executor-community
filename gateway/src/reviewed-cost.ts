import {
  parseUpstreamUsageEnvelope, UPSTREAM_USAGE_LIMITS, UPSTREAM_USAGE_SCHEMA, USAGE_ATTRIBUTION_SCHEMA,
  usageSourceKey, usageSourceScopeProblem, type StoredUsageRecord, type TaskUsageAttribution,
} from "./usage-attribution.js";
import type { ExecutionSelection } from "./task-contract.js";

export type ReviewedCostRow = {
  taskId: string;
  attemptIds: readonly string[];
  attribution: TaskUsageAttribution | null;
  records?: readonly StoredUsageRecord[];
  selection?: ExecutionSelection | null;
};

type ReviewedCosts = {
  status: "unknown" | "partial" | "known";
  requests: number;
  amounts: { unit: string; amount: string }[];
  coveredTasks: number;
};

type Bill = { unit: string; value: number };
type Request = { identity: string; record: StoredUsageRecord; bill?: Bill };
type Task = { attempts: Set<string>; keys: Set<string>; valid: boolean; incomplete: boolean };

// Preserve the decimal reported by each ledger row, including sub-micro amounts.
// A floating point sum or the rounded attribution totals can turn a charge into zero.
type Decimal = { digits: bigint; scale: number };
function add(sum: Decimal | undefined, value: number): Decimal {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const scale = fraction.length - Number(exponent);
  const common = Math.max(sum?.scale ?? 0, scale);
  const digits = BigInt(whole! + fraction) * 10n ** BigInt(common - scale);
  return { digits: digits + (sum ? sum.digits * 10n ** BigInt(common - sum.scale) : 0n), scale: common };
}

function format({ digits, scale }: Decimal): string {
  if (!scale) return String(digits);
  const text = String(digits).padStart(scale + 1, "0");
  const fraction = text.slice(-scale).replace(/0+$/, "");
  return text.slice(0, -scale) + (fraction ? "." + fraction : "");
}

function sameAttempts(expected: Set<string>, ids: readonly string[]): boolean {
  return expected.size === ids.length && ids.every(id => expected.has(id)) && new Set(ids).size === ids.length;
}

function requestKey(scope: string, id: string): string {
  return JSON.stringify([scope, id]);
}

function sameExecution(record: StoredUsageRecord, expected: ReviewedCostRow["selection"]): boolean {
  if (expected === undefined) return true;
  return !!expected && record.executorId === expected.executorId && record.connectionId === expected.connectionId &&
    record.providerId === expected.providerId && record.modelId === expected.modelId &&
    record.reasoningEffort === expected.reasoningEffort;
}

function verified(record: StoredUsageRecord, row: ReviewedCostRow, task: Task): boolean {
  const { sourceScope, sourceKey, recordedAt, ...line } = record;
  return record.role === "worker" && record.taskId === row.taskId && !!record.attemptId && task.attempts.has(record.attemptId)
    && sameExecution(record, row.selection)
    && !usageSourceScopeProblem(sourceScope) && ![sourceScope, line.requestId, row.taskId, record.attemptId].some(id => typeof id !== "string" || id.includes("\0"))
    && sourceKey === usageSourceKey(sourceScope, line.requestId, line.unit)
    && typeof recordedAt === "string" && recordedAt.length >= 20 && Number.isFinite(Date.parse(recordedAt))
    && parseUpstreamUsageEnvelope({ schemaVersion: UPSTREAM_USAGE_SCHEMA, records: [line] }).ok
    && line.scopeKind === "routed_pool" && line.valueKind === "reported" && line.value !== null
    && line.value <= Number.MAX_SAFE_INTEGER && (line.retryOf !== null || line.retryIndex === 0)
    && Array.isArray(line.limitations) && line.limitations.every(code => code === "request_retried" || code === "reasoning_time_unavailable");
}

// The ledger key also includes the unit. A single upstream request may carry a
// token counter alongside its bill, but two different bills are ambiguous.
function mergeRequest(previous: Request | null | undefined, record: StoredUsageRecord): Request | null {
  const identity = JSON.stringify([record.taskId, record.attemptId, record.occurredAt, record.retryOf, record.retryIndex,
    record.executorId, record.runtimeSource, record.sessionId, record.connectionId, record.providerId, record.modelId,
    record.reasoningEffort, record.scopeId]);
  if (previous === null || (previous && previous.identity !== identity)) return null;
  const request = previous ?? { identity, record };
  if (record.unit !== "tokens") {
    const bill = { unit: record.currency ?? record.unit, value: record.value! };
    if (request.bill && (request.bill.unit !== bill.unit || request.bill.value !== bill.value)) return null;
    request.bill = bill;
  }
  return request;
}

function retryBound(record: StoredUsageRecord, requests: Map<string, Request | null>): boolean {
  // A replay can include a child and its immediate parent without the original
  // request. Walk to the root, bounded by the strictly decreasing retry index.
  while (record.retryOf) {
    const parent = requests.get(requestKey(record.sourceScope, record.retryOf))?.record;
    if (!parent || parent.taskId !== record.taskId || parent.attemptId !== record.attemptId ||
        parent.retryIndex >= record.retryIndex) return false;
    record = parent;
  }
  return record.retryIndex === 0;
}

// Resolve conflicts across the entire snapshot before projecting any model group.
// A null entry permanently disqualifies that request, independent of input order.
export function reviewedCostIndex(allRows: readonly ReviewedCostRow[]) {
  const requests = new Map<string, Request | null>();
  const tasks = new Map<string, Task>();
  for (const row of allRows) {
    const { taskId, attemptIds, attribution, records = [] } = row;
    const task = tasks.get(taskId) ?? {
      attempts: new Set(attemptIds), keys: new Set<string>(), valid: true, incomplete: false,
    };
    tasks.set(taskId, task);
    if (!taskId.trim() || !attemptIds.length || attemptIds.some(id => !id.trim()) || !sameAttempts(task.attempts, attemptIds)
      || records.length >= UPSTREAM_USAGE_LIMITS.records
      || (attribution && (attribution.taskId !== taskId || attribution.schemaVersion !== USAGE_ATTRIBUTION_SCHEMA))) task.valid = false;
    const workers = new Set<string>();
    for (const record of records) {
      const key = requestKey(record.sourceScope, record.requestId);
      if (record.role === "worker") {
        task.keys.add(key);
        workers.add(record.sourceKey);
      }
      requests.set(key, verified(record, row, task) ? mergeRequest(requests.get(key), record) : null);
    }
    // A summary may reveal omitted lines but never supplies a price.
    const expected = attribution?.byRole.find(part => part.role === "worker")?.records;
    if (!workers.size || (expected !== undefined && expected > workers.size)) task.incomplete = true;
  }

  return (rows: readonly ReviewedCostRow[]): ReviewedCosts => {
    const totals = new Map<string, Decimal>();
    const seen = new Set<string>();
    let count = 0, coveredTasks = 0, incomplete = false;
    for (const row of rows) {
      const task = tasks.get(row.taskId);
      if (!task?.valid || !sameAttempts(task.attempts, row.attemptIds)) { incomplete = true; continue; }
      if (seen.has(row.taskId)) continue;
      seen.add(row.taskId);
      const paid = new Set<string>();
      for (const key of task.keys) {
        const request = requests.get(key);
        if (!request?.bill || !sameExecution(request.record, row.selection) ||
            !retryBound(request.record, requests)) { incomplete = true; continue; }
        const { unit, value } = request.bill;
        totals.set(unit, add(totals.get(unit), value));
        count++;
        paid.add(request.record.attemptId!);
      }
      if (paid.size) coveredTasks++;
      if (task.incomplete || paid.size !== task.attempts.size) incomplete = true;
    }
    const amounts = [...totals.keys()].sort().map(unit => ({ unit, amount: format(totals.get(unit)!) }));
    return { status: !count ? "unknown" : incomplete ? "partial" : "known", requests: count, amounts, coveredTasks };
  };
}

export function reviewedCosts(rows: readonly ReviewedCostRow[], allRows = rows): ReviewedCosts {
  return reviewedCostIndex(allRows)(rows);
}
