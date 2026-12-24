import type { ExecutionSelection } from "./task-contract.js";
import type { RecommendationCandidate } from "./recommendation.js";
import { HISTORY_SCHEMA, HISTORY_WINDOW_MS, HISTORY_MINIMUM, HISTORY_MAX_AGE_MS,
  type HistoryCategory, type ReviewedHistory, type ReviewedPerformance } from "./statistics-contract.js";

export interface RankingSummary {
  category: HistoryCategory;
  generatedAt: string | null;
  from: string;
  to: string;
  used: boolean;
  message: string;
  limitations: string[];
}

const key = (s: ExecutionSelection) =>
  JSON.stringify([s.executorId,s.connectionId,s.providerId,s.modelId,s.reasoningEffort]);
const count = (x: number) => Number.isSafeInteger(x) && x >= 0;

function usable(p: ReviewedPerformance) {
  const excluded = Object.values(p.excluded);
  return [p.valid,p.reworked,p.firstPass,p.coverage.total,p.coverage.measured,...excluded].every(count)
    && p.firstPass+p.reworked <= p.valid && p.excluded.unknown === 0
    && p.valid+excluded.reduce((a,b)=>a+b,0) === p.coverage.total
    && p.coverage.measured === p.valid && p.medianMs !== null && Number.isFinite(p.medianMs) && p.medianMs >= 0;
}

function windowIssue(snapshot: ReviewedHistory | null, now: number, category: HistoryCategory) {
  if (category === "unknown") return "未能识别同类任务，请在推荐面板指定类型。";
  if (!snapshot || snapshot.schemaVersion !== HISTORY_SCHEMA) return "没有可核验的本机历史快照。";
  const start = Date.parse(snapshot.from), end = Date.parse(snapshot.to), generated = Date.parse(snapshot.generatedAt);
  if (end-start !== HISTORY_WINDOW_MS || !Number.isFinite(generated) || end > generated ||
      generated > now || now-end > HISTORY_MAX_AGE_MS) return "历史统计已过期或不是完整的最近 30 天窗口。";
  if (snapshot.truncated !== false) return "历史任务或事件读取被截断。";
  if (snapshot.incomplete !== 0 || snapshot.unattributed !== 0) return "存在读取不完整或无法核实执行身份的任务。";
  return null;
}

// Start with the existing policy order. Sort only complete tiers so the
// fallback order is independent of which pairs the sort happens to compare.
export function rankReviewedHistory(offered: RecommendationCandidate[], category: HistoryCategory,
    snapshot: ReviewedHistory | null, now: number): RankingSummary {
  const reason = windowIssue(snapshot,now,category);
  const groups = new Map<string,ReviewedPerformance>();
  let duplicate = false;
  for (const group of snapshot?.groups ?? []) {
    if (group.category !== category) continue;
    const identity = key(group.selection);
    if (groups.has(identity)) duplicate = true;
    groups.set(identity,group.performance);
  }
  const summary: RankingSummary = {
    category, from:snapshot?.from ?? new Date(now-HISTORY_WINDOW_MS).toISOString(),
    to:snapshot?.to ?? new Date(now).toISOString(), generatedAt:snapshot?.generatedAt ?? null,
    used:false, message:"", limitations:[],
  };
  const limitations = new Set<string>();
  const global = reason ?? (duplicate ? "同一执行选择存在重复统计。" : null);
  if (global) limitations.add(global);
  const tiers = new Map<number,RecommendationCandidate[]>();
  for (const item of offered) {
    const tier = tiers.get(item.rank.tier) ?? [];
    tier.push(item);
    tiers.set(item.rank.tier,tier);
  }
  for (const tier of tiers.values()) {
    const results = tier.map(item => groups.get(key(item.selection)));
    const issue = global ??
      (results.some(p => !p || p.valid < HISTORY_MINIMUM) ? "同档至少一个候选不足 10 个有效样本。"
      : results.some(p => !p || !usable(p)) ? "同档的验收证据或起止时间不完整。"
      : tier.length === 1 ? "此档只有一个候选。" : null);
    if (issue) limitations.add(issue);
    else summary.used = true;
    for (const [i,item] of tier.entries()) {
      const values = results[i] ?? { valid:0, firstPass:0, reworked:0, medianMs:null,
        coverage:{measured:0,total:0}, excluded:{cancelled:0,blocked:0,checker_error:0,unfinished:0,unknown:0},
        costs:{status:"unknown" as const, requests:0, amounts:[], coveredTasks:0} };
      item.performance = { ...values, used:!issue, message:issue ?? "同档按首轮通过率、返工率、时长中位数比较。" };
      if (!issue) item.rank.rule = "tier_then_reviewed_history_then_id";
    }
  }
  if (summary.used) offered.sort((left,right) => {
    if (left.rank.tier !== right.rank.tier) return left.rank.tier-right.rank.tier;
    const a = left.performance!, b = right.performance!;
    if (!a.used || !b.used) return 0;
    return (b.firstPass*a.valid - a.firstPass*b.valid) ||
      (a.reworked*b.valid - b.reworked*a.valid) || (a.medianMs! - b.medianMs!);
  });
  summary.message = summary.used ? "仅在样本完整的相同费用与资源档内使用历史表现，平局按稳定标识排序。"
    : (global ?? [...limitations][0] ?? "没有符合条件的候选。") + "保留原排序。";
  summary.limitations = [...limitations];
  return summary;
}
