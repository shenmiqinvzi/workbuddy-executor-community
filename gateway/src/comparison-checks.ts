import path from "node:path";
import type { CheckStage } from "./check-comparison.js";
import { lookupStage } from "./check-ledger.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import type { ComparisonGroup } from "./comparison-groups.js";
import { operationDigest } from "./operation-admission.js";
import type { TaskContractCheck } from "./task-contract.js";
import type { CommandEvidenceView } from "./task-reviews.js";
import type { TaskStore } from "./task-store.js";

type Summary = { status: string; passed: number | null; total: number | null };
type Result = { checkId: string; comparable: boolean; reason: string | null; a: Summary; b: Summary };
type Reading = { summary: Summary; issue: string; stage?: never } |
  { summary: Summary; stage: CheckStage & { fingerprint: NonNullable<CheckStage["fingerprint"]> }; issue?: never };
const problem = (issue: string, status = "checker_error"): Reading =>
  ({ issue, summary: { status, passed: null, total: null } });
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

// Compare saved definitions without reopening a checkout that may have
// already been discarded. Only structured path operands can be rebased.
function command(definition: string, root: string) {
  const parsed = parseCommandSpec(definition, { workspaceRoot: root });
  if (!parsed.ok) throw Error();
  const { executable, args, cwd, inputs, timeoutSeconds } = parsed.spec;
  const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const argv = args.map(arg => {
    const flag = /^--?[\w.-]+=/.exec(arg)?.[0] ?? "", value = arg.slice(flag.length);
    if (!path.isAbsolute(value)) return arg;
    if (!insideDirectory(root, value)) throw Error();
    return { flag, local: relative(value) };
  });
  return { executable: insideDirectory(root, executable) ? { local: relative(executable) } : executable,
    args: argv, cwd: relative(cwd), inputs: inputs!.map(file => relative(path.resolve(cwd, file))), timeoutSeconds };
}

function outcome(stage: CheckStage, record: CommandEvidenceView | undefined, root: string, base: string, inputs: string[]): Reading {
  const { fingerprint, report, status, hashes } = stage;
  if (stage.evidenceInvalid || !stage.evidenceRef || !record?.readable || !record.evidenceCurrent ||
      record.recordPath !== stage.evidenceRef || record.status !== status || record.exitCode !== stage.exitCode)
    return problem("命令记录或输出证据缺失或已变化。");
  if (report.issue) return problem("用例报告不完整或无法解析。");
  if (status !== "passed" && status !== "failed")
    return problem("检查未得到确定结果。", status === "unknown" ? "unknown" : "checker_error");
  if (!record.processStarted || !record.cleanupConfirmed || record.reason !== "exit" ||
      !record.stdoutRef || !record.stderrRef || !hashes[record.stdoutRef] || !hashes[record.stderrRef] ||
      !Number.isInteger(stage.exitCode) || (stage.exitCode === 0) !== (status === "passed"))
    return problem("命令退出或输出证据不完整。");
  if (!fingerprint || fingerprint.root !== root || (fingerprint.codeVersion && fingerprint.codeVersion !== base))
    return problem("检查目录或基线与候选不符。");
  if (![fingerprint.commandHash, fingerprint.environmentHash, fingerprint.scriptHash].every(hash) ||
      Object.keys(fingerprint.inputHashes).length !== new Set(inputs).size ||
      inputs.some(name => !hash(fingerprint.inputHashes[name]!)))
    return problem("命令、环境、脚本或输入证据不完整。");
  const { format, cases } = report;
  if (!["tap", "junit", "exit"].includes(format) || (format === "exit") !== !cases.length ||
      new Set(cases.map(c => c.id)).size !== cases.length ||
      cases.some(c => !c.id || !["passed", "failed"].includes(c.status) || (status === "passed" && c.status !== "passed")))
    return problem("用例缺失、重复或未完整执行。", "unknown");
  const passed = cases.filter(c => c.status === "passed").length;
  return { stage: { ...stage, fingerprint }, summary: { status, passed: cases.length ? passed : null, total: cases.length || null } };
}

function candidate(store: TaskStore, group: ComparisonGroup, slot: "A" | "B"): (check: TaskContractCheck) => Reading {
  const { spec, repo } = group, taskId = slot === "A" ? spec.taskA : spec.taskB;
  try {
    const task = store.get(taskId);
    if (!task?.attemptId) return () => problem("尚无本轮任务。", "not_run");
    const { attemptId, workspace } = task, tree = store.worktrees.status(taskId);
    const attempt = store.listAttempts(taskId).at(-1), saved = store.getContract(taskId);
    if (!workspace || tree.workspace !== workspace || tree.source !== spec.source ||
        tree.comparison?.groupDigest !== group.digest || tree.comparison.groupId !== spec.groupId ||
        tree.comparison.slot !== slot || (tree.base && tree.base !== repo.base) ||
        attempt?.taskId !== taskId || attempt.attemptId !== attemptId || attempt.sessionId !== task.sessionId)
      return () => problem("任务轮次或隔离目录与比较组不符。");
    if (saved.state !== "found" || !("execution" in saved.record.contract) ||
        saved.record.contract.taskId !== taskId || saved.record.contract.objective !== task.objective)
      return () => problem("原任务约定缺失或不一致。");
    const checks = saved.record.contract.requiredChecks;
    const records = new Map(store.reviews.commands(taskId).filter(r => r.attemptId === attemptId).map(r => [r.checkId, r]));
    return check => {
      try {
        const expected = command(check.definition, spec.source);
        const actual = checks.find(c => c.id === check.id && c.kind === "command");
        if (!actual || operationDigest(command(actual.definition, workspace)) !== operationDigest(expected))
          return problem("命令与共同检查约定不符。");
        const stage = lookupStage(store.database, "gateway", { taskId, attemptId, checkId: check.id, stage: "after" });
        if (!stage) return records.has(check.id) ? problem("缺少对应的检查阶段记录。") : problem("本轮尚无检查记录。", "not_run");
        return outcome(stage, records.get(check.id), workspace, repo.base, expected.inputs);
      } catch { return problem("检查约定或阶段证据无法核实。"); }
    };
  } catch { return () => problem("候选任务或命令记录无法核实。"); }
}

function difference(a: Reading, b: Reading): string | null {
  if (!a.stage) return "候选 A " + a.issue;
  if (!b.stage) return "候选 B " + b.issue;
  const x = a.stage.fingerprint, y = b.stage.fingerprint;
  if (x.root === y.root) return "两个候选的检查目录重合。";
  if (x.commandHash !== y.commandHash) return "逻辑命令或输入清单不同。";
  if (x.environmentHash !== y.environmentHash) return "检查运行环境不同。";
  if (x.scriptHash !== y.scriptHash) return "检查脚本不同。";
  if (a.stage.report.format !== b.stage.report.format) return "用例报告格式不同。";
  const ids = new Set(a.stage.report.cases.map(c => c.id));
  if (ids.size !== b.stage.report.cases.length || b.stage.report.cases.some(c => !ids.has(c.id))) return "两边用例集合不同。";
  return null;
}

export function compareCandidateChecks(store: TaskStore, group: ComparisonGroup): Result[] {
  const first = candidate(store, group, "A"), second = candidate(store, group, "B");
  return group.spec.requiredChecks.filter(c => c.kind === "command").map(check => {
    const a = first(check), b = second(check), reason = difference(a, b);
    return { checkId: check.id, comparable: reason === null, reason, a: a.summary, b: b.summary };
  });
}
