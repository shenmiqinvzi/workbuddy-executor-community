import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { parseCheckReport } from "../src/check-report.js";
import { collectScreens, screenBytes } from "../src/scenario-files.js";
import { collectObservations } from "../src/scenario-observations.js";

const rejected = { message: "观察清单、文件或断言无法核实。" };
const api = { id: "list", kind: "api", title: "列表", assertion: "list status", step: 1,
  method: "GET", expected: 200, actual: 500 };
const column = { name: "code", type: "text", nullable: false };
const table = { name: "parcels", columns: [column] };
const schema = { id: "db", kind: "schema", title: "测试库", assertion: "check schema", step: 2, tables: [table] };
const timeout = { id: "screen", kind: "capture", title: "截图", assertion: "capture page", step: 3, reason: "timeout" };
const report = parseCheckReport("TAP version 13\nnot ok 1 - list status\nok 2 - check schema\nnot ok 3 - capture page\n1..3\n");
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64");

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "observations-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const record = path.join(root, "run.json"), dir = record + ".scenarios", file = path.join(dir, "observations.json");
  fs.writeFileSync(record, "{}");
  fs.mkdirSync(dir);
  const write = (...observations: unknown[]) => fs.writeFileSync(file, JSON.stringify({ version: 1, observations }));
  const read = () => collectObservations(record, report);
  return { root, record, dir, file, write, read };
}

test("U12.2 bind ordered observations to TAP, drop entire API response, retain the exact file digest", t => {
  const { record, file, write, read } = fixture(t);
  const marker = ["mock", "station", "response"].join("-");
  const response = { token: marker, html: "<script>private()</script>", nested: [{ key: marker }] };
  write(timeout, { ...api, response }, schema);
  const actual = read()!, bytes = fs.readFileSync(file);
  assert.equal(collectScreens(record, report), undefined);
  assert.deepEqual(actual, {
    version: 1, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    observations: [api, schema, timeout].map((item, index) => ({
      ...item, caseId: report.cases[index]!.id, status: report.cases[index]!.status,
    })),
  });
  assert.doesNotMatch(JSON.stringify(actual), /token|mock|response|script|nested/);
  write(timeout, { ...api, response: "different" }, schema);
  assert.notEqual(read()!.sha256, actual.sha256);
  assert.deepEqual(read()!.observations, actual.observations);
});

test("U12.2 use unique JUnit cases, allow isolated step 3, reject contradictions and incomplete tests", t => {
  const { record, write } = fixture(t);
  const junit = (cases: string) => parseCheckReport('<testsuite name="station">' + cases + "</testsuite>");
  const passed = '<testcase name="list status"/>';
  write(api);
  const list = () => collectObservations(record, junit(passed));
  assert.throws(list, rejected);
  write({ ...api, actual: 200 });
  assert.equal(list()!.observations[0]!.status, "passed");
  for (const value of [junit(passed + '<testcase name="list status" classname="second"/>'),
    junit('<testcase name="list status"><skipped/></testcase>'), junit('<testcase name="different"/>'),
    parseCheckReport("not a test result"), parseCheckReport("TAP version 13\n1..2\n")])
    assert.throws(() => collectObservations(record, value), rejected);
  write(timeout);
  assert.throws(() => collectObservations(record, junit('<testcase name="capture page"/>')), rejected);
  const failure = junit('<testcase name="capture page"><failure/></testcase>');
  assert.deepEqual(collectObservations(record, failure)!.observations, [
    { ...timeout, caseId: failure.cases[0]!.id, status: "failed" },
  ]);
});

test("U12.2 reject unlisted fields, unsafe public text, secrets and invalid IDs or steps without echoing input", t => {
  const { file, write, read } = fixture(t);
  for (const change of [
    { expected: 99 }, { actual: 600 }, { actual: "500" }, { method: "TRACE" }, { status: "passed" },
    { id: "../unsafe" }, { step: 0 }, { step: 1.5 }, { step: 10000 }, { title: "标记\nprivate" },
    { title: "<script>private()</script>" }, { title: "Authorization: Bearer PRIVATE" },
    { title: "密钥：private" }, { id: "sk-" + "sample".repeat(3) }, { detail: "unfiltered private error" },
  ]) {
    write({ ...api, ...change });
    assert.throws(read, rejected);
  }
  for (const change of [{ id: "LIST" }, { step: 1 }]) {
    write(api, { ...schema, ...change });
    assert.throws(read, rejected);
  }
  write({ ...timeout, reason: "raw private error" });
  assert.throws(read, rejected);
  write({ ...api, response: { token: "private" } });
  const text = fs.readFileSync(file, "utf8");
  for (const bad of [text.replace('"token":', '"token":0,"token":'),
    text.replace('"actual":', '"act\\u0075al":200,"actual":'), text.replace('"version":1', '"version":1,"raw":"private"')]) {
    fs.writeFileSync(file, bad);
    assert.throws(read, rejected);
  }
});

test("U12.2 allow typed schema snapshots only, never data, SQL, duplicate or secret-bearing identifiers", t => {
  const { read, write } = fixture(t);
  const columns = [column, { name: "pickup_hint", type: "text", nullable: true },
    { name: "arrived", type: "timestamp", nullable: false }];
  write({ ...schema, tables: [{ ...table, columns }] });
  assert.equal(read()!.observations[0]!.kind, "schema");
  for (const tables of [
    [], [{ ...table, rows: [["private"]] }], [{ ...table, name: "public.parcels" }],
    [table, { ...table, name: "PARCELS" }], [{ ...table, columns: [column, { ...column, name: "CODE" }] }],
    ...[{ name: "token_private" }, { name: "__proto__" }, { name: "code;DROP TABLE" },
      { type: "text; select" }, { nullable: "false" }, { value: "private" }]
      .map(change => [{ ...table, columns: [{ ...column, ...change }] }]),
  ]) {
    write({ ...schema, tables });
    assert.throws(read, rejected);
  }
});

test("U12.2 enforce bounded file size, observations, tables and columns", t => {
  const { file, write, read } = fixture(t);
  write();
  assert.throws(read, rejected);
  write(...Array.from({ length: 65 }, (_, i) => ({ ...api, id: "i" + i, step: i + 1 })));
  assert.throws(read, rejected);
  for (const [n, m] of [[17, 1], [1, 65], [5, 52]] as const) {
    const tables = Array.from({ length: n }, (_, i) => ({ name: "t" + i,
      columns: Array.from({ length: m }, (_, j) => ({ ...column, name: "c" + j })) }));
    write({ ...schema, tables });
    assert.throws(read, rejected);
  }
  write(api);
  fs.appendFileSync(file, " ".repeat(65536));
  assert.throws(read, rejected);
});

test("U12.2 screenshots and observations coexist with a closed, link-free directory", t => {
  const { root, dir, file, record, write, read } = fixture(t);
  assert.equal(read(), undefined);
  const png = "list.png";
  fs.writeFileSync(path.join(dir, png), pixel);
  fs.writeFileSync(path.join(dir, "scenarios.json"), JSON.stringify({ version: 1, scenarios: [{
    id: api.id, assertion: api.assertion, title: api.title, status: "failed", png,
    browser: "test-1", viewport: { width: 1, height: 1 }, masks: [], dataVersion: "parcels-v1",
  }] }));
  const screens = () => collectScreens(record, report);
  const saved = screens()!;
  assert.equal(read(), undefined);
  write(api);
  assert.equal(read()!.observations[0]!.caseId, saved.scenarios[0]!.caseId);
  assert.deepEqual(screens(), saved);
  assert.deepEqual(screenBytes(record, saved, api.id), pixel);
  const extra = path.join(dir, "unknown.html");
  fs.writeFileSync(extra, "private");
  assert.throws(read, rejected);
  assert.throws(screens);
  fs.unlinkSync(extra);
  fs.linkSync(file, path.join(root, "other.json"));
  assert.throws(read, rejected);
  assert.throws(screens);
  const linked = path.join(root, "linked.json");
  fs.symlinkSync(dir, linked + ".scenarios", "junction");
  assert.throws(() => collectObservations(linked, report), rejected);
});
