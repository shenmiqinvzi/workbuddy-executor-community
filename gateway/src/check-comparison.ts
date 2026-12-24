import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { CommandSpec, runBounded } from "./bounded-command.js";
import type { CheckFingerprint } from "./check-fingerprint.js";
import { parseCheckReport, type ParsedCheckReport } from "./check-report.js";
import { collectScreens, type ScreenBundle } from "./scenario-files.js";
import { collectObservations, type ObservationBundle } from "./scenario-observations.js";

type Outcome = Awaited<ReturnType<typeof runBounded>>;
type Status = "passed" | "failed" | "unknown" | "checker_error" | "not_run";
type Case = ParsedCheckReport["cases"][number];
export type StageKey = {
  taskId: string; checkId: string; attemptId: string | null;
  stage: "before" | "after" | "adopted";
};
export type CheckStage = StageKey & {
  id: string; checkedAt: string; status: Status; reason: string | null;
  fingerprint: CheckFingerprint | null; exitCode: number | null; report: ParsedCheckReport;
  evidenceRef: string | null; hashes: Record<string, string>;
  evidenceInvalid?: boolean;
  screens?: {record:string; bundle:ScreenBundle; redaction:"local_only"};
  observations?: {record:string; bundle:ObservationBundle; redaction:"allowlist"};
  screenIssue?: boolean;
};
export type Adoption = "not_applicable" | "pending" | "adopted" | "discarded";
type Change = "passed" | "persistent_failure" | "fixed" | "regression" | "missing" | "added" | "unknown";
type CaseDelta = {
  id: string; name: string; before: Case["status"] | null; after: Case["status"] | null; change: Change;
};
type Delta = { comparable: boolean; reason: string | null; cases: CaseDelta[] };

const empty = (): ParsedCheckReport => ({ format: "exit", cases: [], issue: null });
export function unavailable(key: StageKey, reason: string, status: "not_run" | "checker_error" = "checker_error"): CheckStage {
  return { ...key, id: randomUUID(), checkedAt: new Date().toISOString(), status, reason,
    fingerprint: null, report: empty(), exitCode: null, evidenceRef: null, hashes: {} };
}
function bytes(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024) throw Error("Invalid command evidence");
  return fs.readFileSync(file);
}
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export function currentStage(value: CheckStage): CheckStage {
  if (!value.evidenceRef) return value;
  try {
    if (value.screens) {
      const {record,bundle} = value.screens;
      if (!value.hashes[record] || JSON.stringify(collectScreens(record,value.report)) !== JSON.stringify(bundle))
        throw Error("Changed scenario evidence");
    }
    if (value.observations) {
      const {record,bundle} = value.observations;
      if (!value.hashes[record] || JSON.stringify(collectObservations(record,value.report)) !== JSON.stringify(bundle))
        throw Error("Changed observation evidence");
    }
    if (value.hashes[value.evidenceRef] &&
        Object.entries(value.hashes).every(([file, hash]) => digest(bytes(file)) === hash)) return value;
  } catch { /* Missing evidence has the same effect as modified evidence. */ }
  return { ...value, status: "checker_error", reason: "检查记录或原始输出已变化，请重新检查。", evidenceInvalid: true, report: empty() };
}

function reporter(spec: CommandSpec) {
  const option = spec.args.findIndex(arg => arg === "--test-reporter" || arg.startsWith("--test-reporter="));
  const format = option < 0 ? null : spec.args[option] === "--test-reporter"
    ? spec.args[option + 1] : spec.args[option]!.slice("--test-reporter=".length);
  return format === "tap" || format === "junit" ? format : null;
}
export function observeResult(key: StageKey, fingerprint: CheckFingerprint, result: Outcome): CheckStage {
  const stage: CheckStage = { ...unavailable(key, "独立检查未完成。"), checkedAt: result.endedAt,
    fingerprint, exitCode: result.exitCode, evidenceRef: result.record };
  if (!result.processStarted) stage.reason = "检查命令未能启动，请核对程序及运行环境。";
  else if (!result.cleanupConfirmed) stage.reason = "检查进程清理未确认，请先核实进程状态。";
  else if (result.reason === "timeout") stage.reason = "检查命令超时，请核对时限和运行环境。";
  else if (result.reason === "input_changed") stage.reason = "执行期间输入或环境变化，请在稳定环境中复验。";
  else if (result.reason !== "exit") stage.reason = "检查命令中断，未得到正常退出结果。";
  else stage.reason = null;
  try {
    const output = bytes(result.stdout);
    stage.hashes = { [result.record]: digest(bytes(result.record)), [result.stdout]: digest(output), [result.stderr]: digest(bytes(result.stderr)) };
    if ("copyRecord" in result && typeof result.copyRecord === "string")
      stage.hashes[result.copyRecord] = digest(bytes(result.copyRecord));
    if (stage.reason) return stage;
    stage.report = parseCheckReport(output.toString("utf8"), reporter(result));
  } catch {
    stage.reason ??= "输出或检查记录不可读、过大或已缺失。";
    stage.evidenceRef = null;
    return stage;
  }
  const report = stage.report;
  if (report.issue) stage.reason = "用例报告不完整或无法核实（" + report.issue + "）。";
  else if (result.exitCode !== 0) stage.status = "failed";
  else if (report.cases.some(item => item.status === "failed")) stage.reason = "退出码与用例失败记录不一致。";
  else if (report.cases.some(item => item.status === "skipped")) {
    stage.status = "unknown";
    stage.reason = "存在未执行的用例，无法证明检查完整通过。";
  } else stage.status = "passed";
  if (stage.status === "passed" || stage.status === "failed") {
    try {
      const record = "copyRecord" in result && typeof result.copyRecord === "string" ? result.copyRecord : result.record;
      const bundle = collectScreens(record,report);
      const observations = collectObservations(record,report);
      if (observations) {
        const ids = new Set(bundle?.scenarios.map(item => item.id.toLowerCase()));
        if (observations.observations.some(item => ids.has(item.id.toLowerCase())))
          throw Error("Duplicate evidence id in one stage.");
        stage.observations = {record,bundle:observations,redaction:"allowlist"};
        if (observations.observations.some(item => item.kind === "capture")) {
          // A failed screenshot cannot prove a product regression. Keep the
          // original runner result and do not let it supply a passing check.
          stage.status = "checker_error";
          stage.reason = "截图采集超时，请先核对采集条件。";
        }
      }
      if (bundle) stage.screens = {record,bundle,redaction:"local_only"};
    } catch {
      stage.status = "checker_error";
      stage.screenIssue = true;
      stage.reason = "场景清单、检查产物或用例关联无法核实，请检查采集结果。";
    }
  }
  return stage;
}

function difference(before: CheckStage, after: CheckStage): string | null {
  if (before.checkId !== after.checkId || before.taskId !== after.taskId) return "检查编号或任务不同。";
  for (const stage of [before, after]) {
    if (stage.status !== "passed" && stage.status !== "failed") return stage.reason || "没有可核对的结果。";
  }
  const a = before.fingerprint, b = after.fingerprint;
  if (!a || !b) return "缺少检查依据。";
  if (a.commandHash !== b.commandHash) return "逻辑命令或输入清单变化。";
  if (a.environmentHash !== b.environmentHash) return "运行环境变化，无法判断回归。";
  if (a.scriptHash !== b.scriptHash) return "测试脚本变化，无法判断修复。";
  if (before.report.format !== after.report.format) return "两次用例报告格式不同。";
  return null;
}

function casesFor(stage: CheckStage): Case[] {
  if (stage.report.format !== "exit") return stage.report.cases;
  return stage.status === "passed" || stage.status === "failed"
    ? [{ id: "$exit", name: "整条命令（仅退出码）", status: stage.status }] : [];
}
export function compareChecks(before: CheckStage | null, after: CheckStage | null): Delta {
  if (!before || !after) return { comparable: false, reason: before ? "尚无本阶段结果。" : "缺少对照基线，保留本轮实际结果。", cases: [] };
  let reason = difference(before, after);
  // No observation is not an empty test suite. Only two readable reports of
  // the same format can establish the presence or disappearance of a case.
  if (before.report.format !== after.report.format ||
      [before, after].some(s => s.status === "checker_error" || s.status === "not_run" || s.report.issue))
    return { comparable: false, reason: reason ?? "没有两份完整的同格式报告。", cases: [] };
  const old = new Map(casesFor(before).map(c => [c.id, c]));
  const now = new Map(casesFor(after).map(c => [c.id, c]));
  const missing = [...old.keys()].some(id => !now.has(id));
  if (missing) reason ??= "原有用例消失，请核对测试范围。";
  const cases = [...new Set([...old.keys(), ...now.keys()])].map(id => {
    const a = old.get(id), b = now.get(id);
    const change: Change = !b ? "missing" : !a ? "added"
      : reason || a.status === "skipped" || b.status === "skipped" ? "unknown"
      : a.status === "passed" ? (b.status === "passed" ? "passed" : "regression")
      : b.status === "failed" ? "persistent_failure" : "fixed";
    return { id, name: (a ?? b)!.name, before: a?.status ?? null, after: b?.status ?? null, change };
  });
  return { comparable: !reason, reason, cases };
}

/** Baselines never supply a pass. Even exit 0 is inconclusive when required cases vanished. */
export function requireCoverage(before: CheckStage | null, after: CheckStage): CheckStage {
  if (!before || after.status !== "passed" || !before.fingerprint || !after.fingerprint ||
      before.fingerprint.commandHash !== after.fingerprint.commandHash) return after;
  const present = new Set(after.report.cases.map(c => c.id));
  const reason = before.evidenceInvalid ? "原基线证据已损坏，不能核实用例范围。"
    : before.fingerprint.scriptHash !== after.fingerprint.scriptHash
    ? "测试脚本变化，需重新核实约定。"
    : before.report.cases.some(c => !present.has(c.id)) ? "原有用例消失，不能以退出码通过验收。"
    : before.screens?.bundle.scenarios.some(c => !after.screens?.bundle.scenarios.some(n => n.id === c.id && n.caseId === c.caseId))
    ? "缺少原有场景的本轮截图，请先核实采集结果。"
    : before.observations?.bundle.observations.some(item => {
      if (item.kind === "capture")
        return !after.screens?.bundle.scenarios.some(s => s.id === item.id && s.caseId === item.caseId);
      return !after.observations?.bundle.observations.some(n => n.id === item.id && n.caseId === item.caseId &&
        n.kind === item.kind && n.step === item.step &&
        (item.kind !== "api" || (n.kind === "api" && n.method === item.method && n.expected === item.expected)));
    }) ? "缺少原始场景步骤的有效结果或采集超时后没有对应截图。" : null;
  return reason ? { ...after, status: "unknown", reason } : after;
}

function summary(stage: CheckStage | null) {
  if (!stage) return null;
  const { id, checkedAt, status, reason, exitCode, evidenceRef, report, fingerprint } = stage;
  return { id, checkedAt, status, reason, exitCode, evidenceRef, format: report.format,
    passed: report.cases.filter(c => c.status === "passed").length, total: report.cases.length,
    codeVersion: fingerprint?.codeVersion ?? null, commandHash: fingerprint?.commandHash ?? null };
}
export function comparison(checkId: string, before: CheckStage | null, after: CheckStage | null,
  adoption: Adoption, adopted: CheckStage | null) {
  const changes = compareChecks(before, after);
  const postChanges = adoption === "adopted" && adopted ? compareChecks(after, adopted) : null;
  const risk = postChanges && (adopted?.status !== "passed" || !postChanges.comparable);
  const reason = adopted?.reason ?? postChanges?.reason ?? "复测未通过";
  const followUp = risk ? "保留采纳回执。在原项目复查 " + checkId + "，预期与已验收结果一致，实际为" + reason +
    " 核对环境和失败用例，按原范围起草修复并重新运行该检查。" : null;
  return { checkId, before: summary(before), after: summary(after), adopted: summary(adopted),
    adoption, changes, postChanges, followUp };
}
