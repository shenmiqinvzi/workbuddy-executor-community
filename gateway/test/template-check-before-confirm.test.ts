/**
 * The window used to ask for a confirmation tick before it asked the gateway
 * whether the template was valid, so a template the gateway refuses still cost
 * the operator a tick and still wrote a `committed` audit row. These tests pin
 * the read-only check that now runs first: same validator, nothing minted,
 * nothing written.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runProductivityCommand } from "../src/desktop-productivity.js";
import { openProductivityRuntime, PRODUCTIVITY_FILES } from "../src/productivity-runtime.js";
import type { DeliveryExportStore } from "../src/delivery-export.js";
import type { StoredTask } from "../src/task-store.js";

function temporaryDirectory(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "l06-check-"));
}

function store(): DeliveryExportStore {
  const tasks = new Map<string, StoredTask>();
  return {
    get: taskId => tasks.get(taskId),
    listAttempts: () => [],
    listTasksByCreatedCursor: () => ({ tasks: [], anchorFound: true }),
    listTaskEvents: () => ({ events: [], nextEventId: 0 }),
    getContract: () => ({ state: "absent" }),
    reviews: { list: () => [] },
  } as DeliveryExportStore;
}

function runtime() {
  const configDir = temporaryDirectory();
  return { configDir, ...openProductivityRuntime({ configDir, store: store() }) };
}

function body() {
  return {
    schemaVersion: "workbuddy-executor/project-template-2",
    kind: "manual",
    name: "check first",
    description: "the dialog only appears for a save that can succeed",
    project: {
      titleTemplate: "check first",
      objectiveTemplate: "Prove the check runs before the confirmation window.",
      scope: { allowedChanges: [], permittedMetadata: [] },
      requiredChecks: [{ id: "check-1", kind: "semantic", definition: "the record shows the order" }],
      timeoutSeconds: 900,
      maxAttempts: 2,
    },
    selectionSuggestion: null,
    policySuggestion: null,
  };
}

test("template check accepts a body and writes nothing", () => {
  const { commands, configDir } = runtime();
  const outcome = runProductivityCommand(commands, "productivity_template_check", { template: body() });
  assert.equal(outcome.failure, undefined);
  assert.deepEqual(outcome.value, { ok: true });
  assert.equal(fs.existsSync(path.join(configDir, PRODUCTIVITY_FILES.templates)), false, "a check must not create the file");
});

test("template check refuses the same shapes the save refuses", () => {
  const { commands, configDir } = runtime();
  const unknownField = runProductivityCommand(commands, "productivity_template_check", {
    template: { ...body(), project: { ...body().project, forbidden: true } },
  });
  assert.equal(unknownField.failure?.code, "unknown_field");
  assert.match(unknownField.failure?.message ?? "", /forbidden/);

  const noBody = runProductivityCommand(commands, "productivity_template_check", {});
  assert.equal(noBody.failure?.code, "INVALID_REQUEST");

  const missingIdentity = runProductivityCommand(commands, "productivity_template_check", {
    template: body(),
    templateId: "tmpl-00000000",
  });
  assert.equal(missingIdentity.failure?.code, "template_not_found");
  assert.equal(fs.existsSync(path.join(configDir, PRODUCTIVITY_FILES.templates)), false);
});

test("checking a body does not consume a version", () => {
  const { commands } = runtime();
  runProductivityCommand(commands, "productivity_template_check", { template: body() });
  runProductivityCommand(commands, "productivity_template_check", { template: body() });
  const saved = runProductivityCommand(commands, "productivity_template_save", { template: body() });
  assert.equal(saved.failure, undefined);
  assert.equal((saved.value as { template: { templateVersion: number } }).template.templateVersion, 1, "a check must not mint an identity");
});

test("the window checks before it opens the confirmation", async () => {
  const source = await import("node:fs").then(mod => mod.readFileSync(new URL("../desktop/Program.cs", import.meta.url), "utf8"));
  const check = source.indexOf('CallAsync("productivity_template_check"');
  const ticket = source.indexOf('ConfirmationTicket.Local("productivity_template_save"');
  assert.ok(check > 0, "the template save path calls the check");
  assert.ok(ticket > 0, "the template save path still asks for a confirmation");
  assert.ok(check < ticket, "the check runs before the window is shown, not after it");
});
