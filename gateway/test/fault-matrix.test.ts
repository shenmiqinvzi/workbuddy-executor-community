/**
 * P06: the fault matrix has to stay honest.
 *
 * Each case in this file checks one kind of claim the matrix makes:
 *  - the file it names exists and still contains the guard;
 *  - the tests it cites exist under those exact titles;
 *  - no row claims coverage without saying what must stay at zero;
 *  - the twelve cases named by the plan are all present.
 *
 * It deliberately does not re-run the cited tests: they run in the full gate. What
 * it adds is that a citation cannot rot into a filename that merely looks right.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ownedCommandStopReason } from "../src/desktop-queue.js";
import { FAULT_MATRIX, REQUIRED_KEYS, faultSummary } from "./support/fault-matrix.js";

const GATEWAY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relative: string): string {
  return readFileSync(path.join(GATEWAY, relative), "utf8");
}

test("P06 every fault row points at a guard that is still in the tree", () => {
  for (const row of FAULT_MATRIX) {
    const [file] = row.enforcedAt.split(":");
    assert.ok(existsSync(path.join(GATEWAY, file)), `${row.id} names a missing file: ${file}`);
    const source = read(file);
    assert.ok(
      source.includes(row.symbol),
      `${row.id} expects ${JSON.stringify(row.symbol)} in ${file}; if the guard was renamed, update the row`,
    );
    assert.ok(row.expectation.length > 10, `${row.id} must say what the operator should see`);
  }
});

test("P06 every fault row cites a test that exists under that title", () => {
  for (const row of FAULT_MATRIX) {
    if (row.status === "unavailable") {
      // A row that is honestly uncovered has no test to cite; the note carries the reason
      // and the guard is still checked by the previous test.
      assert.equal(row.citations.length, 0, `${row.id} is unavailable, so it must not pretend to cite a test`);
      continue;
    }
    assert.ok(row.citations.length > 0, `${row.id} has no citation`);
    for (const citation of row.citations) {
      const file = path.join(GATEWAY, citation.file);
      assert.ok(existsSync(file), `${row.id} cites a missing test file: ${citation.file}`);
      const source = readFileSync(file, "utf8");
      assert.ok(
        source.includes(JSON.stringify(citation.title)) || source.includes(`'${citation.title}'`) || source.includes(`\`${citation.title}\``),
        `${row.id} cites a title that no longer exists in ${citation.file}: ${citation.title}`,
      );
    }
  }
});

test("P06 no row claims coverage without naming the counter that stays at zero", () => {
  for (const row of FAULT_MATRIX) {
    if (row.status === "covered" || row.status === "partial") {
      assert.ok(row.zeroEffect.length > 8, `${row.id} must say what must not happen`);
      assert.ok(row.code.length > 0, `${row.id} must name the answer`);
    } else {
      assert.ok(row.note && row.note.length > 8, `${row.id} is ${row.status}, so it has to say why`);
    }
  }
  const ids = FAULT_MATRIX.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "fault ids must be unique");
});

test("P06 the cases the plan lists by name are all in the matrix", () => {
  const { keys } = faultSummary();
  const missing = REQUIRED_KEYS.filter((key) => !keys.includes(key));
  assert.deepEqual(missing, [], "the P06 plan lists these cases and none may be dropped");
  assert.ok(FAULT_MATRIX.length >= 20, "the matrix should keep growing, not shrink");
});

test("P06 a supervisor that never created the target leaves nothing to clean", () => {
  // The one case worth re-running here: it is a pure function over the stop evidence,
  // so it cannot drift behind a fixture the way the queue-level cases can.
  assert.equal(
    ownedCommandStopReason({ endedAt: "2026-11-02T08:00:00.000Z", processStarted: false, cleanupConfirmed: false, reason: "Job supervisor exited 1: running scripts is disabled" }),
    null,
    "a supervisor that never started the target has nothing to clean, so it cannot block the stop",
  );
  assert.equal(
    ownedCommandStopReason({ endedAt: null, processStarted: true, cleanupConfirmed: false, reason: "still running" }),
    "no_end_evidence",
    "a command with no end evidence must be named as such instead of being treated as cleaned",
  );
});
