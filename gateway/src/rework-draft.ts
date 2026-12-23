import type { DatabaseSync } from "node:sqlite";
import { baseline, lookupStage, worktreeContext, type Channel } from "./check-ledger.js";
import { compareChecks, type CheckStage } from "./check-comparison.js";
import type { ReviewRecord } from "./task-reviews.js";
import { operationDigest } from "./operation-admission.js";

interface Requirement { id: string; kind: "command" | "semantic"; definition: string }
interface DraftItem {
  checkId: string; kind: Requirement["kind"]; status: string;
  expected: string; actual: string; reproduce: string;
}
export interface ReworkDraft {
  schemaVersion: 1; draftId: string; taskId: string; attemptId: string; revision: string | null;
  kind: "rework" | "follow_up"; status: "review" | "paused"; reasons: string[];
  items: DraftItem[]; scope: string[]; recheck: string[]; feedback: string;
}
interface Input {
  taskId: string; attemptId: string; revision: string | null; previousAttemptId?: string;
  workspace: string; accepted: boolean; scope: string[]; scopeIsText: boolean;
  checks: readonly Requirement[]; review?: ReviewRecord; previousReview?: ReviewRecord;
  reasons: string[];
}

// Only labels and reviewer-authored text enter the editable draft. Do not
// copy shell arguments, raw logs, private evidence paths or worker messages.
function label(text: string, limit = 140) {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return line.length > limit ? line.slice(0, limit) + "…" : line;
}
function failedCases(stage: CheckStage) {
  return stage.report.cases.filter(c => c.status === "failed").map(c => c.id).sort();
}
function repeated(prev: CheckStage | null, current: CheckStage) {
  if (prev?.status !== "failed" || current.status !== "failed" || !prev.fingerprint || !current.fingerprint) return false;
  const delta = compareChecks(prev, current);
  return delta.comparable && prev.exitCode === current.exitCode &&
    operationDigest(prev.fingerprint.inputHashes) === operationDigest(current.fingerprint.inputHashes) &&
    operationDigest(failedCases(prev)) === operationDigest(failedCases(current)) &&
    !delta.cases.some(c => c.change === "fixed" || c.change === "added");
}
function describe(result: CheckStage, prior: CheckStage | null) {
  const delta = compareChecks(prior, result);
  const changes = new Map(delta.cases.map(c => [c.id, c.change]));
  const failures = result.report.cases.filter(c => c.status === "failed");
  const names = failures.slice(0, 6).map(c => {
    const change = changes.get(c.id);
    const prefix = change === "regression" ? "新增失败" : change === "persistent_failure" ? "持续失败" : "失败";
    return prefix + "「" + label(c.name, 80) + "」";
  });
  if (failures.length > names.length) names.push("另有 " + (failures.length - names.length) + " 项失败");
  const facts = [result.reason, result.exitCode === null ? null : "退出码 " + result.exitCode, ...names];
  if (prior && !delta.comparable && !result.reason) facts.push(delta.reason);
  return { actual: facts.filter(Boolean).join("，") || "尚无可验证结果", delta };
}

/** Purely a suggestion for a human. No eligibility, quote, confirmation,
 * admission or automatic continuation can be derived from a draft ID. */
export function readDraft(db: DatabaseSync, channel: Channel, input: Input): ReworkDraft | null {
  const { taskId, attemptId, workspace, revision, previousAttemptId } = input;
  const tree = channel === "gateway" ? worktreeContext(db, taskId, workspace) : null;
  const follow = tree?.adoption === "adopted";
  if (input.accepted !== follow || tree?.adoption === "discarded") return null;
  const reasons = new Set<string>(follow ? ["任务已采纳。保留原回执，后续修复需单独核对范围和授权。"] : input.reasons);
  const items: DraftItem[] = [], evidence: string[] = [], repeat: boolean[] = [];
  const unobserved: string[] = [];
  const checks = input.checks;
  for (const [index, requirement] of checks.entries()) {
    const { id: checkId, kind } = requirement;
    const key = { taskId, attemptId, checkId };
    if (kind === "semantic") {
      if (follow) continue;
      const semantic = (record?: ReviewRecord) => record?.checks.find(c =>
        c.kind === kind && c.checkId === checkId && c.actor === "independent_reviewer" && c.attemptId === record.attemptId);
      const check = semantic(input.review);
      if (!check) { unobserved.push(checkId); continue; }
      evidence.push(check.id);
      if (check.status === "passed") continue;
      if (check.status !== "failed") reasons.add("语义检查结论不明确，请先核对独立审查记录。");
      const previous = semantic(input.previousReview);
      repeat.push(previous?.status === "failed" && previous.note === check.note);
      items.push({ checkId, kind, status: check.status, expected: label(requirement.definition, 360),
        actual: "独立审查" + (check.status === "failed" ? "未通过" : "待核对") + "，" + label(check.note, 360),
        reproduce: "按原约定复查文件行为，独立记录语义检查和文件证据。" });
      continue;
    }

    const after = lookupStage(db, channel, { ...key, stage: "after" });
    const result = follow ? lookupStage(db, channel, { ...key, stage: "adopted" }) : after;
    if (!result) { unobserved.push(checkId); continue; }
    const prior = follow ? after : baseline(db, channel, taskId, checkId, workspace);
    if (result.fingerprint && result.fingerprint.root !== (follow ? tree!.source : workspace))
      throw new Error("Independent check refers to a different workspace");
    evidence.push(result.id, prior?.id ?? "");
    const { actual, delta } = describe(result, prior);
    if (result.status === "passed" && (!follow || delta.comparable)) continue;
    if (result.status !== "failed" || (prior && !delta.comparable))
      reasons.add(label(checkId) + " 的检查条件或结果需要核实。" + (result.reason ?? delta.reason ?? ""));
    if (result.report.cases.some(c => c.status === "skipped")) reasons.add("存在未执行的用例，请先核实检查范围。");
    const previous = !follow && previousAttemptId
      ? lookupStage(db, channel, { ...key, attemptId: previousAttemptId, stage: "after" }) : null;
    repeat.push(repeated(previous, result));
    const number = checks.slice(0, index + 1).filter(c => c.kind === "command").length;
    items.push({ checkId, kind, status: result.status, actual,
      expected: follow ? "原项目复测与已验收的独立结果一致" : "原命令正常退出且所有必需用例通过",
      reproduce: "在" + (follow ? "原项目" : "本轮工作区") + "按原命令清单第 " + number + " 项的程序、参数、目录和输入复现，不改检查定义。" });
  }
  if (!items.length) return null;
  if (repeat.every(Boolean)) reasons.add("连续两轮相同检查失败，未观察到进展。先复核原因与允许范围。");
  if (!input.scope.length) reasons.add("缺少原任务的修改范围，请先核对。");
  if (unobserved.length && !follow) reasons.add("尚无本轮独立结果的检查项有 " + unobserved.map(x => label(x)).join("、") + "。");
  const scope = input.scope.map(value => label(value, 500));
  if (scope.some((v, i) => v !== input.scope[i])) reasons.add("原范围包含特殊字符或内容过长，请查阅完整约定。");
  const recheck = checks.map(c => c.id);
  const feedback = [
    follow ? "采纳后复测异常。请保留原采纳结果，单独评估修复。" : "请按原任务约定修正以下问题，保留已有通过项。",
    (input.scopeIsText ? "原任务约束（需人工核对可改范围）" : "允许修改范围") + "  " + (scope.join("、") || "待核对"),
    "复验项  " + recheck.map(x => label(x)).join("、") + "。保持原范围和检查不变，若需扩权请停止并说明。",
    ...items.map(item => ["检查 " + label(item.checkId), "预期  " + item.expected, "实际  " + item.actual, "复现  " + item.reproduce].join("\n")),
  ].join("\n");
  if (feedback.length > 4000) reasons.add("草稿超过手动返工长度限制，请逐项核对并整理。");
  const body: Omit<ReworkDraft, "draftId"> = { schemaVersion: 1, taskId, attemptId, revision,
    kind: follow ? "follow_up" : "rework", status: reasons.size ? "paused" : "review", reasons: [...reasons],
    items, scope, recheck, feedback };
  return { ...body, draftId: operationDigest({ body, evidence, checks }) };
}
