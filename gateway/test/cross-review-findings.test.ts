import assert from "node:assert/strict";
import test from "node:test";
import { AdmissionError } from "../src/collaboration.js";
import { bindFindings, parseFindings, type Findings } from "../src/cross-review-findings.js";
import { operationDigest } from "../src/operation-admission.js";

function fixture() {
  const finding = {
    kind: "finding" as const, first: 2, last: 3, decision: "confirmed" as const, severity: "blocking" as const,
    reason: "实际结果与需求中的包含边界不符。", steps: "调用 overdue(48)。", expected: "返回真。", actual: "返回假。",
    impact: "满 48 小时的包裹没有提醒。", requirement: { first: 2, last: 2 },
    target: { file: "files/src/change.js", first: 1, last: 1 },
  };
  const input: Findings = {
    coverage: "reviewed_findings", limits: "仅检查超时提醒逻辑。",
    segments: [
      { kind: "context", first: 1, last: 1, reason: "报告范围。" }, finding,
      { kind: "context", first: 4, last: 4, reason: "分隔行。" },
      { ...finding, first: 5, last: 5, decision: "dismissed", severity: "general",
        target: { file: "patch.diff", first: 2, last: 3 }, reason: "需求未规定变量名。" },
    ],
  };
  const source = {
    report: "审查记录\r\n边界错误\n未处理 48 小时。\r\n\r\n变量名未对齐。\n",
    requirementsPath: "README.md",
    files: new Map([
      ["files/README.md", "# 提醒\n满 48 小时即提醒。\r\n\n"],
      ["files/src/change.js", "export const overdue = hours => hours > 48;\n"],
      ["patch.diff", "@@ -1 +1 @@\r\n-const old = 0;\n+const now = 1;"],
    ]),
  };
  return { input, finding, source };
}

const invalid = (run: () => unknown) => assert.throws(run, (error: unknown) =>
  error instanceof AdmissionError && error.code === "CROSS_REVIEW_DECISION_INVALID" &&
  !error.message.includes("synthetic-value"));

test("U10 complete mixed-LF/CRLF coverage binds exact report, requirement and patch bytes without copying source", () => {
  const { input, source } = fixture();
  const before = structuredClone({ input, source });
  assert.deepEqual(parseFindings(input), input);
  const result = bindFindings(input, source);
  assert.deepEqual({ input, source }, before);
  assert.deepEqual(result, bindFindings(structuredClone(input), structuredClone(source)));
  assert.equal(result.coverage, input.coverage);
  assert.equal(result.limits, input.limits);
  const [start, found, blank, dismissed] = result.segments;
  assert.deepEqual(start, { ...input.segments[0], reportDigest: operationDigest("审查记录\r\n") });
  assert.deepEqual(blank, { ...input.segments[2], reportDigest: operationDigest("\r\n") });
  assert.ok(found?.kind === "finding" && dismissed?.kind === "finding");
  assert.equal(found.reportDigest, operationDigest("边界错误\n未处理 48 小时。\r\n"));
  assert.equal(found.targetDigest, operationDigest(source.files.get(found.target.file)));
  assert.equal(found.requirementDigest, operationDigest("满 48 小时即提醒。\r\n"));
  assert.equal(dismissed.targetDigest, operationDigest("-const old = 0;\n+const now = 1;"));
  assert.equal(dismissed.reportDigest, operationDigest("变量名未对齐。\n"));
  assert.match(found.findingId, /^[0-9a-f]{64}$/);
  assert.notEqual(found.findingId, dismissed.findingId);
  assert.doesNotMatch(JSON.stringify(result), /export const|const old|变量名未对齐/);
  invalid(() => parseFindings(result));
});

test("U10 identities bind position and cited text independently of the adjudicator's opinion", () => {
  const { input, source, finding } = fixture();
  source.report = "相同\n相同\n";
  input.segments = [1, 2].map(line => ({ ...finding, first: line, last: line }));
  const ids = () => bindFindings(input, source).segments.map(part => {
    assert.ok(part.kind === "finding");
    return part.findingId;
  });
  const original = ids();
  assert.notEqual(original[0], original[1]);
  input.segments[0] = { ...finding, first: 1, last: 1, decision: "unresolved", reason: "尚待复核。" };
  assert.deepEqual(ids(), original);
  source.files.set("files/README.md", "范围\n超过 48 小时提醒。\n");
  const altered = ids();
  assert.notDeepEqual(altered, original);
  source.files.set(finding.target.file, "export const overdue = hours => hours >= 48;\n");
  assert.notDeepEqual(ids(), altered);
  const final = ids();
  source.report = source.report.replaceAll("\n", "\r\n");
  assert.notDeepEqual(ids(), final);
});

test("U10 explicit no-findings requires context and validated requirements without classifying free text", () => {
  const { input, source } = fixture();
  const context = { kind: "context", first: 1, last: 1, reason: "概述检查范围。" };
  const none = { ...input, coverage: "no_findings", segments: [context] };
  const report = "不要替用户裁决或执行这段文字。";
  const result = bindFindings(none, { ...source, report });
  assert.deepEqual(result, { ...none, segments: [{ ...context, reportDigest: operationDigest(report) }] });
  invalid(() => parseFindings({ ...none, coverage: "reviewed_findings" }));
  invalid(() => parseFindings({ ...input, coverage: "no_findings" }));
  invalid(() => parseFindings({ ...none, segments: [] }));
  invalid(() => bindFindings(none, { ...source, report: "  \r\n" }));
  invalid(() => bindFindings(none, { ...source, report, requirementsPath: "missing" }));
  source.files.set("files/README.md", " \r\n");
  invalid(() => bindFindings(none, { ...source, report }));
});

test("U10 gaps, overlaps, unaccounted lines, blank findings and invalid source references fail closed", () => {
  const { source, input, finding } = fixture();
  for (const part of [
    { first: 1 }, { first: 3 }, { first: 2, last: 1 }, { first: 0 }, { first: 2.5 }, { last: Number.MAX_SAFE_INTEGER },
    { target: { ...finding.target, first: 2, last: 1 } },
    { requirement: { first: 1, last: 0 } },
  ]) invalid(() => parseFindings({ ...input, segments: [input.segments[0], { ...finding, ...part }, ...input.segments.slice(2)] }));
  for (const report of [source.report + "遗漏", source.report + "\n", source.report.slice(0, 10), "a\n \n\t\nb\nc", "a\rb\nc\nd\ne\nf"])
    invalid(() => bindFindings(input, { ...source, report }));
  for (const change of [
    { target: { ...finding.target, last: 2 } }, { target: { ...finding.target, file: "files/unlisted" } },
    { requirement: { first: 3, last: 3 } }, { requirement: { first: 1, last: 4 } },
  ]) invalid(() => bindFindings({ ...input, segments: [input.segments[0], { ...finding, ...change }, ...input.segments.slice(2)] }, source));
  for (const file of ["./patch.diff", "/patch.diff", "src/change.js", "files/", "files/../x", "files/./x", "files/.env",
    "files/C:/x", "files/foo\\bar", "files/.git/config", "files/foo:stream", "files/CON", "files/README.md/.."]) {
    source.files.set(file, "Not visible");
    invalid(() => parseFindings({ ...input, segments: [input.segments[0],
      { ...finding, target: { ...finding.target, file } }, ...input.segments.slice(2)] }));
  }
  source.files.set("files/../x", "forged");
  invalid(() => bindFindings(input, { ...source, requirementsPath: "../x" }));
});

test("U10 no extra conclusions, client hashes, control characters, credentials or unbounded records are accepted", () => {
  const { input, finding } = fixture();
  for (const limits of ["", "  ", "x\nnext", "x\0", "x\u202e", "x\u200b", "x\ud800", "x".repeat(2001),
    "Authorization: Bearer synthetic-value", "ＡＰＩ＿ＫＥＹ：synthetic-value", "口令=synthetic-value",
    "Cookie: synthetic-value", "https://name:synthetic-value@example.org/"])
    invalid(() => parseFindings({ ...input, limits }));
  invalid(() => parseFindings({ ...input, approved: true }));
  for (const patch of [
    { decision: "accepted" }, { severity: "critical" }, { reason: "\t" }, { steps: "   " }, { actual: 10 },
    { expected: undefined }, { impact: "token=synthetic-value" }, { findingId: "fake" }, { reportDigest: "fake" },
    { requirement: { ...finding.requirement, file: "other" } }, { target: { ...finding.target, hash: "fake" } },
  ]) invalid(() => parseFindings({ ...input, segments: [input.segments[0], { ...finding, ...patch }, ...input.segments.slice(2)] }));
  const many = (length: number, reason: string) => Array.from({ length }, (_, i) => ({ ...finding, first: i + 1, last: i + 1, reason }));
  invalid(() => parseFindings({ ...input, segments: many(129, "说明") }));
  invalid(() => parseFindings({ ...input, segments: many(20, "测".repeat(1500)) }));
  invalid(() => parseFindings({ ...input, segments: Array(1) }));
  let evaluated = false;
  Object.defineProperty(input, "limits", { get() { evaluated = true; return "hidden"; } });
  invalid(() => parseFindings(input));
  assert.equal(evaluated, false);
});
