/**
 * L06 page formatter tests.
 *
 * The productivity page is plain ESM whose rendering helpers are pure functions
 * over server views. These tests import the module without a DOM and assert the
 * presentation rules the acceptance line asks for: an unmeasured value is never
 * printed as zero, an unknown reason is never guessed, and the view never
 * creates markup from user text.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  LAYER_LABELS,
  REASON_LABELS,
  exportSummaryLines,
  formatBytes,
  limitationLines,
  nextActionLine,
  readinessLines,
  reasonLabel,
  templateKindLabel,
  templateLine,
} from "../workbench/productivity.mjs";

test("productivity page: unmeasured numbers render as NA, never as 0", () => {
  assert.equal(formatBytes(null), "NA");
  assert.equal(formatBytes(undefined), "NA");
  assert.equal(formatBytes(Number.NaN), "NA");
  assert.equal(formatBytes(-1), "NA");
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.00 MiB");
});

test("productivity page: every stored reason has a label, and an unknown code is shown as-is", () => {
  assert.deepEqual(Object.keys(REASON_LABELS).sort(), ["deadline", "failed", "input_requested", "needs_review"]);
  assert.equal(reasonLabel("input_requested"), "等待用户信息");
  assert.equal(reasonLabel("needs_review"), "停止待验收");
  assert.equal(reasonLabel("something_new"), "something_new");
  assert.equal(reasonLabel(null), "NA");
  assert.equal(templateKindLabel("manual"), "手动模板");
  assert.equal(templateKindLabel("policy-suggestion"), "政策建议（未启用）");
  assert.equal(templateKindLabel("auto"), "NA");
});

test("productivity page: a template line names its version, kind, checks and archival", () => {
  const line = templateLine({ name: "前端小修", templateVersion: 2, kind: "manual", checks: 3, archivedAt: null });
  assert.equal(line, "前端小修 · v2 · 手动模板 · 3 项检查");
  const archived = templateLine({ name: "旧模板", templateVersion: 1, kind: "policy-suggestion", checks: 0, archivedAt: "2026-11-05T12:00:00.000Z" });
  assert.equal(archived, "旧模板 · v1 · 政策建议（未启用） · 0 项检查 · 已归档");
  assert.equal(templateLine(null), "NA");
});

test("productivity page: the export preview states size, whitelist and redactions", () => {
  const lines = exportSummaryLines({
    taskId: "task-1",
    digest: "a".repeat(64),
    bytes: 2048,
    bytesLimit: 4 * 1024 * 1024,
    whitelist: ["task", "contract"],
    evidenceTypes: ["attempt", "check:command"],
    redactionCount: 2,
  });
  assert.equal(lines.length, 6);
  assert.ok(lines[0]?.includes("task-1"));
  assert.ok(lines[1]?.includes("a".repeat(64)));
  assert.ok(lines[2]?.includes("2.0 KiB") && lines[2].includes("4.00 MiB"));
  assert.ok(lines[3]?.includes("2"));
  assert.ok(lines[4]?.includes("attempt"));
  assert.ok(lines[5]?.includes("2"));

  const missing = exportSummaryLines({ taskId: "task-2" });
  assert.ok(missing[0]?.includes("task-2"));
  assert.ok(missing[1]?.includes("NA"));
  assert.ok(missing[2]?.includes("NA"));
  assert.equal(exportSummaryLines(null)[0], "NA");
});

test("productivity page: an empty limitation list says so instead of implying there are none", () => {
  const empty = limitationLines({ limitations: [] });
  assert.equal(empty.length, 1);
  assert.match(empty[0], /不等于没有限制/);
  assert.deepEqual(limitationLines({ limitations: ["白名单字段", "同一份快照"] }), ["白名单字段", "同一份快照"]);
  assert.equal(limitationLines(null).length, 1);
});

test("productivity page: rendering never builds markup from user text", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "..", "workbench", "productivity.mjs"), "utf8");
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), false);
  // The one HTML sink a page could use is `text`, which sets textContent.
  assert.match(source, /node\.textContent = String\(value\)/);
});


test("productivity page: every readiness layer is printed with its own state, never collapsed", () => {
  const report = {
    layers: [
      { layer: "toolResponsive", state: "ready", observedAt: "2026-11-15T00:00:00.000Z", facts: {}, missing: [] },
      { layer: "nativeOnline", state: "blocked", observedAt: "2026-11-15T00:00:00.000Z", facts: {}, missing: [], reason: "the native bridge is offline" },
      { layer: "projectSessionDispatchable", state: "unknown", observedAt: "2026-11-15T00:00:00.000Z", facts: {}, missing: ["desktop app"] },
      { layer: "candidateDeployed", state: "absent", observedAt: "2026-11-15T00:00:00.000Z", facts: {}, missing: [] },
      { layer: "desktopPageReady", state: "ready", observedAt: "2026-11-15T00:00:00.000Z", facts: {}, missing: [] },
    ],
    nextAction: { layer: "nativeOnline", action: "start the native bridge" },
  };
  const lines = readinessLines(report);
  assert.equal(lines.length, 5);
  assert.match(lines[0], /工具通道：就绪/);
  assert.match(lines[1], /原生在线：受阻：the native bridge is offline/);
  assert.match(lines[2], /项目会话可派工：未知；缺 desktop app/);
  assert.match(lines[3], /候选已部署：不存在/);
  assert.equal(Object.keys(LAYER_LABELS).length, 5);
  assert.equal(nextActionLine(report), "下一步（原生在线）：start the native bridge");
  assert.equal(nextActionLine({ layers: [], nextAction: null }), "没有需要先处理的层。");
  assert.deepEqual(readinessLines(null), ["NA"]);
});

test("productivity page: saving an export is handed to the desktop shell and the page never writes a file", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "..", "workbench", "productivity.mjs"), "utf8");
  assert.match(source, /desktop\.request\("productivity_export_save", \{ taskId: previewBody\.taskId, digest: previewBody\.digest \}\)/);
  assert.match(source, /页面不写文件|页面不会自己写文件/);
  assert.equal(/fetch\([^)]*method:\s*["']POST/.test(source), false, "the page keeps its GET-only surface");
});

test("productivity page: template saving, archiving and the notification switch are handed to the desktop shell", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, "..", "workbench", "productivity.mjs"), "utf8");
  // Three write-shaped actions exist on the host; the page only forwards them.
  assert.match(source, /desktop\.request\("productivity_template_save", templateId \? \{ template: body, templateId \} : \{ template: body \}\)/);
  assert.match(source, /desktop\.request\("productivity_template_archive", \{ templateId \}\)/);
  assert.match(source, /desktop\.request\("productivity_notification_config", \{ config: next \}\)/);
  // Archiving takes two deliberate clicks; the page never archives on one.
  assert.match(source, /button\.textContent = "确认归档"/);
  assert.match(source, /再点一次「确认归档」/);
  // Without a desktop shell the buttons say so instead of writing locally.
  assert.match(source, /保存模板只能在桌面窗口里做/);
  assert.match(source, /通知开关只能在桌面窗口里改/);
  // The template body is parsed, never evaluated, and nothing is written here.
  assert.match(source, /body = JSON\.parse\(text\)/);
  assert.equal(/eval\(|new Function\(/.test(source), false, "a pasted template is parsed, never executed");
  assert.equal(/writeFile|appendFile|createWriteStream/.test(source), false, "the page has no file writer");
});
