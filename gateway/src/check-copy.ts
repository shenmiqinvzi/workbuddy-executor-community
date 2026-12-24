import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { writePrivateJson } from "./run-journal.js";
import os from "node:os";
import path from "node:path";
import { runBounded, type CommandSpec } from "./bounded-command.js";
import { captureCheckFingerprint, type CheckFingerprint } from "./check-fingerprint.js";
import { observeResult, unavailable, type CheckStage, type StageKey } from "./check-comparison.js";
import { insideDirectory, parseCommandSpec } from "./command-spec.js";
import { mapTemplateChecks } from "./desktop-isolation-checks.js";
import { digest, refuse } from "./worktree-git.js";

/** Rebase only the structured paths of a check. The first root can already
 * have been cleaned up following an adoption, so treat it as lexical data. */
export function relocateCheck(spec: CommandSpec, source: string, target: string): CommandSpec {
  const validated = parseCommandSpec(JSON.stringify(spec), { workspaceRoot: source });
  if (!validated.ok) refuse(validated.rejection.code, "检查命令与工作区不符。");
  const check = mapTemplateChecks(target, [{ id: "stage", definition: JSON.stringify(spec), kind: "command" }], source)[0]!;
  return JSON.parse(check.definition);
}

function copyInputs(root: string, copy: string) {
  let remaining = 512 * 1024 * 1024, entries = 40000;
  function visit(source: string, target: string, depth: number) {
    if (depth > 100) refuse("SCOPE_SCAN_LIMIT", "检查副本目录过深。");
    const dir = fs.opendirSync(source);
    try {
      for (let item; (item = dir.readSync());) {
        if (item.name.toLowerCase() === ".git") continue;
        const input = path.join(source, item.name), output = path.join(target, item.name);
        const stat = fs.lstatSync(input);
        if (--entries < 0 || (stat.isFile() && (stat.size > 64 * 1024 * 1024 || (remaining -= stat.size) < 0)))
          refuse("SCOPE_SCAN_LIMIT", "检查副本超过文件数或大小限制。");
        if (stat.isSymbolicLink() || !insideDirectory(root, fs.realpathSync.native(input)))
          refuse("SCOPE_PATH_LINK", "检查副本不跟随链接。");
        if (stat.isDirectory()) {
          fs.mkdirSync(output, { mode: 0o700 });
          visit(input, output, depth + 1);
        } else if (stat.isFile() && stat.nlink === 1) fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
        else refuse("SCOPE_PATH_LINK", "检查副本仅支持普通文件。");
      }
    } finally { dir.closeSync(); }
  }
  visit(root, copy, 0);
}
function sameContent(a: CheckFingerprint, b: CheckFingerprint) {
  const fields = (f: CheckFingerprint) => [f.commandHash, f.environmentHash, f.scriptHash, f.inputHashes];
  return digest(fields(a)) === digest(fields(b));
}

type Result = Awaited<ReturnType<typeof runBounded>>;

/** A copy limits ordinary writes by trusted checks. It is not a process sandbox.
 * Keep supervision and output files outside the workspace, including the copy. */
export async function executeInCopy(original: CheckFingerprint, spec: CommandSpec, directory: string,
  beforeStart?: () => void): Promise<Result & { copyRecord: string }> {
  const parent = fs.realpathSync.native(os.tmpdir());
  if (insideDirectory(original.root, parent) || insideDirectory(original.root, directory))
    refuse("SCOPE_RUNTIME_CONFLICT", "临时目录或证据目录位于项目内，未运行。");
  const copy = fs.mkdtempSync(path.join(parent, "wb-compare-"));
  let remove = true;
  try {
    copyInputs(original.root, copy);
    const mapped = relocateCheck(spec, original.root, copy);
    if (!sameContent(original, captureCheckFingerprint(mapped, copy)))
      refuse("CHECK_STAGE_STALE", "无法核对副本内的命令、脚本或输入。");
    beforeStart?.();
    remove = false;
    const actual = await runBounded(mapped, directory, {captureScenarios:true});
    remove = actual.cleanupConfirmed || !actual.processStarted;
    // Preserve the raw supervisor result. The separate review record binds
    // its measured file hashes back to their verified original paths.
    const project = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([name, hash]) => {
      if (!insideDirectory(copy, name)) refuse("COMMAND_SPEC_PATH", "检查记录指向副本之外。");
      return [path.join(original.root, path.relative(copy, name)), hash];
    }));
    const record = path.join(directory, randomUUID() + ".json");
    let reason = actual.reason;
    if (reason === "exit") {
      try {
        if (!sameContent(original, captureCheckFingerprint(mapped, copy)) ||
            digest(original) !== digest(captureCheckFingerprint(spec, original.root))) reason = "input_changed";
      } catch { reason = "input_changed"; }
    }
    const result = { ...actual, ...spec, reason, before: project(actual.before), after: project(actual.after),
      record, copyRecord: actual.record, execution: { workspace: copy, spec: mapped } };
    writePrivateJson(record, result);
    return result;
  } finally {
    if (remove && path.dirname(copy) === parent && fs.existsSync(copy)) {
      const stat = fs.lstatSync(copy);
      if (stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync.native(copy) === copy)
        fs.rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function runCopiedCheck(key: StageKey, workspace: string, spec: CommandSpec, runs: string): Promise<CheckStage> {
  let phase = "检查命令未能启动，请核对程序、输入和执行目录。";
  try {
    const original = captureCheckFingerprint(spec, workspace);
    phase = "无法建立或核对安全的项目副本，请检查大小、路径、链接及权限。";
    const result = await executeInCopy(original, spec, path.join(runs, "check-stages"), () => {
      phase = "检查启动或进程监督失败，请核对本地执行环境。";
    });
    return observeResult(key, original, result);
  } catch { return unavailable(key, phase); }
}
