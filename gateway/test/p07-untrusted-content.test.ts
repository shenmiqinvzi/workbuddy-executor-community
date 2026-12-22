/**
 * P07: untrusted content and synthetic credentials.
 *
 * Two questions this file answers with something a machine can check:
 *  - does anything in the workbench turn a worker's report into markup (a report is
 *    untrusted text, so it may look like HTML and shell but must stay text)?
 *  - can a credential-shaped value reach an archived resource document?
 *
 * The scope guard itself is covered by workspace-protection.test.ts; this file adds the
 * two claims that were only words before.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { findCredentialLeaks, saveResourceSnapshot } from "../src/resource-snapshot-store.js";

const GATEWAY = path.resolve(import.meta.dirname, "..");

function source(relative: string): string {
  return fs.readFileSync(path.join(GATEWAY, relative), "utf8");
}

/** Strip block and line comments so a comment that says "no innerHTML" is not a hit. */
function code(relative: string): string {
  return source(relative).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("P07 no workbench module assigns markup from a string", () => {
  const modules = fs.readdirSync(path.join(GATEWAY, "workbench")).filter((name) => name.endsWith(".mjs"));
  assert.ok(modules.length >= 8, "the workbench modules should all be scanned");
  for (const name of modules) {
    const body = code(`workbench/${name}`);
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"]) {
      assert.equal(body.includes(sink), false, `${name} must not use ${sink}; a report is text, not markup`);
    }
  }
});

test("P07 a report is put on the page as a text node, not as HTML", () => {
  const app = code("workbench/app.mjs");
  assert.match(app, /h\('pre', \{ class: 'report' \}, report\.text\)/, "the report must be handed to the node helper as a string child");
  assert.match(app, /report\.truncated \?/, "a truncated report must say so instead of silently cutting the text");
  assert.match(app, /报告中的“通过”不等于最终验收/, "the page must say that a self-reported pass is not acceptance");

  const helper = code("workbench/controls.mjs");
  assert.match(helper, /createTextNode/, "the node helper must create text nodes for string children");
  assert.equal(/\.innerHTML\s*=/.test(helper), false, "the node helper must never assign innerHTML");
});

test("P07 an archived resource document may not carry a credential", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "p07-snapshot-"));
  const document = {
    schemaVersion: "resource-routing/v1",
    note: "an operator pasted this by mistake",
    // Built at run time: the packaging guard refuses a token-shaped literal in the release tree,
    // and the detector still receives exactly the shape it is meant to refuse.
    headers: { authorization: ["Bearer", "abcdefghijklmnopqrstuvwxyz0123456789"].join(" ") },
  };
  const result = saveResourceSnapshot({ directory, kind: "routing", document });
  assert.equal(result.status, "refused", "a document with a credential value must be refused, not archived");
  assert.ok(result.violations.length > 0, "the refusal must name what it found");
  assert.ok(
    result.violations.some((violation) => violation.code === "credential_value" || violation.code === "credential_key"),
    `unexpected codes: ${JSON.stringify(result.violations)}`,
  );
  assert.deepEqual(fs.readdirSync(directory), [], "a refused snapshot must not leave a file behind");
});

test("P07 a credential is found by key and by value, at any depth", () => {
  const byValueSecret = ["sk", "ABCDEFGHIJKLMNOPQRSTUVWX"].join("-");
  const byValue = findCredentialLeaks({ list: [{ nested: ["fine", byValueSecret] }] });
  assert.ok(byValue.length > 0, "a secret-shaped value nested in an array must be found");
  const byKey = findCredentialLeaks({ outer: { inner: { api_key: "anything at all" } } });
  assert.ok(byKey.length > 0, "a credential-shaped key must be found even when the value looks harmless");
  assert.equal(byKey[0].path.includes("inner"), true, "the violation must say where it is");
  assert.deepEqual(findCredentialLeaks({ ok: ["nothing", 1, null, true] }), [], "an ordinary document must stay clean");
});

test("P07 the shipped skill says the scope check is not an operating-system sandbox", () => {
  const canonical = source("../references/execution.md");
  assert.match(canonical, /不是操作系统沙箱/, "the canonical text must say plainly what the check is not");
  assert.match(canonical, /未知shell外写不能宣称已全面阻止/, "it must also refuse the stronger claim about arbitrary shell writes");

  const bundled = source("skills/workbuddy-executor/references/execution.md");
  assert.match(bundled, /不是操作系统沙箱/, "the bundled copy must carry the same sentence, or the shipped package contradicts the source");
});
