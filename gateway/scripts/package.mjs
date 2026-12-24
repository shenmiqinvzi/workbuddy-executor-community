#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { zipDirectory } from "./zip.mjs";

const ROOT_FILES = new Set(["README.md", ".gitignore", ".env.example", "package.json", "package-lock.json", "tsconfig.json", "LICENSE", "WINDOWS_ENV.example", "RESTORE.md"]);
const SKILLS = new Map([
  ["workbuddy-executor", ["skills/workbuddy-executor/SKILL.md", "skills/workbuddy-executor/agents/openai.yaml", "skills/workbuddy-executor/references/setup.md", "skills/workbuddy-executor/references/execution.md", "skills/workbuddy-executor/references/dispatch.md", "skills/workbuddy-executor/references/agent-hub.md"]],
  ["deepseek-executor", ["skills/deepseek-executor/SKILL.md", "skills/deepseek-executor/references/setup.md"]],
]);
const SKILL_FILES = [...SKILLS.values()].flat();
const WORKBENCH_FILES = ["index.html", "master-view.mjs", "master-view.css", "style.css", "app.mjs", "auto-refresh.mjs", "resources.mjs", "resources-source.mjs", "resources-model.mjs", "resources.css", "model.mjs", "task-link.mjs", "dispatch.mjs", "check-editor.mjs", "draft-templates.mjs", "plan-reference.mjs", "dispatch.css", "attention.mjs", "worktrees.mjs", "worktrees.css", "scenarios.mjs", "scenarios.css", "controls.mjs", "memory.mjs", "stage-plans.mjs", "controls.css", "http-source.mjs", "demo-source.mjs", "statistics.mjs", "statistics.css", "productivity.mjs", "productivity.css", "automation.mjs", "automation.css", "fonts/plex-sans.woff2", "fonts/plex-mono.woff2", "fonts/ibmplexsans-OFL.txt", "fonts/ibmplexmono-OFL.txt"].map(name => `workbench/${name}`);
const DESKTOP_FILES = ["WorkBuddy.Workbench.csproj","Program.cs","ConfirmationController.cs","DesktopProductivityConfirmation.cs","DesktopStageConfirmation.cs","DesktopMemoryConfirmation.cs","DesktopWorkflowConfirmation.cs","DesktopFeedbackConfirmation.cs","DesktopPolicy.cs","DesktopCommands.cs","DesktopControlPolicy.cs","StartupProgress.cs","GatewayDependencies.cs","app.manifest","workbench.ico","packages.lock.json","WEBVIEW2-LICENSE.txt","test/PolicyTests.csproj","test/Program.cs","test/StagePlanTests.cs","test/MemoryTests.cs","test/ReworkPermissionTests.cs","test/WorkflowTests.cs","test/FeedbackTests.cs"].map(name => `desktop/${name}`);
const PLUGIN_FILES = ["index.mjs", "adapter.mjs", "events.mjs", "transport.mjs", "private-path.mjs", "private-path.d.mts", "package.json", "cordis.patch.yml", "README.md", "test/adapter.test.mjs", "test/events.test.mjs", "test/transport.test.mjs"].map(name => `deepseek-plugin/${name}`);
const REQUIRED_FILES = ["README.md", ".env.example", "package.json", "package-lock.json", "tsconfig.json", "src/server.ts", "dist/server.js", "bin/workbuddy-gateway", "bin/workbuddy-worker", "dist/desktop-worker-cli.js", "bin/workbuddy-service", "src/persistent-service.ts", "src/service-cli.ts", "src/native-desktop-trigger.ts", "dist/persistent-service.js", "dist/service-cli.js", "dist/native-desktop-trigger.js", "docs/QUEUE_WORKER.md", "scripts/install-skill.mjs", "bin/deepseek-gateway", "src/deepseek-server.ts", "dist/deepseek-server.js", "src/deepseek-client.ts", "src/deepseek-store.ts", "src/deepseek-coordinator.ts", "src/deepseek-evidence.ts", "dist/deepseek-client.js", "dist/deepseek-store.js", "dist/deepseek-coordinator.js", "dist/deepseek-evidence.js", "scripts/install-deepseek-skill.mjs", "scripts/install-deepseek-plugin.mjs", "scripts/deepseek-call.mjs", "docs/DEEPSEEK.md", ...SKILL_FILES, ...PLUGIN_FILES];
REQUIRED_FILES.push("scripts/bounded-job.ps1", "bin/agent-hub", "bin/agent-hub-mcp", "scripts/agent-hub-call.mjs", "docs/AGENT_HUB.md", "docs/AGENT_HUB_DESIGN.md",
  ...["contracts", "store", "workbuddy", "engine", "http", "client", "ui", "cli", "mcp"].flatMap(name => [`src/platform/${name}.ts`, `dist/platform/${name}.js`, `dist/platform/${name}.d.ts`]));
REQUIRED_FILES.push("scripts/dsh-host-check.mjs", "scripts/plan.mjs", ...["dsh-bindings", "dsh-client", "dsh-coordinator", "dsh-runtime", "dsh-rate-verifier", "dsh-inspect", "plan"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`, `dist/${name}.d.ts`]));
REQUIRED_FILES.push("bin/workbuddy-recovery.cmd", "docs/OPERATION_RECOVERY.md", ...["operation-recovery", "recovery-console", "recovery-cli", "run-evidence"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`]));
REQUIRED_FILES.push("src/workspace-protection.ts", "dist/workspace-protection.js", "dist/workspace-protection.d.ts");
REQUIRED_FILES.push(...["preview-cli", "preview-page"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`]));
const DEPLOYMENT_FILES = ["WINDOWS_ENV.example","RESTORE.md","scripts/zip.mjs","scripts/verify-release.mjs","scripts/setup.mjs","scripts/doctor.mjs","scripts/deployment-check.mjs","scripts/schema-report.mjs","scripts/workbuddy-inspect.mjs","bin/workbuddy-gateway.cmd","docs/INSTALL_WINDOWS.md","docs/DEPLOYMENT_ACCEPTANCE.md","test/support/typescript-loader.mjs","test/support/read-zip.mjs","test/support/selected-model-client.ts",
  ...["deployment-paths","deployment-safety","deployment-acceptance","setup","doctor","inspect-task"].flatMap(name=>[`src/${name}.ts`,`dist/${name}.js`])];
REQUIRED_FILES.push(...DEPLOYMENT_FILES);
REQUIRED_FILES.push(...WORKBENCH_FILES, ...DESKTOP_FILES, "scripts/build-desktop.mjs", "scripts/open-workbench.mjs", "scripts/workbench-desktop-host.mjs", "scripts/package-desktop.mjs");
REQUIRED_FILES.push("scripts/workbench-read-store.mjs", "scripts/open-workbench-router.mjs");
REQUIRED_FILES.push("scripts/workbench-desktop-commands.mjs", "scripts/workbench-dispatch-worker.mjs", "scripts/workbench-control-worker.mjs");
REQUIRED_FILES.push("scripts/resource-source-acceptance.mjs");
// R5: the acceptance matrix is only checkable where its inputs are, so the
// release archive ships them and the installed copy can run the same command.

// The installed candidate must be able to diagnose itself and bootstrap its own
// dependencies without a checkout: both entry points ship with their sources.
REQUIRED_FILES.push("scripts/readiness.mjs", "scripts/bootstrap.mjs", "src/readiness.ts", "dist/readiness.js", "src/installation-bootstrap.ts", "dist/installation-bootstrap.js");
REQUIRED_FILES.push("scripts/candidate-installation.mjs", "scripts/delivery-baseline.mjs", "scripts/live-acceptance-fixture.mjs");
// The desktop host refuses to invent a ledger, so the one documented way to
// create it on a first install has to travel with the release.
REQUIRED_FILES.push("scripts/init-state.mjs");
REQUIRED_FILES.push("src/native-windows-layout.ts", "dist/native-windows-layout.js", "dist/native-windows-layout.d.ts");
REQUIRED_FILES.push(...["installation-readiness", "installation-dependencies", "installation-rollback"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`, `dist/${name}.d.ts`]));
REQUIRED_FILES.push(...["desktop-template", "desktop-isolation-checks", "desktop-isolation", "desktop-worktrees", "desktop-dispatch", "desktop-dispatch-journal", "desktop-dispatch-runtime", "desktop-control", "desktop-control-journal", "desktop-control-runtime"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`, `dist/${name}.d.ts`]));
REQUIRED_FILES.push(...["workbench-assets", "workbench-panel"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`]));
// L07: the automation policy, its decisions and the local CLI are the only write seam for automatic
// dispatch. The CLI is reachable only through this script, so the release must carry both halves.
REQUIRED_FILES.push("scripts/automation.mjs");
REQUIRED_FILES.push("scripts/dual-executor.mjs", "scripts/service-control.mjs", "scripts/master-tasks.mjs",
  "src/master-tasks.ts", "dist/master-tasks.js", "docs/DUAL_EXECUTOR.md");
REQUIRED_FILES.push(...["automation", "automation-http", "automation-cli"].flatMap(name => [`src/${name}.ts`, `dist/${name}.js`]));
const DIRECTORY_RULES = new Map([
  ["workbench", /./],
  ["desktop", /./],
  ["src", /\.ts$/],
  ["test", /\.test\.ts$/],
  ["docs", /^(?:DUAL_EXECUTOR|INSTALL_WINDOWS|DEPLOYMENT_ACCEPTANCE|OPERATION_RECOVERY|video-explanation|FAILURE_REVIEW|USER_ACCEPTANCE|CODEX_WORKFLOW|QUEUE_WORKER|DEEPSEEK|AGENT_HUB_DESIGN|AGENT_HUB|RELEASE_NOTES|WORKBENCH)\.md$/],
  ["scripts", /^(?:bounded-job\.ps1$|(?:build-desktop|open-workbench|workbench-desktop-host|package-desktop|zip|verify-release|verify-desktop|setup|doctor|deployment-check|schema-report|package|init-state|install-skill|install-deepseek-skill|install-deepseek-plugin|sync-skill|verify-pairing|check-acceptance-matrix|dsh-host-check|plan|deepseek-call|workbuddy-call|workbuddy-inspect|agent-hub-call|resource-source-acceptance|candidate-installation|delivery-baseline|live-acceptance-fixture|automation|readiness|bootstrap|dual-executor|service-control|master-tasks)\.mjs$)/],
  ["bin", /^(?:workbuddy-(?:gateway|cli|doctor|worker|service|recovery)(?:\.cmd)?|deepseek-gateway|agent-hub(?:-mcp)?)$/],
  ["dist", /\.(?:js|js\.map|d\.ts)$/],
  ["skills", /^(?:SKILL\.md|openai\.yaml|setup\.md)$/],
  ["deepseek-plugin", /./],
]);
const PRIVATE_DIRS = new Set(["data", "outputs", "node_modules", "work", "logs", ".git", ".workbuddy", ".codex"]);

// The acceptance matrix reads design documents that live at the repository root, one
// level above the gateway. They are not reachable from the package source directory, so
// an installed copy could not run `acceptance:check` even though package.json advertised
// it. Mirroring them into the archive keeps the promise honest: the installed check reads
// the same frozen text the archive was built from.
export const MIRRORED_DOCS = [
  "docs/ACCEPTANCE.md",
  "docs/FRONTEND_TASK_PANEL_DESIGN.md",
  "docs/forward/ACCEPTANCE_MATRIX.md",
  "docs/forward/SCENARIO_INDEX.md",
];

export async function collectMirroredDocs(sourceDir) {
  const files = [];
  for (const relative of MIRRORED_DOCS) {
    const source = path.join(sourceDir, "..", relative);
    try {
      const stat = await fs.lstat(source);
      if (!stat.isFile()) throw new Error(`${relative} is not a regular file`);
    } catch (error) {
      if (error.code === "ENOENT") throw new Error(`Missing mirrored document ${relative}; it sits at the repository root beside the gateway directory.`);
      throw error;
    }
    files.push({ relative, source });
  }
  return files;
}

function allowed(relative) {
  const segments = relative.split("/");
  if (segments.some((segment) => PRIVATE_DIRS.has(segment))) return false;
  if (relative === "docs/native-stop-verification.json") return true;
  if (["scripts/workbench-read-store.mjs", "scripts/open-workbench-router.mjs", "scripts/workbench-desktop-commands.mjs", "scripts/workbench-dispatch-worker.mjs", "scripts/workbench-control-worker.mjs"].includes(relative)) return true;
  // A shipped test whose fixture is not shipped cannot run where it landed: the fault matrix
// is imported by test/fault-matrix.test.ts, so the fixture travels with it.
if (segments.length === 3 && segments[0] === "test" && segments[1] === "support") {
    // Every test in test/ ships, so its fixtures have to travel beside it: an archive that
    // carries a test it cannot run is a package that lies about being runnable. The rule
    // stays inside a flat test/support directory and refuses dotted names.
    const name = segments[2] ?? "";
    return /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*)\.(?:ts|mjs)$/.test(name) && !name.startsWith(".");
  }
  if (segments.length === 1) return ROOT_FILES.has(relative);
  if (segments[0] === "skills") return SKILL_FILES.includes(relative);
  if (segments[0] === "deepseek-plugin") return PLUGIN_FILES.includes(relative);
  if (segments[0] === "desktop") return DESKTOP_FILES.includes(relative);
  if (segments[0] === "workbench") return WORKBENCH_FILES.includes(relative);
  const rule = DIRECTORY_RULES.get(segments[0]);
  if (!rule || segments.slice(1).some((segment) => segment.startsWith("."))) return false;
  return rule.test(segments.at(-1));
}

/** A standalone skill archive contains instructions only, never a live MCP configuration. */
export async function createSkillPackage(sourceDir, outputDir, version, skillName = "workbuddy-executor") {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error("Release version must be a safe semantic version.");
  const skillFiles = SKILLS.get(skillName);
  if (!skillFiles) throw new Error("Unknown distributable skill");
  sourceDir = path.resolve(sourceDir);
  outputDir = path.resolve(outputDir);
  const archive = path.join(outputDir, `${skillName}-v${version}.zip`);
  const checksum = `${archive}.sha256`;
  await fs.mkdir(outputDir, { recursive: true });
  for (const filename of [archive, checksum]) {
    try { await fs.lstat(filename); throw new Error(`Refusing to overwrite release output: ${path.basename(filename)}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "workbuddy-skill-release-"));
  try {
    for (const relative of skillFiles) {
      const filename = path.join(sourceDir, relative);
      if (!(await fs.lstat(filename)).isFile()) throw new Error(`Expected regular skill file: ${relative}`);
      const content = await fs.readFile(filename);
      assertSafeContent(relative, content.toString("utf8"));
      const target = path.join(stage, relative.slice("skills/".length));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, { mode: 0o644 });
    }
    await zipDirectory(path.join(stage,skillName),archive,skillName);
    const digest = crypto.createHash("sha256").update(await fs.readFile(archive)).digest("hex");
    await fs.writeFile(checksum, `${digest}  ${path.basename(archive)}\n`, { flag: "wx" });
    return { archive, checksum, files: skillFiles.length, sha256: digest };
  } catch (error) {
    await Promise.all([archive, checksum].map((filename) => fs.rm(filename, { force: true })));
    throw error;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

// A stale build is worse than a missing one: the release would ship code that no
// longer matches src. Refuse only when a dist artifact predates src by more than a
// couple of seconds, which is far below a real edit-to-build gap and far above the
// same-millisecond ordering of freshly created fixtures.
const STALE_BUILD_TOLERANCE_MS = 2000;

// Fixtures build a handful of files, so a size floor keeps this release check from
// firing on synthetic trees whose write order says nothing about a real build.
const FRESHNESS_MINIMUM_FILES = 40;

export async function assertBuildIsFresh(sourceDir) {
  const srcDir = path.join(sourceDir, "src");
  const distDir = path.join(sourceDir, "dist");
  const sources = await walkFiles(srcDir);
  const outputs = await walkFiles(distDir);
  if (sources.filter((name) => /\.ts$/.test(name)).length < FRESHNESS_MINIMUM_FILES) return;
  if (outputs.filter((name) => /\.(?:js|d\.ts)$/.test(name)).length < FRESHNESS_MINIMUM_FILES) return;
  const newestSource = await newestMtime(srcDir, /\.ts$/);
  const oldestOutput = await oldestMtime(distDir, /\.(?:js|d\.ts)$/);
  if (newestSource === null || oldestOutput === null) return;
  if (newestSource - oldestOutput > STALE_BUILD_TOLERANCE_MS) {
    throw new Error("dist is older than src; run npm run build before packaging.");
  }
}

async function newestMtime(directory, pattern) {
  let newest = null;
  for (const relative of await walkFiles(directory)) {
    if (!pattern.test(relative)) continue;
    const stat = await fs.stat(path.join(directory, relative)).catch(() => null);
    if (stat && (newest === null || stat.mtimeMs > newest)) newest = stat.mtimeMs;
  }
  return newest;
}

async function oldestMtime(directory, pattern) {
  let oldest = null;
  for (const relative of await walkFiles(directory)) {
    if (!pattern.test(relative)) continue;
    const stat = await fs.stat(path.join(directory, relative)).catch(() => null);
    if (stat && (oldest === null || stat.mtimeMs < oldest)) oldest = stat.mtimeMs;
  }
  return oldest;
}

async function walkFiles(directory, relative = "") {
  let entries;
  try { entries = await fs.readdir(path.join(directory, relative), { withFileTypes: true }); }
  catch { return []; }
  const found = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const next = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) found.push(...(await walkFiles(directory, next)));
    else if (entry.isFile()) found.push(next);
  }
  return found;
}

export async function collectReleaseFiles(sourceDir) {
  const files = [];
  async function visit(relative) {
    const full = path.join(sourceDir, relative);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink()) throw new Error(`Release allowlist contains a symbolic link: ${relative}`);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(full)).sort()) {
        if (!name.startsWith(".") && !PRIVATE_DIRS.has(name)) await visit(path.posix.join(relative, name));
      }
    } else if (stat.isFile() && allowed(relative)) files.push(relative);
  }
  for (const name of [...ROOT_FILES, ...DIRECTORY_RULES.keys()].sort()) {
    try { await visit(name); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  for (const required of REQUIRED_FILES) {
    if (!files.includes(required)) throw new Error(`Missing release file ${required}; build the complete source project first.`);
  }
  return files.sort();
}

export function assertSafeContent(relative, content) {
  if (/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/.test(content)) {
    throw new Error(`Possible access token in release file: ${relative}`);
  }
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(content)) {
    throw new Error(`Private key in release file: ${relative}`);
  }
  // POSIX and Windows home directories both name a real account. Fixtures may only use
  // the placeholder names the project documents, so keep those out of the rule.
  if (/\/Users\/(?!example(?:\/|\b)|YOUR_(?:NAME|USER|USERNAME)(?:\/|\b)|<[^>]+>)[A-Za-z0-9._-]+\//i.test(content)
    || /\/home\/(?!example(?:\/|\b)|YOUR_(?:NAME|USER|USERNAME)(?:\/|\b)|<[^>]+>)[A-Za-z0-9._-]+\//i.test(content)
    || /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}(?!example(?![A-Za-z0-9._-])|YOUR_(?:NAME|USER|USERNAME)|Public(?![A-Za-z0-9._-])|<[^>]+>)[A-Za-z0-9._-]+[\\/]/i.test(content)
    || /\/private\/var\/folders\//.test(content)) {
    throw new Error(`Private machine path in release file: ${relative}`);
  }
  // Every example configuration is a place where a real secret silently looks like a template.
  if (/(?:^|[\\/])\.env(?:\.|$)/i.test(relative) || /\.example$/i.test(relative)) {
    for (const line of content.split(/\r?\n/)) {
      // A commented line documents a variable; it cannot supply one.
      if (/^\s*#/.test(line)) continue;
      const match = line.match(/^\s*([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY)[A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      // WORKBUDDY_TOKEN_FILE points at where a secret lives; the path is not the secret.
      if (/_(?:FILE|PATH|DIR|URL)$/i.test(match[1])) continue;
      const value = match[2].trim().replace(/^(?:""|'')$/, "");
      if (value && !/^(?:<[^>]*>|YOUR_[A-Za-z0-9_]+|example|changeme|placeholder|none|null)$/i.test(value)) {
        throw new Error(`Nonempty secret in example configuration: ${match[1]}`);
      }
    }
  }
}

/**
 * Everything an archive carries: the gateway allowlist plus the design documents the
 * acceptance matrix reads from beside the gateway. Both archives use this list, so a
 * desktop ZIP holds exactly the same gateway copy as the gateway ZIP and the pairing
 * check never has to excuse a one-sided file.
 */
export async function collectPackageSources(sourceDir) {
  const files = await collectReleaseFiles(sourceDir);
  const mirrored = await collectMirroredDocs(sourceDir);
  return [
    ...files.map((relative) => ({ relative, root: sourceDir, source: path.join(sourceDir, relative) })),
    ...mirrored.map((entry) => ({ ...entry, root: path.join(sourceDir, "..") })),
  ];
}

export async function createPackage(sourceDir, outputDir, version) {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error("Release version must be a safe semantic version.");
  sourceDir = path.resolve(sourceDir);
  outputDir = path.resolve(outputDir);
  const sources = await collectPackageSources(sourceDir);
  const releaseName = `codex-workbuddy-gateway-v${version}`;
  const archive = path.join(outputDir, `${releaseName}.zip`);
  const manifestPath = path.join(outputDir, `${releaseName}.manifest.json`);
  const checksumPath = `${archive}.sha256`;
  await fs.mkdir(outputDir, { recursive: true });
  for (const target of [archive, manifestPath, checksumPath]) {
    try { await fs.lstat(target); throw new Error(`Refusing to overwrite release output: ${path.basename(target)}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "workbuddy-release-"));
  const entries = [];
  try {
    for (const { relative, source } of sources) {
      const content = await fs.readFile(source);
      assertSafeContent(relative, content.toString("utf8"));
      const target = path.join(stage, releaseName, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, { mode: relative.startsWith("bin/") ? 0o755 : 0o644 });
      entries.push({ path: relative, bytes: content.length, sha256: crypto.createHash("sha256").update(content).digest("hex") });
    }
    const manifest = `${JSON.stringify({ project: "codex-workbuddy-gateway", version, videoAcceptance: "pending_user_verification", files: entries }, null, 2)}\n`;
    await fs.writeFile(path.join(stage, releaseName, "RELEASE_MANIFEST.json"), manifest);
    await zipDirectory(stage,archive);
    const digest = crypto.createHash("sha256").update(await fs.readFile(archive)).digest("hex");
    await fs.writeFile(manifestPath, manifest, { flag: "wx" });
    await fs.writeFile(checksumPath, `${digest}  ${path.basename(archive)}\n`, { flag: "wx" });
    return { archive, manifest: manifestPath, checksum: checksumPath, files: entries.length, sha256: digest };
  } catch (error) {
    await Promise.all([archive, manifestPath, checksumPath].map((filename) => fs.rm(filename, { force: true })));
    throw error;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkg = JSON.parse(await fs.readFile(path.join(sourceDir, "package.json"), "utf8"));
  const outputDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(sourceDir, "outputs", "release");
  await assertBuildIsFresh(sourceDir);
  const result = await createPackage(sourceDir, outputDir, pkg.version);
  const skill = await createSkillPackage(sourceDir, outputDir, pkg.version);
  const deepseekSkill = await createSkillPackage(sourceDir, outputDir, pkg.version, "deepseek-executor");
  console.log(JSON.stringify({ project: result, skill, deepseekSkill }, null, 2));
}
