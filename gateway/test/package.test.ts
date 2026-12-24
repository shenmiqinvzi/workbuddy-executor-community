import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { readZip } from "./support/read-zip.mjs";
import { MIRRORED_DOCS, assertBuildIsFresh, assertSafeContent, collectReleaseFiles, createPackage, createSkillPackage } from "../scripts/package.mjs";
import { createDesktopPackage } from "../scripts/package-desktop.mjs";


async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workbuddy-package-test-"));
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const files: Record<string, string> = {
    "README.md": "# Fixture\n",
    ".env.example": "WORKBUDDY_BACKEND=desktop-acp\nWORKBUDDY_GATEWAY_PASSWORD=\n",
    ".gitignore": "data/\n.env\n",
    "package.json": JSON.stringify({ name: "codex-workbuddy-gateway", version: "0.2.0" }),
    "package-lock.json": "{}\n",
    "tsconfig.json": "{}\n",
    "src/server.ts": "export {};\n",
    "src/persistent-service.ts": "export {};\n",
    "src/service-cli.ts": "export {};\n",
    "src/native-desktop-trigger.ts": "export {};\n",
    "src/native-windows-layout.ts": "export {};\n",
    "dist/native-windows-layout.js": "export {};\n",
    "dist/native-windows-layout.d.ts": "export {};\n",
    "dist/server.js": "export {};\n",
    "dist/desktop-worker-cli.js": "export {};\n",
    "dist/persistent-service.js": "export {};\n",
    "dist/service-cli.js": "export {};\n",
    "dist/native-desktop-trigger.js": "export {};\n",
    "bin/workbuddy-gateway": "#!/bin/sh\nexit 0\n",
    "bin/workbuddy-worker": "#!/bin/sh\nexit 0\n",
    "bin/workbuddy-service": "#!/bin/sh\nexit 0\n",
    "docs/QUEUE_WORKER.md": "# Queue\n",
    "docs/USER_ACCEPTANCE.md": "# Pending\n",
    "docs/CODEX_WORKFLOW.md": "# Supervision\n",
    "docs/native-stop-verification.json": '{"scope":"Synthetic public validation fixture"}\n',
    "scripts/bounded-job.ps1": "# owned job runner fixture\n",
    "scripts/package.mjs": "// Fixture packaging source\n",
    "scripts/install-skill.mjs": "// Fixture installer\n",
    "scripts/agent-hub-call.mjs": "// Hub MCP client\n",
    "skills/workbuddy-executor/SKILL.md": "---\nname: workbuddy-executor\ndescription: Delegate to desktop WorkBuddy.\n---\n# Skill\n",
    "skills/workbuddy-executor/agents/openai.yaml": "interface:\n  display_name: WorkBuddy\n",
    "skills/workbuddy-executor/references/execution.md": "# Execution\n",
    "skills/workbuddy-executor/references/dispatch.md": "# Dispatch\n",
    "skills/workbuddy-executor/references/setup.md": "# Setup\n",
    "skills/workbuddy-executor/references/agent-hub.md": "# Hub\n",
    "skills/workbuddy-executor/private-log.md": "private task history\n",
    "skills/unrelated/SKILL.md": "unrelated personal skill\n",
    "bin/deepseek-gateway": "#!/bin/sh\nexit 0\n",
    "docs/DEEPSEEK.md": "# Harness bridge\n",
    "scripts/install-deepseek-skill.mjs": "// Skill installer\n",
    "scripts/install-deepseek-plugin.mjs": "// Native plugin installer\n",
    "scripts/deepseek-call.mjs": "// Real MCP client\n",
    "skills/deepseek-executor/SKILL.md": "---\nname: deepseek-executor\ndescription: Delegate to Harness.\n---\n# Skill\n",
    "skills/deepseek-executor/references/setup.md": "# Setup\n",
    "skills/deepseek-executor/private-log.md": "private history\n",
    "deepseek-plugin/private-registration.json": "private connection data\n",
    ".env": "private configuration\n",
    "data/tasks.sqlite": "private database\n",
    "data/runs/run.json": "private execution events\n",
    "data/persistent-service.json": "private worker session registration\n",
    "data/persistent-service-status.json": "private daemon heartbeat\n",
    "data/service-logs/stdout.log": "private daemon logs\n",
    "docs/private-log.md": "private notes\n",
    "src/private.log": "private log\n",
    "outputs/old.zip": "private archive\n",
    "node_modules/private/index.js": "private dependency\n",
  };
  for (const name of ["server", "client", "store", "coordinator", "evidence"]) {
    files[`src/deepseek-${name}.ts`] = "export {};\n";
    files[`dist/deepseek-${name}.js`] = "export {};\n";
  }
  for (const name of ["operation-recovery", "recovery-console", "recovery-cli", "run-evidence"]) { files[`src/${name}.ts`] = "export {};\n"; files[`dist/${name}.js`] = "export {};\n"; }
  files["bin/workbuddy-recovery.cmd"] = "@echo off\n"; files["docs/OPERATION_RECOVERY.md"] = "Recovery guide\n";
  files["docs/DUAL_EXECUTOR.md"] = "# Dual executor\n";
  files["src/master-tasks.ts"] = "export {};\n";
  for (const name of ["preview-cli", "preview-page"]) {
    files[`src/${name}.ts`] = "export {};\n";
    files[`dist/${name}.js`] = "export {};\n";
  }
  files["dist/master-tasks.js"] = "export {};\n";
  files["src/workspace-protection.ts"] = "export {};\n"; files["dist/workspace-protection.js"] = "export {};\n"; files["dist/workspace-protection.d.ts"] = "export {};\n";
  files["scripts/dsh-host-check.mjs"] = "// isolated host verification fixture\n";
  files["scripts/plan.mjs"] = "// local plan authorization fixture\n";
  files["scripts/resource-source-acceptance.mjs"] = "// read-only real-source acceptance fixture\n";
  for (const name of ["candidate-installation", "delivery-baseline", "live-acceptance-fixture", "automation", "dual-executor", "service-control", "master-tasks"]) files[`scripts/${name}.mjs`] = "// read-only delivery tool fixture\n";
  for (const [prefix, suffix] of [["src", "ts"], ["dist", "js"], ["dist", "d.ts"]]) files[`${prefix}/installation-readiness.${suffix}`] = "export {};\n";
  // The installed candidate diagnoses itself and bootstraps its own dependencies,
  // so both entry points and their sources are part of the release contract.
  files["scripts/readiness.mjs"] = "// read-only readiness fixture\n";
  files["scripts/bootstrap.mjs"] = "// bounded bootstrap fixture\n";
  // The first-run guidance points at this initializer, so it ships with the release.
  files["scripts/init-state.mjs"] = "// task database initializer fixture\n";
  for (const name of ["readiness", "installation-bootstrap"]) for (const [prefix, suffix] of [["src", "ts"], ["dist", "js"]]) files[`${prefix}/${name}.${suffix}`] = "export {};\n";
  for (const name of ["installation-dependencies", "installation-rollback"]) for (const [prefix, suffix] of [["src", "ts"], ["dist", "js"], ["dist", "d.ts"]]) files[`${prefix}/${name}.${suffix}`] = "export {};\n";
  for (const name of ["automation", "automation-http", "automation-cli"]) for (const [prefix, suffix] of [["src", "ts"], ["dist", "js"]]) files[`${prefix}/${name}.${suffix}`] = "export {};\n";
  for (const name of ["dsh-bindings", "dsh-client", "dsh-coordinator", "dsh-runtime", "dsh-rate-verifier", "dsh-inspect", "plan"]) { files[`src/${name}.ts`] = "export {};\n"; files[`dist/${name}.js`] = "export {};\n"; files[`dist/${name}.d.ts`] = "export {};\n"; }
  for (const name of ["desktop-template", "desktop-isolation-checks", "desktop-isolation", "desktop-worktrees", "desktop-dispatch", "desktop-dispatch-journal", "desktop-dispatch-runtime", "desktop-control", "desktop-control-journal", "desktop-control-runtime"]) { files[`src/${name}.ts`] = "export {};\n"; files[`dist/${name}.js`] = "export {};\n"; files[`dist/${name}.d.ts`] = "export {};\n"; }
  for (const name of ["contracts", "store", "workbuddy", "engine", "http", "client", "ui", "cli", "mcp"]) {
    files[`src/platform/${name}.ts`] = "export {};\n";
    files[`dist/platform/${name}.js`] = "export {};\n";
    files[`dist/platform/${name}.d.ts`] = "export {};\n";
  }
  for (const name of ["bin/agent-hub", "bin/agent-hub-mcp", "docs/AGENT_HUB.md", "docs/AGENT_HUB_DESIGN.md"]) files[name] = "fixture\n";
  files["data/platform/api-token"] = "private platform token fixture\n";
  for(const name of ["WINDOWS_ENV.example","RESTORE.md","scripts/zip.mjs","scripts/verify-release.mjs","scripts/setup.mjs","scripts/doctor.mjs","scripts/deployment-check.mjs","scripts/schema-report.mjs","scripts/workbuddy-inspect.mjs","bin/workbuddy-gateway.cmd","docs/INSTALL_WINDOWS.md","docs/DEPLOYMENT_ACCEPTANCE.md","test/support/typescript-loader.mjs","test/support/read-zip.mjs","test/support/selected-model-client.ts",
    ...["deployment-paths","deployment-safety","deployment-acceptance","setup","doctor","inspect-task"].flatMap(name=>[`src/${name}.ts`,`dist/${name}.js`])])files[name]="fixture\n";
  files["dist/platform/client.d.ts"] = "export {};\n";
  for (const name of ["index.mjs", "adapter.mjs", "events.mjs", "transport.mjs", "private-path.mjs", "private-path.d.mts", "package.json", "cordis.patch.yml", "README.md", "test/adapter.test.mjs", "test/events.test.mjs", "test/transport.test.mjs"]) files[`deepseek-plugin/${name}`] = "fixture\n";
  for (const name of ["index.html", "master-view.mjs", "master-view.css", "style.css", "app.mjs", "auto-refresh.mjs", "resources.mjs", "resources-source.mjs", "resources-model.mjs", "resources.css", "model.mjs", "task-link.mjs", "dispatch.mjs", "check-editor.mjs", "draft-templates.mjs", "plan-reference.mjs", "dispatch.css", "attention.mjs", "worktrees.mjs", "worktrees.css", "scenarios.mjs", "scenarios.css", "controls.mjs", "memory.mjs", "stage-plans.mjs", "controls.css", "http-source.mjs", "demo-source.mjs", "statistics.mjs", "statistics.css", "productivity.mjs", "productivity.css", "automation.mjs", "automation.css", "fonts/plex-sans.woff2", "fonts/plex-mono.woff2", "fonts/ibmplexsans-OFL.txt", "fonts/ibmplexmono-OFL.txt"]) files[`workbench/${name}`] = "synthetic workbench asset\n";
  for (const name of ["workbench-assets", "workbench-panel"]) for (const suffix of ["src/", "dist/"]) files[`${suffix}${name}.${suffix === "src/" ? "ts" : "js"}`] = "export {};\n";
  for (const name of ["WorkBuddy.Workbench.csproj","Program.cs","ConfirmationController.cs","DesktopProductivityConfirmation.cs","DesktopStageConfirmation.cs","DesktopMemoryConfirmation.cs","DesktopWorkflowConfirmation.cs","DesktopFeedbackConfirmation.cs","DesktopPolicy.cs","DesktopCommands.cs","DesktopControlPolicy.cs","StartupProgress.cs","GatewayDependencies.cs","app.manifest","workbench.ico","packages.lock.json","WEBVIEW2-LICENSE.txt","test/PolicyTests.csproj","test/Program.cs","test/StagePlanTests.cs","test/MemoryTests.cs","test/ReworkPermissionTests.cs","test/WorkflowTests.cs","test/FeedbackTests.cs"]) files[`desktop/${name}`] = "synthetic desktop source fixture\n";
  for (const name of ["build-desktop", "open-workbench", "open-workbench-router", "workbench-desktop-host", "workbench-desktop-commands", "workbench-dispatch-worker", "workbench-control-worker", "workbench-read-store", "package-desktop"]) files[`scripts/${name}.mjs`] = "export {};\n";
  files["desktop/app/private.dll"] = "must not enter the source gateway archive";
  files["workbench/private-notes.mjs"] = "private notes that must not ship\n";
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(source, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  // The acceptance inputs live beside the gateway in a real checkout, so the release
  // mirrors them from the parent directory. The fixture keeps that shape instead of
  // growing a second copy inside the gateway tree.
  for (const name of ["docs/ACCEPTANCE.md", "docs/FRONTEND_TASK_PANEL_DESIGN.md", "docs/forward/ACCEPTANCE_MATRIX.md", "docs/forward/SCENARIO_INDEX.md"]) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, `# mirrored fixture ${name}\n`);
  }
  return { root, source, output };
}

test("release archive uses a file allowlist and hashes every included file", async () => {
  const value = await fixture();
  try {
    const selected = await collectReleaseFiles(value.source);
    assert.ok(selected.includes("docs/native-stop-verification.json"), "the public validation summary linked by the install guide belongs in the archive");
    assert.ok(selected.includes("src/server.ts"));
    for (const name of ["bin/workbuddy-recovery.cmd", "docs/OPERATION_RECOVERY.md", "dist/operation-recovery.js", "dist/recovery-cli.js"]) assert.ok(selected.includes(name), name);
    for(const name of ["WINDOWS_ENV.example","scripts/setup.mjs","scripts/doctor.mjs","scripts/deployment-check.mjs","scripts/zip.mjs","bin/workbuddy-gateway.cmd","docs/INSTALL_WINDOWS.md","docs/DEPLOYMENT_ACCEPTANCE.md"])assert.ok(selected.includes(name),name);
    assert.ok(selected.includes(".env.example"));
    assert.ok(selected.includes("docs/CODEX_WORKFLOW.md"));
    assert.ok(selected.includes("scripts/resource-source-acceptance.mjs"), "the read-only real-source acceptance tool must ship with the gateway");
    assert.ok(selected.includes("bin/workbuddy-worker"));
    assert.ok(selected.includes("dist/desktop-worker-cli.js"));
    assert.ok(selected.includes("dist/native-windows-layout.js"));
    for (const filename of ["bin/workbuddy-service", "dist/persistent-service.js", "dist/service-cli.js", "dist/native-desktop-trigger.js"]) assert.ok(selected.includes(filename));
    assert.ok(selected.includes("docs/QUEUE_WORKER.md"));
    for (const name of ["bin/agent-hub", "bin/agent-hub-mcp", "docs/AGENT_HUB.md", "src/platform/engine.ts", "dist/platform/cli.js", "dist/platform/ui.js"]) assert.ok(selected.includes(name), name);
    assert.ok(!selected.some((name: string) => /^(?:data|outputs|node_modules)\//.test(name)));
    assert.ok(!selected.includes(".env"));
    for (const file of ["workbench/index.html", "workbench/fonts/plex-sans.woff2", "workbench/fonts/ibmplexsans-OFL.txt", "dist/workbench-assets.js", "dist/workbench-panel.js"]) assert.ok(selected.includes(file), file);
    for (const file of ["workbench/memory.mjs", "workbench/stage-plans.mjs", "workbench/controls.mjs", "workbench/controls.css", "workbench/attention.mjs", "scripts/workbench-control-worker.mjs", "dist/desktop-control-runtime.js"]) assert.ok(selected.includes(file), file);
    assert.ok(!selected.includes("workbench/private-notes.mjs"));
  assert.ok(selected.includes("workbench/plan-reference.mjs"));
    assert.ok(!selected.includes("desktop/app/private.dll"));
    assert.ok(selected.includes("scripts/workbench-read-store.mjs"));
    assert.ok(selected.includes("desktop/packages.lock.json"));
    for (const name of ["DesktopStageConfirmation", "DesktopMemoryConfirmation", "DesktopWorkflowConfirmation",
      "DesktopFeedbackConfirmation", "test/FeedbackTests",
      "test/StagePlanTests", "test/MemoryTests", "test/ReworkPermissionTests", "test/WorkflowTests"])
      assert.ok(selected.includes("desktop/"+name+".cs"),name);
    assert.ok(!selected.includes("docs/private-log.md"));
    assert.ok(!selected.includes("src/private.log"));
    assert.ok(selected.includes("skills/workbuddy-executor/SKILL.md"));
    assert.ok(!selected.includes("skills/workbuddy-executor/private-log.md"));
    assert.ok(!selected.includes("skills/unrelated/SKILL.md"));

    const result = await createPackage(value.source, value.output, "0.2.0");
    const listing = [...(await readZip(result.archive)).keys()];
    const prefix = "codex-workbuddy-gateway-v0.2.0/";
    const files = listing.filter((name) => name && !name.endsWith("/")).map((name) => name.slice(prefix.length));
    // The archive also mirrors the design documents the matrix reads from beside the gateway.
    assert.deepEqual(files.sort(), [...selected, ...MIRRORED_DOCS, "RELEASE_MANIFEST.json"].sort());
    const manifest = JSON.parse(await fs.readFile(result.manifest, "utf8"));
    assert.equal(manifest.videoAcceptance, "pending_user_verification");
    for (const entry of manifest.files) {
      const origin = MIRRORED_DOCS.includes(entry.path) ? value.root : value.source;
      const bytes = await fs.readFile(path.join(origin, entry.path));
      assert.equal(entry.sha256, crypto.createHash("sha256").update(bytes).digest("hex"));
      assert.equal(entry.bytes, bytes.length);
    }
    const digest = crypto.createHash("sha256").update(await fs.readFile(result.archive)).digest("hex");
    assert.equal(result.sha256, digest);
    assert.equal(await fs.readFile(result.checksum, "utf8"), `${digest}  ${path.basename(result.archive)}\n`);
    await assert.rejects(createPackage(value.source, value.output, "0.2.0"), /overwrite/);
    assert.ok((await fs.stat(result.archive)).size > 0);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("release collection requires the service wrapper, complete native runtime and local preview", async () => {
  const value = await fixture();
  try {
    for (const relative of ["bin/workbuddy-service", "dist/persistent-service.js", "dist/service-cli.js",
      "dist/native-desktop-trigger.js", "src/preview-page.ts", "src/preview-cli.ts", "dist/preview-page.js", "dist/preview-cli.js"]) {
      const filename = path.join(value.source, relative);
      const content = await fs.readFile(filename);
      await fs.rm(filename);
      await assert.rejects(collectReleaseFiles(value.source), new RegExp(`Missing release file ${relative.replaceAll(".", "\\.")}`));
      await fs.writeFile(filename, content);
    }
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("each resource page asset is required in a release", async () => {
  const value = await fixture();
  try {
    for (const name of ["resources.mjs", "resources-source.mjs", "resources-model.mjs", "resources.css"]) {
      const filename = path.join(value.source, "workbench", name);
      const content = await fs.readFile(filename);
      await fs.rm(filename);
      await assert.rejects(collectReleaseFiles(value.source), /Missing release file workbench\/resources/);
      await fs.writeFile(filename, content);
    }
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("standalone skill archive contains only the portable instruction files", async () => {
  const value = await fixture();
  try {
    const result = await createSkillPackage(value.source, value.output, "0.3.1");
    const listing = [...(await readZip(result.archive)).keys()];
    assert.deepEqual(listing.sort(), ["workbuddy-executor/SKILL.md", "workbuddy-executor/agents/openai.yaml", "workbuddy-executor/references/setup.md", "workbuddy-executor/references/agent-hub.md", "workbuddy-executor/references/execution.md", "workbuddy-executor/references/dispatch.md"].sort());
    assert.equal(result.sha256, crypto.createHash("sha256").update(await fs.readFile(result.archive)).digest("hex"));
    await assert.rejects(createSkillPackage(value.source, value.output, "0.3.1"), /overwrite/);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("complete release includes every Harness component but excludes private plugin files", async () => {
  const value = await fixture();
  try {
    const selected = await collectReleaseFiles(value.source);
    for (const name of ["bin/deepseek-gateway", "src/deepseek-evidence.ts", "dist/deepseek-server.js", "scripts/install-deepseek-plugin.mjs", "scripts/deepseek-call.mjs", "skills/deepseek-executor/SKILL.md", "docs/DEEPSEEK.md", "deepseek-plugin/index.mjs", "deepseek-plugin/test/adapter.test.mjs"]) assert.ok(selected.includes(name), name);
    assert.ok(!selected.includes("deepseek-plugin/private-registration.json"));
    assert.ok(!selected.includes("skills/deepseek-executor/private-log.md"));
    await fs.rm(path.join(value.source, "deepseek-plugin/adapter.mjs"));
    await assert.rejects(collectReleaseFiles(value.source), /Missing release file deepseek-plugin\/adapter.mjs/);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("standalone Harness skill archive includes instructions only and refuses unknown skills", async () => {
  const value = await fixture();
  try {
    const result = await createSkillPackage(value.source, value.output, "0.5.0", "deepseek-executor");
    const names = [...(await readZip(result.archive)).keys()];
    assert.deepEqual(names.sort(), ["deepseek-executor/SKILL.md", "deepseek-executor/references/setup.md"].sort());
    assert.equal(result.files, 2);
    assert.equal(result.sha256, crypto.createHash("sha256").update(await fs.readFile(result.archive)).digest("hex"));
    await assert.rejects(createSkillPackage(value.source, value.output, "0.5.0", "unrelated"), /Unknown distributable skill/);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("every fixture a shipped test imports travels with it", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const gateway = path.dirname(here);
  const selected = new Set(await collectReleaseFiles(gateway));
  const tests = (await fs.readdir(here)).filter(name => name.endsWith(".test.ts"));
  assert.ok(tests.length > 50, "the suite is larger than a handful of files");
  const missing: string[] = [];
  for (const name of tests) {
    if (!selected.has(`test/${name}`)) continue; // this file is not shipped either
    const body = await fs.readFile(path.join(here, name), "utf8");
    for (const match of body.matchAll(/from "\.\/support\/([A-Za-z0-9._-]+)"/g)) {
      // TypeScript sources import the emitted name; the file on disk carries the source
      // extension, so both spellings count as the same fixture.
      const specifier = match[1] ?? "";
      const head = specifier.replace(/\.(?:js|mjs|ts)$/, "");
      const candidates = [`test/support/${head}.ts`, `test/support/${head}.mjs`, `test/support/${specifier}`];
      if (!candidates.some(candidate => selected.has(candidate))) missing.push(`${name} -> test/support/${head}`);
    }
  }
  assert.deepEqual(missing, [], "a test that ships must be able to resolve its own fixture");
});

test("release collection rejects symlinks so files cannot escape the allowlist", async () => {
  const value = await fixture();
  try {
    await fs.symlink(path.join(value.source, ".env"), path.join(value.source, "src", "leak.ts"));
    await assert.rejects(collectReleaseFiles(value.source), /symbolic link/);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("release refuses a populated example secret and removes partial output", async () => {
  const value = await fixture();
  try {
    await fs.writeFile(path.join(value.source, ".env.example"), "WORKBUDDY_GATEWAY_PASSWORD=private-value\n");
    await assert.rejects(createPackage(value.source, value.output, "0.2.0"), /Nonempty secret/);
    assert.deepEqual(await fs.readdir(value.output), []);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("example configuration checks cover every template, not just .env.example", () => {
  assert.throws(() => assertSafeContent("WINDOWS_ENV.example", "WORKBUDDY_CLIENT_SECRET=real-value\n"), /Nonempty secret in example configuration: WORKBUDDY_CLIENT_SECRET/);
  assert.throws(() => assertSafeContent("config/.env.production", "API_KEY=real-value\n"), /Nonempty secret/);
  assert.doesNotThrow(() => assertSafeContent("WINDOWS_ENV.example", "WORKBUDDY_CLIENT_SECRET=\nWORKBUDDY_ACCESS_TOKEN=\"\"\n"));
  // Commented documentation lines and placeholder values never carry a secret.
  assert.doesNotThrow(() => assertSafeContent("WINDOWS_ENV.example", "# WORKBUDDY_QUOTA_API_KEY=YOUR_PRIVATE_API_KEY\nWORKBUDDY_DSH_RATE_API_KEY=<existing-private-key>\n"));
  // A path to credentials is not the credential itself.
  assert.doesNotThrow(() => assertSafeContent(".env.example", "WORKBUDDY_TOKEN_FILE=./data/credentials.json\n"));
  assert.doesNotThrow(() => assertSafeContent("docs/PROGRESS.md", "WORKBUDDY_CLIENT_SECRET=<user-set>\n"));
});

test("private machine paths are rejected on POSIX and Windows, placeholders still pass", () => {
  const join = (...parts: string[]) => parts.join("/");
  const win = (...parts: string[]) => parts.join("\\");
  for (const content of [join("", "home", "alice", "private", "run.log"), win("C:", "Users", "alice", "private", "run.log"), join("", "Users", "alice", "private", "run.log"), join("", "private", "var", "folders", "xy", "run.log")]) {
    assert.throws(() => assertSafeContent("docs/note.md", content), /Private machine path/, content);
  }
  for (const content of [win("C:", "Users", "<user>", "private", "run.log"), win("C:", "Users", "Public", "run.log"), win("C:", "Users", "example", "run.log"), join("", "Users", "example", "run.log"), join("", "home", "YOUR_USER", "run.log")]) {
    assert.doesNotThrow(() => assertSafeContent("docs/note.md", content), content);
  }
});

test("shipped test sources pass the same content scan as the archive", async () => {
  const root = new URL("./", import.meta.url);
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".test.ts")) continue;
    assertSafeContent("test/" + entry.name, await fs.readFile(new URL(entry.name, root), "utf8"));
  }
  const marker = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
  assert.throws(() => assertSafeContent("test/fixture.test.ts", marker), /Private key in release file/);
});

test("release refuses token-like content in an allowed source file", async () => {
  const value = await fixture();
  try {
    const token = ["ghp", "x".repeat(30)].join("_");
    await fs.writeFile(path.join(value.source, "src/server.ts"), `export const example = "${token}";\n`);
    await assert.rejects(createPackage(value.source, value.output, "0.2.0"), /Possible access token/);
    assert.deepEqual(await fs.readdir(value.output), []);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("desktop ZIP includes only fixed native artifacts and omits profiles and unlisted DLLs", async () => {
  const value = await fixture();
  try {
    for (const name of ["WorkBuddy.Workbench.exe", "WorkBuddy.Workbench.dll", "WorkBuddy.Workbench.deps.json", "WorkBuddy.Workbench.runtimeconfig.json", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "runtimes/win-x64/native/WebView2Loader.dll", "WEBVIEW2-LICENSE.txt", "profile/private-cookie.txt", "private.dll"]) {
      const target = path.join(value.source, "desktop/app", name); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, "synthetic artifact");
    }
    const result = await createDesktopPackage(value.source, value.output, "0.0.0-test");
    const zip = await readZip(result.archive);
    const names = [...zip.keys()];
    assert.ok(names.some(name => name.endsWith("/gateway/desktop/app/WorkBuddy.Workbench.exe")));
    assert.ok(names.some(name => name.endsWith("/gateway/desktop/app/WEBVIEW2-LICENSE.txt")));
    assert.ok(!names.some(name => /private-cookie|private\.dll|\/\.env$/.test(name)));
    const manifest = JSON.parse(zip.get(names.find(name => name.endsWith("/RELEASE_MANIFEST.json"))!)!.toString());
    for (const entry of manifest.files) {
      const data = zip.get("workbuddy-desktop-v0.0.0-test/" + entry.path)!;
      assert.equal(crypto.createHash("sha256").update(data).digest("hex"), entry.sha256);
    }
    await assert.rejects(createDesktopPackage(value.source, value.output, "0.0.0-test"), /replace/);
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});

test("a stale dist is refused before anything is zipped", async () => {
  const value = await fixture();
  try {
    // The freshness floor ignores tiny fixtures, so this case has to look like a real tree.
    await fs.mkdir(path.join(value.source, "src/generated"), { recursive: true });
    await fs.mkdir(path.join(value.source, "dist/generated"), { recursive: true });
    for (let index = 0; index < 60; index += 1) {
      await fs.writeFile(path.join(value.source, `src/generated/module-${index}.ts`), "export {};\n");
      await fs.writeFile(path.join(value.source, `dist/generated/module-${index}.js`), "export {};\n");
    }
    const stamp = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(value.source, "dist/generated/module-0.js"), stamp, stamp);
    await assert.rejects(assertBuildIsFresh(value.source), /dist is older than src; run npm run build before packaging/);
    const fresh = new Date();
    const touch = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) await touch(target);
        else await fs.utimes(target, fresh, fresh);
      }
    };
    await touch(path.join(value.source, "dist"));
    await assert.doesNotReject(assertBuildIsFresh(value.source));
  } finally { await fs.rm(value.root, { recursive: true, force: true }); }
});
