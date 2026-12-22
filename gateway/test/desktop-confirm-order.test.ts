/**
 * One table for the order of "check, then ticket, then act".
 *
 * Each window action that asks for a confirmation tick has three steps, and the
 * order between them is the whole point: a read-only check first (so a refusal
 * costs nobody a tick), the ticket second (so the audit names what was agreed),
 * the acting call last. The checks used to be asserted one action at a time,
 * which meant a new action could ship with the order flipped and no test would
 * notice. This file derives the list of tick-taking actions from the window
 * source itself: a new `ConfirmationTicket.Local(...)` must be registered here or
 * the suite fails.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const WINDOW = path.join(import.meta.dirname, "..", "desktop", "Program.cs");
const POLICY = path.join(import.meta.dirname, "..", "desktop", "DesktopControlPolicy.cs");

/** The actions the window asks a tick for, and the read-only check that must precede each. */
const TICKS = [
  { action: "productivity_template_save", check: "productivity_template_check", label: "保存模板" },
  { action: "productivity_template_archive", check: "productivity_template_archive_check", label: "归档模板" },
  { action: "productivity_export_save", check: "productivity_export_check", label: "保存导出" },
];

function source(file: string): string {
  return fs.readFileSync(file, "utf8");
}

function indexOfOrFail(text: string, needle: string, hint: string): number {
  const index = text.indexOf(needle);
  assert.notEqual(index, -1, `${hint}: ${needle} is not in the window source`);
  return index;
}

test("every tick-taking window action is registered in this table", () => {
  const text = source(WINDOW);
  const found = [...text.matchAll(/ConfirmationTicket\.Local\(\s*"([a-z0-9_]+)"/g)].map(match => match[1]);
  assert.ok(found.length >= 3, "the window no longer takes local ticks — the format changed");
  const registered = new Set(TICKS.map(tick => tick.action));
  const missing = found.filter(action => !registered.has(action));
  assert.deepEqual(missing, [], `register these actions here before shipping: ${missing.join(", ")}`);
  assert.equal(new Set(found).size, registered.size, "the table lists an action the window does not take");
});

for (const tick of TICKS) {
  test(`${tick.label}: the check runs before the ticket, and the ticket before the act`, () => {
    const text = source(WINDOW);
    const check = indexOfOrFail(text, `CallAsync("${tick.check}"`, `${tick.label} has no check call`);
    const ticket = indexOfOrFail(text, `ConfirmationTicket.Local("${tick.action}"`, `${tick.label} has no ticket`);
    const act = text.indexOf(`CallAsync("${tick.action}"`, ticket);
    assert.notEqual(act, -1, `${tick.label}: the acting call no longer follows the ticket`);
    assert.ok(check < ticket, `${tick.label}: the check must run before the ticket is minted`);
    assert.ok(ticket < act, `${tick.label}: the act must run after the ticket, not before it`);
    assert.ok(
      text.indexOf("confirmations.Ask(this, ticket", ticket) < act,
      `${tick.label}: the window must ask before it acts`,
    );
  });

  test(`${tick.label}: the window action and its check are both allowed by the desktop policy`, () => {
    const policy = source(POLICY);
    for (const action of [tick.action, tick.check]) {
      assert.ok(
        policy.includes(`case "${action}"`) || policy.includes(`"${action}" =>`) || policy.includes(`"${action}"`),
        `the desktop policy does not name ${action}`,
      );
    }
  });
}

test("a tick is never taken for an action the gateway does not serve", () => {
  const windowText = source(WINDOW);
  const service = source(path.join(import.meta.dirname, "..", "src", "desktop-productivity.js").replace(/\.js$/, ".ts"));
  for (const tick of TICKS) {
    if (tick.action.startsWith("productivity_")) {
      assert.ok(
        service.includes(`"${tick.action}"`),
        `${tick.action} is ticked in the window but not served by the productivity runtime`,
      );
    }
    assert.ok(windowText.includes(`CallAsync("${tick.action}"`), `${tick.action} has no acting call`);
  }
});
