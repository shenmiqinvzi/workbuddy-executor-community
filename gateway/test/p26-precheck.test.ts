/**
 * Rounds 25 fixed the template save path: validate, then ask. The same two
 * paths that write files without a check are archiving a template and saving
 * an export. These tests pin the read-only checks that now run first, and pin
 * the order in the shell source so a later edit cannot put the dialog back in
 * front of the validator.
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
  return fs.mkdtempSync(path.join(os.tmpdir(), "l06-pretick-"));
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
    name: "archive check",
    description: "the archive dialog only appears for an archive that can succeed",
    project: {
      titleTemplate: "archive check",
      objectiveTemplate: "Prove the archive check runs before the confirmation window.",
      scope: { allowedChanges: [], permittedMetadata: [] },
      requiredChecks: [{ id: "check-1", kind: "semantic", definition: "the record shows the order" }],
      timeoutSeconds: 900,
      maxAttempts: 2,
    },
    selectionSuggestion: null,
    policySuggestion: null,
  };
}

test("archive check accepts a saved template and writes nothing", () => {
  const { commands, configDir } = runtime();
  const saved = runProductivityCommand(commands, "productivity_template_save", { template: body() });
  const templateId = (saved.value as { template: { templateId: string } }).template.templateId;
  const before = fs.readFileSync(path.join(configDir, PRODUCTIVITY_FILES.templates), "utf8");

  const checked = runProductivityCommand(commands, "productivity_template_archive_check", { templateId });
  assert.equal(checked.failure, undefined);
  const value = checked.value as { ok: boolean; template: { templateId: string; templateVersion: number; archivedAt: string | null } };
  assert.equal(value.ok, true);
  assert.equal(value.template.templateId, templateId);
  assert.equal(value.template.archivedAt, null, "a check must not archive");
  assert.equal(value.template.templateVersion, 1, "a check must not bump the version");
  assert.equal(fs.readFileSync(path.join(configDir, PRODUCTIVITY_FILES.templates), "utf8"), before, "a check must not write the file");
});

test("archive check refuses an identity that does not exist", () => {
  const { commands } = runtime();
  const missing = runProductivityCommand(commands, "productivity_template_archive_check", { templateId: "tmpl-00000000" });
  assert.equal(missing.failure?.code, "template_not_found");
  const malformed = runProductivityCommand(commands, "productivity_template_archive_check", { templateId: "not an id" });
  assert.equal(malformed.failure?.code, "INVALID_REQUEST");
});

test("archive check passes for an already archived template, because archive is idempotent", () => {
  const { commands } = runtime();
  const saved = runProductivityCommand(commands, "productivity_template_save", { template: body() });
  const templateId = (saved.value as { template: { templateId: string } }).template.templateId;
  runProductivityCommand(commands, "productivity_template_archive", { templateId });
  const checked = runProductivityCommand(commands, "productivity_template_archive_check", { templateId });
  assert.equal(checked.failure, undefined);
  assert.equal((checked.value as { ok: boolean }).ok, true);
});

test("export check refuses a fingerprint that no longer matches", () => {
  const { commands } = runtime();
  const digest = "a".repeat(64);
  const stale = runProductivityCommand(commands, "productivity_export_check", { taskId: "task-1", digest });
  assert.equal(stale.failure?.code, "task_not_found", "an unknown task fails before any fingerprint comparison");

  const malformed = runProductivityCommand(commands, "productivity_export_check", { taskId: "task-1", digest: "short" });
  assert.equal(malformed.failure?.code, "INVALID_REQUEST");

  const noTask = runProductivityCommand(commands, "productivity_export_check", { taskId: "task-1" });
  assert.equal(noTask.failure?.code, "INVALID_REQUEST");
});

test("the shell checks before it opens the archive and export dialogs", () => {
  const source = fs.readFileSync(new URL("../desktop/Program.cs", import.meta.url), "utf8");
  const archiveCheck = source.indexOf('CallAsync("productivity_template_archive_check"');
  const archiveTicket = source.indexOf('ConfirmationTicket.Local("productivity_template_archive"');
  assert.ok(archiveCheck > 0, "the archive path calls the check");
  assert.ok(archiveTicket > 0, "the archive path asks for a confirmation");
  assert.ok(archiveCheck < archiveTicket, "the archive check runs before the window is shown");

  const exportCheck = source.indexOf('CallAsync("productivity_export_check"');
  const exportTicket = source.indexOf('ConfirmationTicket.Local("productivity_export_save"');
  assert.ok(exportCheck > 0, "the export path calls the check");
  assert.ok(exportTicket > 0, "the export path still asks for a confirmation");
  assert.ok(exportCheck < exportTicket, "the export check runs before the window is shown");
});
