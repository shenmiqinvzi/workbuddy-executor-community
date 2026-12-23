import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CommandSpec } from "./bounded-command.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { digest, refuse, repository } from "./worktree-git.js";
import { resolveWorkspaceRead } from "./workspace-protection.js";

export interface CheckFingerprint {
  commandHash: string;
  environmentHash: string;
  scriptHash: string;
  inputHashes: Record<string, string>;
  codeVersion: string | null;
  root: string;
}

const envKeys = [
  "PATH", "PATHEXT", "LANG", "LC_ALL", "TZ", "CI", "NODE_ENV", "NODE_OPTIONS", "NODE_PATH",
  "JAVA_HOME", "JAVA_TOOL_OPTIONS", "MAVEN_OPTS", "GRADLE_OPTS", "PYTHONPATH", "VIRTUAL_ENV", "DOTNET_ROOT",
];
const locks = [
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "pom.xml", "gradle.lockfile", "gradle/wrapper/gradle-wrapper.properties", "build.gradle", "build.gradle.kts",
  "poetry.lock", "uv.lock", "requirements.txt", "Pipfile.lock", "Cargo.lock", "go.sum", "packages.lock.json",
];
const testName = /(?:^|\/)(?:test|tests|checks|__tests__)(?:\/|$)|(?:^|[/.])(?:spec|test)\.|(?:^|\/)(?:test_.+\.py|.+_test\.\w+|.+Tests?\.java)$/i;
const scriptName = /\.(?:[cm]?[jt]sx?|py|ps1|bat|cmd|sh|rb|jar)$/i;
const lexical = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");
const ordered = (hashes: Map<string, string>) => [...hashes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);

function pathError(): never {
  refuse("COMMAND_SPEC_PATH", "检查路径越界、缺失、类型错误，或包含无法核实的链接。");
}

// The gateway's own executable can exceed the 64 MiB workspace file limit.
// Only reuse its digest when the file identity and both timestamps still match.
let nodeBinary: { identity: string; hash: string } | undefined;
function reader() {
  const cache = new Map<string, string>();
  let remaining = 512 * 1024 * 1024;
  return (file: string, options: { external?: boolean; manifest?: boolean } = {}) => {
    const previous = cache.get(file);
    if (previous !== undefined && !options.manifest) return previous;
    const before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || (!options.external && before.nlink !== 1n)) pathError();
    if (options.external ? before.size > 512n * 1024n * 1024n :
        before.size > 64n * 1024n * 1024n || (!previous && (remaining -= Number(before.size)) < 0))
      refuse("SCOPE_SCAN_LIMIT", "检查文件超出可核对的大小限制。");
    const identity = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(":");
    const key = identity(before);
    const isNode = options.external && file === process.execPath;
    if (isNode && nodeBinary?.identity === key) return nodeBinary.hash;
    const fd = fs.openSync(file, "r");
    try {
      const match = (stat: fs.BigIntStats) => {
        if (identity(stat) !== key) refuse("SCOPE_WORKSPACE_CHANGED", "采集指纹期间文件发生变化。");
      };
      match(fs.fstatSync(fd, { bigint: true }));
      const hash = createHash("sha256");
      const manifest = options.manifest && before.size <= 4n * 1024n * 1024n ? Buffer.alloc(Number(before.size)) : null;
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (let offset = 0; offset < Number(before.size);) {
        const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, Number(before.size) - offset), null);
        if (!n) pathError();
        hash.update(chunk.subarray(0, n));
        manifest?.set(chunk.subarray(0, n), offset);
        offset += n;
      }
      match(fs.fstatSync(fd, { bigint: true }));
      match(fs.lstatSync(file, { bigint: true }));
      const result = hash.digest("hex");
      if (previous && previous !== result) refuse("SCOPE_WORKSPACE_CHANGED", "检查输入在读取期间发生变化。");
      cache.set(file, result);
      if (isNode) nodeBinary = { identity: key, hash: result };
      return manifest ? manifest.toString("utf8") : result;
    } finally { fs.closeSync(fd); }
  };
}

// A runner such as "node --test" can discover tests without naming a script.
// Limit this fallback to test runners without explicit script targets.
function discoverTests(root: string, cwd: string, local: (file: string) => string, visit: (file: string) => void) {
  const skip = new Set([".git", "node_modules", ".venv", ".gradle", "target", "build", "dist", "coverage"]);
  let remaining = 40_000;
  function scan(directory: string) {
    const dir = fs.opendirSync(directory);
    try {
      for (let entry; (entry = dir.readSync());) {
        if (--remaining < 0) refuse("SCOPE_SCAN_LIMIT", "自动发现测试文件超出目录条目上限。");
        const file = path.join(directory, entry.name);
        if (skip.has(entry.name.toLowerCase())) continue;
        if (entry.isDirectory()) scan(local(file));
        else if (testName.test(lexical(root, file))) visit(local(file));
      }
    } finally { dir.closeSync(); }
  }
  scan(cwd);
}

/** Called with the exact, already mapped five-field check for this stage.
 * A digest is evidence for comparison, never permission to run the check. */
export function captureCheckFingerprint(spec: CommandSpec, workspace: string): CheckFingerprint {
  if (!path.isAbsolute(workspace)) pathError();
  const root = fs.realpathSync.native(workspace);
  if (path.resolve(workspace) !== root || !fs.lstatSync(root).isDirectory()) pathError();
  const parsed = parseCommandSpec(JSON.stringify(spec), { workspaceRoot: root });
  if (!parsed.ok) refuse(parsed.rejection.code, "无法核对命令字段 " + parsed.rejection.position);
  const { executable, args, inputs, timeoutSeconds } = parsed.spec;
  const local = (file: string) => {
    if (!insideDirectory(root, file)) pathError();
    const absolute = resolveWorkspaceRead(root, file);
    if (lexical(root, absolute).split("/").some(segment => segment.toLowerCase() === ".git")) pathError();
    return absolute;
  };
  const cwd = local(parsed.spec.cwd);
  if (!fs.statSync(cwd).isDirectory()) pathError();
  const read = reader();
  const scripts = new Map<string, string>(), declared = new Map<string, string>(), dependencies = new Map<string, string>();
  const within = insideDirectory(root, executable);
  const program = within ? local(executable) : fs.realpathSync.native(executable);
  if (!within && insideDirectory(root, program)) pathError();
  const programPath = within ? { local: lexical(root, program) } : program;
  const executableHash = read(program, { external: !within });

  for (const input of inputs!) {
    const file = local(path.isAbsolute(input) ? input : path.resolve(cwd, input));
    if (!insideDirectory(cwd, file)) pathError();
    const name = lexical(root, file), hash = read(file);
    declared.set(name, hash);
    if (testName.test(name)) scripts.set(name, hash);
  }

  const inlineOrSyntax = args.some(arg => ["-e", "--eval", "-p", "--print", "--check", "-c"].includes(arg));
  const testRunner = args.some(arg => /^(?:--test|test(?::.*)?|pytest|jest|vitest)$/.test(arg)) ||
    /^(?:pytest|jest|vitest)(?:\.exe)?$/i.test(path.basename(program));
  let hasTarget = false;
  const normalizedArgs = args.map((arg, i) => {
    const flag = /^--?[\w.-]+=/.exec(arg)?.[0] ?? "";
    const value = arg.slice(flag.length);
    const absolute = path.isAbsolute(value);
    // Do not replace substrings inside code, URLs, or a sibling path with
    // the same text prefix. External operands are opaque and never opened.
    if (absolute && !insideDirectory(root, value)) return arg;
    if (!absolute && (!value || value.startsWith("-") || !/^[\p{L}\p{N}_.@ +\-/\\]+$/u.test(value) ||
        !(scriptName.test(value) || testName.test(value)))) return arg;
    if (value.split(/[\\/]/).includes("..")) pathError();
    const file = local(absolute ? value : path.resolve(cwd, value));
    const name = lexical(root, file);
    const option = flag.slice(0, -1) || args[i - 1] || "";
    const loader = ["--require", "-r", "--import", "--loader", "--script"].includes(option);
    const data = ["--input", "--source", "--target", "--output"].includes(option);
    const script = testName.test(name) || loader ||
      (!data && !inlineOrSyntax && scriptName.test(name) && (testRunner || !hasTarget));
    if (script && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      scripts.set(name, read(file));
      if (!loader) hasTarget = true;
    }
    return absolute ? { flag, local: name } : arg;
  });
  if (testRunner && !hasTarget) discoverTests(root, cwd, local, file => scripts.set(lexical(root, file), read(file)));

  // Bind the active package and parent workspace manifests. Script edits
  // affect scriptHash independently of dependency or runtime changes.
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    for (const name of ["package.json", ...locks]) {
      const candidate = path.join(directory, name);
      const file = local(candidate);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      const key = lexical(root, file);
      if (name !== "package.json") { dependencies.set(key, read(file)); continue; }
      const text = read(file, { manifest: true });
      try {
        const { scripts: commands, ...configuration } = JSON.parse(text);
        if (commands != null) scripts.set(key + "#scripts", digest(commands));
        dependencies.set(key, digest(configuration));
      } catch {
        // Malformed or oversized manifests cannot prove unchanged scripts.
        scripts.set(key + "#manifest", digest(text));
        dependencies.set(key, digest(text));
      }
    }
    if (directory === root) break;
  }
  let codeVersion: string | null = null;
  if (fs.existsSync(path.join(root, ".git"))) {
    try { codeVersion = repository(root).base; } catch { /* A Git revision is optional evidence. */ }
  }
  return {
    commandHash: digest({ executable: programPath, args: normalizedArgs, cwd: lexical(root, cwd), inputs: [...declared.keys()].sort(), timeoutSeconds }),
    environmentHash: digest({ platform: process.platform, arch: process.arch, node: process.version,
      program: [programPath, executableHash], env: envKeys.map(name => [name, process.env[name] ?? null]), dependencies: ordered(dependencies) }),
    scriptHash: digest(ordered(scripts)), inputHashes: Object.fromEntries(ordered(declared)), codeVersion, root,
  };
}
