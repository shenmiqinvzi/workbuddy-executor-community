import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { parseCheckReport } from "../src/check-report.js";
import { collectScreens, screenBytes } from "../src/scenario-files.js";

const rejected = { message: "场景清单、断言或截图证据无效或已变化。" };
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function chunk(name: string, data: Buffer) {
  const part = Buffer.alloc(12 + data.length);
  part.writeUInt32BE(data.length);
  part.write(name, 4);
  data.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}
function png(width = 8, height = 4, color = 2, tail = "", extra = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, color], 8);
  const pixels = Buffer.alloc((1 + width * (color === 2 ? 3 : 4)) * height + extra);
  const payload = Buffer.concat([deflateSync(pixels, { level: 0 }), Buffer.from(tail)]);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", payload), chunk("IEND", Buffer.alloc(0))]);
}

const item = { id: "error", title: "接口报错", assertion: "shows retry", status: "failed", png: "error.png",
  browser: "chromium-159.0.8154.6", viewport: { width: 8, height: 4 }, dataVersion: "parcels-v1",
  masks: [{ x: 0, y: 1, width: 3, height: 1 }] };
const report = parseCheckReport("TAP version 13\nnot ok 1 - shows retry\n1..1\n");
const example = { version: 1, scenarios: [item] };

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "private-screen-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const record = path.join(root, "cmd.json"), dir = record + ".scenarios";
  fs.writeFileSync(record, "{}");
  fs.mkdirSync(dir);
  const file = path.join(dir, item.png), index = path.join(dir, "scenarios.json");
  const write = (value: unknown) => fs.writeFileSync(index, JSON.stringify(value));
  const collect = () => collectScreens(record, report);
  return { root, record, dir, file, index, write, collect };
}

test("U12.1 absence is optional, but partial output and missing or ambiguous assertions are unsafe", t => {
  const { record, dir, file, write, collect } = fixture(t);
  assert.equal(collectScreens(record + "-absent", report), undefined);
  assert.equal(collect(), undefined);
  fs.writeFileSync(file, png());
  assert.throws(collect, rejected);
  write(example);
  for (const value of [
    "private-log", "TAP version 13\nok 1 - shows retry\n1..1\n",
    "TAP version 13\nnot ok 1 - shows retry\n1..2\n",
    '<testsuite><testcase name="shows retry" classname="first" status="failed"/><testcase name="shows retry" classname="second" status="failed"/></testsuite>',
  ]) assert.throws(() => collectScreens(record, parseCheckReport(value)), rejected);
  const junit = parseCheckReport('<testsuite name="station"><testcase name="shows retry"><failure/></testcase></testsuite>');
  assert.equal(collectScreens(record, junit)!.scenarios[0]!.caseId, junit.cases[0]!.id);
  fs.writeFileSync(path.join(dir, "unlisted.html"), "<script>private</script>");
  assert.throws(collect, rejected);
});

test("U12.1 bind TAP case IDs and exact manifest and PNG bytes, then recheck the whole bundle", t => {
  const { record, dir, file, index, write } = fixture(t);
  const other = { ...item, id: "empty", assertion: "empty list", png: "empty.png", title: "空列表", status: "passed" };
  const second = path.join(dir, other.png);
  const checks = parseCheckReport("TAP version 13\nnot ok 1 - shows retry\nok 2 - empty list\n1..2\n");
  fs.writeFileSync(file, png());
  fs.writeFileSync(second, png(8, 4, 6));
  write({ version: 1, scenarios: [item, other] });
  const bundle = collectScreens(record, checks)!, raw = fs.readFileSync(index);
  assert.equal(bundle.bytes, raw.length);
  assert.equal(bundle.sha256, hash(raw));
  assert.deepEqual(bundle.scenarios[0], { ...item, sha256: hash(png()), bytes: png().length, caseId: checks.cases[0]!.id });
  assert.deepEqual(screenBytes(record, JSON.parse(JSON.stringify(bundle)), "error"), png());
  assert.throws(() => screenBytes(record, bundle, "../error"), rejected);
  assert.throws(() => screenBytes(record, { ...bundle, bytes: 1 }, "empty"), rejected);
  const read = () => screenBytes(record, bundle, "error");
  fs.appendFileSync(index, " ");
  assert.throws(read, rejected);
  fs.writeFileSync(index, raw);
  fs.writeFileSync(second, png());
  assert.throws(read, rejected);
  fs.unlinkSync(file);
  assert.throws(read, rejected);
});

test("U12.1 reject unsafe filenames, extra or duplicate fields, controls, HTML, credentials and excessive masks", t => {
  const { file, index, collect, write } = fixture(t);
  fs.writeFileSync(file, png());
  for (const update of [
    ...["../private.png", "C:\\private.png", "error.png:private.png", "a/b.png", "con.png", "error.html"].map(png => ({ png })),
    { title: "<script>private</script>" }, { title: "Token: private-value" }, { browser: "private\nsecret" },
    { dataVersion: "v1\u202e" }, { unknown: 1 }, { viewport: { ...item.viewport, extra: false } },
    ...[{ x: -1 }, { y: 4 }, { width: 0 }, { width: 3.5 }, { height: 3 }, { html: "" }]
      .map(change => ({ masks: [{ ...item.masks[0], ...change }] })),
  ]) {
    write({ version: 1, scenarios: [{ ...item, ...update }] });
    assert.throws(collect, rejected);
  }
  fs.writeFileSync(index, JSON.stringify(example).replace('"version":1', '"version":2,"version":1'));
  assert.throws(collect, rejected);
  fs.writeFileSync(index, Buffer.concat([Buffer.from(JSON.stringify(example)), Buffer.from([0xff])]));
  assert.throws(collect, rejected);
  fs.writeFileSync(index, " ".repeat(65536) + JSON.stringify(example));
  assert.throws(collect, rejected);
});

test("U12.1 reject invalid PNG structure, checksums, dimensions, excess inflation and appended contents", t => {
  const { file, write, collect } = fixture(t);
  write(example);
  const crc = png();
  crc[32] = crc[32]! ^ 1;
  for (const bytes of [Buffer.from("<html>"), crc, png(9), png(8, 4, 3), png(8, 4, 2, "private"), png(8, 4, 2, "", 1),
    png().subarray(0, -1), Buffer.concat([png(), Buffer.from("<script>private</script>")]), Buffer.alloc(4 * 1024 * 1024 + 1)]) {
    fs.writeFileSync(file, bytes);
    assert.throws(collect, rejected);
  }
});

test("U12.1 share a 16 MiB budget across a maximum of twelve screenshot files", t => {
  const { dir, write, record } = fixture(t);
  function series(count: number, width: number, height: number) {
    const bytes = png(width, height, 6);
    const scenarios = Array.from({ length: count }, (_, i) => {
      fs.writeFileSync(path.join(dir, i + ".png"), bytes);
      return { ...item, assertion: "case " + i, id: "id-" + i, png: i + ".png", viewport: { width, height } };
    });
    write({ version: 1, scenarios });
    const lines = scenarios.map((s, i) => "not ok " + (i + 1) + " - " + s.assertion);
    return () => collectScreens(record, parseCheckReport(["TAP version 13", ...lines, "1.." + count].join("\n")));
  }
  assert.equal(series(4, 1100, 800)()!.scenarios.length, 4);
  assert.throws(series(5, 1100, 800), rejected);
  assert.equal(series(12, 8, 4)()!.scenarios.length, 12);
  assert.throws(series(13, 8, 4), rejected);
});

test("U12.1 hard links and linked evidence directories or parents never authorize reads", t => {
  const { root, record, dir, file, write, collect } = fixture(t);
  write(example);
  fs.writeFileSync(file, png());
  const alias = path.join(root, "other.png");
  for (const target of [record, file, path.join(dir, "scenarios.json")]) {
    fs.linkSync(target, alias);
    assert.throws(collect, rejected);
    fs.unlinkSync(alias);
  }
  const linked = path.join(root, "other.json");
  fs.symlinkSync(dir, linked + ".scenarios", "junction");
  assert.throws(() => collectScreens(linked, report), rejected);
  const target = path.join(root, "saved");
  fs.mkdirSync(target);
  fs.renameSync(dir, path.join(target, path.basename(dir)));
  fs.symlinkSync(target, path.join(root, "alias"), "junction");
  assert.throws(() => collectScreens(path.join(root, "alias", path.basename(record)), report), rejected);
});
