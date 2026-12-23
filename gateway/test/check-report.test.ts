import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { parseCheckReport, type ParsedCheckReport } from "../src/check-report.js";

// Reuse this file as the test runner fixture. The subprocess runs no project
// code beyond this parser and never needs to create a fixture in a workspace.
if (process.env.CHECK_REPORT_FIXTURE === "node-reporter") {
  describe("outer", () => {
    describe("inner", () => {
      test("pass #1 & <escaped> ✓", () => {});
      test("fail", () => { throw Error("expected <failure> & details"); });
      test.skip("skip", () => {});
    });
    test("sibling", () => {});
  });
  test("standalone", () => {});
} else {
  for (const format of ["tap", "junit"] as const) {
    test("real node --test --test-reporter=" + format + " captures leaf cases, failures, skips and escapes", () => {
      const env: NodeJS.ProcessEnv = { ...process.env, CHECK_REPORT_FIXTURE: "node-reporter" };
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=" + format,
        fileURLToPath(import.meta.url)], { env, encoding: "utf8", timeout: 30000, windowsHide: true });
      assert.equal(child.status, 1, child.stderr);
      const parsed = parseCheckReport(child.stdout);
      assert.equal(parsed.issue, null, child.stdout);
      assert.equal(parsed.format, format);
      assert.deepEqual(parsed.cases.map(row => [row.name, row.status]), [
        ["pass #1 & <escaped> ✓", "passed"], ["fail", "failed"], ["skip", "skipped"],
        ["sibling", "passed"], ["standalone", "passed"],
      ]);
    });
  }

  function refuses(text: string, issue?: string, expected?: "tap" | "junit") {
    const result = parseCheckReport(text, expected);
    assert.ok(result.issue, text.slice(0, 150));
    if (issue) assert.equal(result.issue, issue, text.slice(0, 150));
    assert.deepEqual(result.cases, []);
  }

  test("unstructured output stays exit-only unless case evidence was requested", () => {
    for (const text of ["", "  ", "0 tests\npassed", "ordinary command", "ok", "build ok\n<readme />"]) {
      assert.deepEqual(parseCheckReport(text), { format: "exit", issue: null, cases: [] });
      refuses(text, "report_missing", "junit");
      refuses(text, "report_missing", "tap");
    }
    refuses("<testsuite><testcase name='x'/></testsuite>", "report_format", "tap");
    refuses("TAP version 13\nok 1 - y\n1..1", "report_format", "junit");
  });

  test("U6.1 order-independent names distinguish all four changes even when pass counts match", () => {
    const tap = (entries: string[]) => "TAP version 13\r\n" + entries.map((item, index) =>
      (item.startsWith("-") ? "not " : "") + "ok " + (index + 1) + " - " + item.slice(1)).join("\r\n") + "\r\n1.." + entries.length;
    const before = parseCheckReport(tap(["+A", "-B", "-C", "+D"]));
    const after = parseCheckReport(tap(["-D", "+C", "-B", "+A"]));
    const matches = (report: ParsedCheckReport) => report.cases.filter(c => c.status === "passed").length;
    assert.equal(matches(before), 2);
    assert.equal(matches(after), 2);
    assert.deepEqual(before.cases.map(c => [c.status, after.cases.find(other => c.id === other.id)?.status]), [
      ["passed", "passed"], ["failed", "failed"], ["failed", "passed"], ["passed", "failed"],
    ]);
    const deleted = parseCheckReport(tap(["+A", "-B", "+C"]));
    assert.equal(deleted.cases.some(c => c.id === before.cases[3]!.id), false);
  });

  test("TAP rejects missing or conflicting plans, interrupted diagnostics, ambiguous subtests and duplicate IDs", () => {
    const prefix = "TAP version 13\n";
    for (const sample of [
      "ok 1 - a", "ok 1 - a\n1..2", "ok 1 - a\n1..1\nnot ok 2 - b", "1..1\nok 1 - a\n1..1",
      "ok 1 - a\n1..1\n# fail 1", "ok 1 - a\n1..1\n# tests 3", "ok 2 - a\n1..1",
      "ok 1 - a\n  ---\n  type: test\n1..1", "ok 1 - a\n1..1\nBail out! fail",
      "ok 1 - a\n  ---\n  failureType: 'testCodeFailure'\n  ...\n1..1",
      "# Subtest: x\nok 1 - y\n1..1", "ok 1 - a # UNKNOWN\n1..1", "not ok 1 - a # SKIP\n1..1",
      "# Subtest: group\n    not ok 1 - child\n    1..1\nok 1 - group\n1..1",
      "# Subtest: group\n    ok 1 - child\n    1..1\nnot ok 1 - group\n1..1",
      "# Subtest: group\n    ok 1 - child\nok 1 - group\n1..1",
    ]) refuses(prefix + sample);
    refuses(prefix + "ok 1 - a\nnot ok 2 - a\n1..2", "report_duplicate");
    refuses(prefix + "1..0 # SKIP empty", "report_empty");
    const ok = parseCheckReport(prefix + "1..2\nok 1 - a \\\\ b \\# hash\nnot ok 2 - later # TODO");
    assert.deepEqual(ok.cases.map(item => [item.name, item.status]), [["a \\ b # hash", "passed"], ["later", "skipped"]]);
  });

  test("JUnit supports escapes, CDATA, distinct classes and suite paths without volatile positions or files", () => {
    const xml = (file: string) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<testsuites tests="4" errors="1" failures="1" skipped="1"><testsuite name="outer" tests="4">' +
      '<properties><property name="env" value="a &amp; b"/></properties>' +
      '<testcase classname="first" name="x &quot;&amp;&lt;&gt;&apos;&#x2713;&#65;" file="' + file + '" />' +
      '<testcase classname="second" name="same"><failure message="a > b"><![CDATA[<testcase name="hidden"/>]]></failure></testcase>' +
      '<testcase classname="third" name="same"><error type="boom"/></testcase>' +
      '<testsuite name="inner"><testcase classname="second" name="same"><skipped/></testcase></testsuite>' +
      '<system-out><![CDATA[not ok 2 - not a case]]></system-out></testsuite></testsuites>';
    const parsed = parseCheckReport(xml("before.js"));
    assert.equal(parsed.issue, null);
    assert.deepEqual(parsed.cases.map(row => row.status), ["passed", "failed", "failed", "skipped"]);
    assert.equal(parsed.cases[0]!.name, 'x "&<>\'✓A');
    assert.equal(new Set(parsed.cases.map(row => row.id)).size, 4);
    assert.deepEqual(parsed.cases, parseCheckReport(xml("isolated.js")).cases);
    const flags = parseCheckReport("<testsuite><testcase name='a' status='failed'/><testcase name='b' status='notrun'/></testsuite>");
    assert.deepEqual(flags.cases.map(r => r.status), ["failed", "skipped"]);
  });

  test("JUnit fails closed on DTDs, entity references, ambiguous outcomes and truncated or conflicting XML", () => {
    const single = '<testsuite><testcase name="one"/></testsuite>';
    for (const header of ["<!DOCTYPE testsuite>", "<!ENTITY x SYSTEM 'file:///example'>",
      "<!DOCTYPE foo [<!ENTITY a '&a;&a;'>]>", "<?unexpected instruction?>"]) {
      refuses(header + single, "report_unsafe");
    }
    for (const value of ["&xxe;", "&#xD800;", "&#0;", "&#x110000;", "trailing &"]) {
      refuses("<testsuite><testcase name='" + value + "'/></testsuite>", "report_unsafe");
    }
    for (const text of [
      single + single, single + "trailing", single.slice(0, -1), "<testsuites><testcase name='a'/></testsuite>",
      "<testsuite><testcase name='a' name='b'/></testsuite>", "<testsuite><testcase status='passed'/></testsuite>",
      "<testsuite><testcase name='a'><skipped/><failure/></testcase></testsuite>",
      "<testsuite><testcase name='a' status='passed'><error/></testcase></testsuite>",
      "<testsuite><testcase name='a'><unexpected/></testcase></testsuite>",
      "<testsuite><testcase name='a'><failure><![CDATA[bad</failure></testcase></testsuite>",
      "<testsuite><testcase name='a' status='unknown'/></testsuite>",
      "<testsuite><testcase name='a' failed='true'/></testsuite>",
      "<testsuite><testcase name='a'/><!-- open</testsuite>",
    ]) refuses(text);
    refuses("<testsuite tests='2'><testcase name='a'/></testsuite>", "report_count");
    refuses("<testsuite failures='1'><testcase name='a'/></testsuite>", "report_count");
    refuses("<testsuite disabled='1'><testcase name='a'/></testsuite>", "report_count");
    refuses("<testsuites><testcase name='a'/><!-- tests 2 --></testsuites>", "report_count");
    refuses("<testsuites><testcase name='a'/><!-- fail 1 --></testsuites>", "report_count");
    refuses("<testsuite><testcase name='a'/><testcase name='&#97;'/></testsuite>", "report_duplicate");
    refuses("<testsuites/>", "report_empty");
  });

  test("limits apply before large or deeply nested input can produce a partial report", () => {
    refuses("<testsuite>" + "x".repeat(2 * 1024 * 1024), "report_limit");
    refuses("<testsuite>".repeat(33) + "<testcase name='x'/>" + "</testsuite>".repeat(33), "report_limit");
    refuses("<testsuite>" + Array.from({ length: 5001 }, (_, i) => "<testcase name='c" + i + "'/>").join("") + "</testsuite>", "report_limit");
    refuses("TAP version 13\nok 1 - " + "x".repeat(3000) + "\n1..1", "report_limit");
  });
}
