import assert from "node:assert/strict";
import test from "node:test";
import { desktopCommandHandler } from "../scripts/workbench-desktop-commands.mjs";
import { validateProjectTemplate, type ProjectTemplate } from "../src/project-template.js";

const NOW = new Date("2026-11-07T09:00:00.000Z");

test("manual refresh is a parameterless private action and does not change how later catalog reads run", async () => {
  const calls: string[] = [];
  const handle = desktopCommandHandler({ catalog: async (mode = "read") => { calls.push(mode); return {}; } });
  await handle("catalog", {});
  await handle("catalog_refresh", {});
  await assert.rejects(handle("catalog_refresh", { model: "forged" }));
  await assert.rejects(handle("catalog", { mode: "refresh" }));
  await handle("catalog", {});
  assert.deepEqual(calls, ["read", "refresh", "read"]);
});

function templateInput(): Record<string, unknown> {
  return {
    name: "front-end copy fix",
    description: "a synthetic template",
    kind: "manual",
    project: {
      titleTemplate: "rewrite one heading",
      objectiveTemplate: "Split the sample page heading into two lines.",
      scope: { allowedChanges: ["src/app.ts"], permittedMetadata: ["package.json"] },
      requiredChecks: [{ id: "typecheck", kind: "command", definition: JSON.stringify({ executable: process.execPath, args: ["--version"], cwd: process.cwd(), timeoutSeconds: 60, inputs: ["package.json"] }) }],
      timeoutSeconds: 900,
      maxAttempts: 2,
    },
    selectionSuggestion: { executorId: "dsh", connectionId: "conn-1", providerId: "prov-1", modelId: "model-a", reasoningEffort: "medium" },
  };
}

function built(): ProjectTemplate {
  const result = validateProjectTemplate(templateInput(), { now: NOW });
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  return result.template;
}

/** A session that reports one stored policy row, exactly like the host does. */
function handler(template: ProjectTemplate | null, maxTimeoutSeconds = 300) {
  const session = { catalog: async () => ({ policy: { maxAttempts: 3, maxTimeoutSeconds } }) };
  const productivity = { sources: { templates: { versions: () => (template ? [template] : []) } } };
  return desktopCommandHandler(session as never, null, null, null, null, productivity as never);
}

type Draft = { draft: { contract: { timeoutSeconds: number }; budget: { timeout: { clamped: boolean } } } };

test("template instantiation reads the deadline ceiling from the stored policy, not the request", async () => {
  const template = built();
  const draft = await (handler(template))("productivity_template_instantiate", { templateId: template.templateId, workspaceId: "ws-1" }) as Draft;
  assert.equal(draft.draft.contract.timeoutSeconds, 300, "a 900-second preset is clamped to the 300-second policy");
  assert.equal(draft.draft.budget.timeout.clamped, true);
});

test("a template preset below the policy is kept as written", async () => {
  const template = built();
  const draft = await (handler(template, 1200))("productivity_template_instantiate", { templateId: template.templateId, workspaceId: "ws-1" }) as Draft;
  assert.equal(draft.draft.contract.timeoutSeconds, 900);
});

test("an unknown template identity is refused instead of inventing a draft", async () => {
  await assert.rejects(() => (handler(null))("productivity_template_instantiate", { templateId: "tmpl-unknown-0001", workspaceId: "ws-1" }),
    (error: { code?: string }) => error.code === "TEMPLATE_NOT_FOUND");
});

test("the request cannot carry its own deadline or policy override", async () => {
  const template = built();
  await assert.rejects(() => (handler(template))("productivity_template_instantiate", {
    templateId: template.templateId, workspaceId: "ws-1", policyMaxTimeoutSeconds: 86_400, timeoutSeconds: 86_400,
  }));
});

test("a malformed workspace or template identity is refused before any read", async () => {
  const template = built();
  await assert.rejects(() => (handler(template))("productivity_template_instantiate", { templateId: "not-a-template", workspaceId: "ws-1" }));
  await assert.rejects(() => (handler(template))("productivity_template_instantiate", { templateId: template.templateId, workspaceId: "" }));
});

test("loading a template accepts only its identity and an absolute target before reading the model catalog", async () => {
  let catalogs = 0, versions = 0;
  const session = { catalog: async () => { catalogs++; return { policy: { maxAttempts: 2, maxTimeoutSeconds: 300 } }; } };
  const productivity = { sources: { templates: { versions: () => { versions++; return []; } } } };
  const route = desktopCommandHandler(session as never, null, null, null, null, productivity as never);
  const load = { templateId: "tmpl-synthetic", workspace: process.cwd() };
  for (const invalid of [
    { ...load, workspaceId: "old" }, { ...load, workspace: "relative" }, { ...load, workspace: load.workspace + "\n" },
    { ...load, templateId: "../../file" }, { ...load, modelKey: "remembered" }, { ...load, policyMaxAttempts: 5 },
    { ...load, confirmationId: "never" }, { ...load, sessionId: "last" }, { ...load, taskId: "last" },
  ]) await assert.rejects(() => route("productivity_template_load", invalid));
  assert.equal(catalogs, 0);
  assert.equal(versions, 0);
  await assert.rejects(() => route("productivity_template_load", load), { code: "TEMPLATE_NOT_FOUND" });
  assert.equal(versions, 1);
  const unavailable = desktopCommandHandler(session as never);
  await assert.rejects(() => unavailable("productivity_template_load", load), /Unsupported desktop command/);
});

test("preview and status return the session value untouched, warnings and retryable included", async () => {
  const warnings = [{ code: "scope_not_declared", message: "允许修改范围为空：派工后按只读执行。" }];
  const draft = { draftId: "draft-1", digest: "a".repeat(64), draft: { contract: { timeoutSeconds: 300 }, warnings } };
  const receipt = { requestId: "req-1", taskId: "task-1", operationId: "op-1", state: "failed", code: "DESKTOP_PROMPT_NOT_SENT", message: "连接断开，未派工。", retryable: true };
  const session = {
    preview: (parameters: unknown) => ({ ...draft, echoed: parameters }),
    receipt: (requestId: string) => ({ ...receipt, requestId }),
    catalog: async () => ({ policy: { maxAttempts: 3, maxTimeoutSeconds: 300 } }),
  };
  const route = desktopCommandHandler(session as never, null, null, null, null, null);
  const previewed = await route("preview", { taskId: "task-1" }) as typeof draft & { echoed: unknown };
  // The transport must not reshape: a warning dropped here is a warning the user
  // never sees, and a receipt without `retryable` invites a blind resend.
  assert.deepEqual(previewed.draft.warnings, warnings);
  assert.deepEqual(previewed.echoed, { taskId: "task-1" });
  const status = await route("status", { requestId: "req-1" }) as typeof receipt;
  assert.equal(status.retryable, true);
  assert.equal(status.code, "DESKTOP_PROMPT_NOT_SENT");
  assert.equal(status.requestId, "req-1");
  await assert.rejects(() => route("status", {}));
});
