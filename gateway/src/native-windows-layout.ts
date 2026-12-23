import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sameExecutable, windowsPowerShellPath } from "./native-process.js";

type Signature = { valid: boolean; publisher: string };
type Signatures = (launcher: string, image: string) => Signature[];

// The launch stub and Electron may be signed with different renewed certificates.
// Compare the publishers only after Windows has validated both signatures. Never
// put paths into PowerShell source, including paths containing quotes or Unicode.
function windowsSignatures(launcher: string, image: string): Signature[] {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // Inherited PowerShell 7 modules cannot be loaded by the Windows host.
    "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$items = foreach ($file in @($env:WB_VERIFY_LAUNCHER, $env:WB_VERIFY_IMAGE)) {",
    "  $signature = Get-AuthenticodeSignature -LiteralPath $file",
    "  [pscustomobject]@{valid=($signature.Status -eq 'Valid');publisher=$signature.SignerCertificate.Subject}",
    "}",
    "ConvertTo-Json -InputObject $items -Compress",
  ].join("\n");
  const result = execFileSync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, WB_VERIFY_LAUNCHER: launcher, WB_VERIFY_IMAGE: image },
    timeout: 20_000, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(result);
}

function unavailable(): never {
  throw new Error("无法核实 WorkBuddy 激活版本、文件位置或发布者签名。请核对安装并等待更新完成。");
}

function stamp(file: string, directory: boolean) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !sameExecutable(fs.realpathSync.native(file), file) ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) unavailable();
  return [stat.dev, stat.ino, ...(directory ? [] : [stat.size, stat.mtimeNs, stat.ctimeNs])].join(":");
}

function activeVersion(record: string): string {
  if (fs.lstatSync(record).size > 512) unavailable();
  const body = fs.readFileSync(record, "utf8").replaceAll("\r\n", "\n");
  // Only a completed activation is an identity. Never enumerate versions or
  // pick a staging directory when an update is pending or the format changes.
  const version = /^WB-ACTIVATION-1\n[0-9]+\nhealthy\n([0-9]+\.[0-9]+\.[0-9]+)\n-\n0\n?$/.exec(body)?.[1];
  if (!version) unavailable();
  return version;
}

export interface WindowsDesktopLayout {
  image: string;
  assertCurrent(): void;
}

/** Retain the configured executable for launch. Match the listening process,
 * renderer and queue helper against just the verified active Electron image. */
export function resolveWindowsDesktop(configured: string, signatures: Signatures = windowsSignatures): WindowsDesktopLayout {
  const name = path.basename(configured).toLowerCase();
  const explicitImage = name === "workbuddyai-app.exe";
  const legacy = { image: configured, assertCurrent() {} };
  if (name !== "workbuddyai.exe" && !explicitImage) return legacy;
  try {
    const root = explicitImage ? path.resolve(path.dirname(configured), "..", "..") : path.dirname(configured);
    const record = path.join(root, "activation.record");
    const versions = path.join(root, "versions");
    if (!explicitImage && !fs.lstatSync(record, { throwIfNoEntry: false }) &&
        !fs.lstatSync(versions, { throwIfNoEntry: false })) return legacy;
    if (!path.isAbsolute(configured) || /^[\\/]{2}/.test(configured)) unavailable();
    const launcher = path.join(root, "WorkBuddyAI.exe");
    const identity = stamp(record, false);
    const version = activeVersion(record);
    const active = path.join(versions, version);
    const image = path.join(active, "WorkBuddyAI-app.exe");
    if (explicitImage && !sameExecutable(configured, image)) unavailable();
    const resources = path.join(active, "resources");
    const directories = [root, versions, active, resources];
    const files = [launcher, image, path.join(resources, "app.asar")];
    const snapshot = () => [
      ...directories.map(dir => stamp(dir, true)), ...files.map(file => stamp(file, false)),
    ].join(";");
    const before = snapshot();
    const [stub, app] = signatures(launcher, image);
    if (stub?.valid !== true || app?.valid !== true || typeof stub.publisher !== "string" ||
        !stub.publisher.trim() || stub.publisher !== app.publisher) unavailable();
    const assertCurrent = () => {
      try {
        if (identity !== stamp(record, false) || version !== activeVersion(record) || before !== snapshot()) unavailable();
      } catch { unavailable(); }
    };
    assertCurrent();
    return { image, assertCurrent };
  } catch { unavailable(); }
}
