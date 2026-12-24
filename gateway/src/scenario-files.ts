import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { crc32, inflateSync } from "node:zlib";
import { z } from "zod";
import type { ParsedCheckReport } from "./check-report.js";
import { scrubText } from "./delivery-export.js";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const limit = 4 * 1024 * 1024;
const manifest = "scenarios.json";
const dimension = z.number().int().min(1).max(4096);
const viewport = z.object({ width: dimension, height: dimension }).strict();
const offset = z.number().int().nonnegative();
const mask = viewport.extend({ x: offset, y: offset }).strict();
export const scenarioLabel = (max: number) => z.string().min(1).max(max).refine(value => {
  const text = value.normalize("NFKC");
  return text === text.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>\ufffd]/u.test(text) && !scrubText(text).redacted;
});
const scenario = z.object({
  id: scenarioLabel(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  title: scenarioLabel(120), assertion: scenarioLabel(256), status: z.enum(["passed", "failed"]),
  png: scenarioLabel(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*\.png$/)
    .refine(name => !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name)),
  browser: scenarioLabel(96), viewport, dataVersion: scenarioLabel(96), masks: z.array(mask).max(16),
}).strict();
const schema = z.object({ version: z.literal(1), scenarios: z.array(scenario).min(1).max(12) }).strict();
export type ScreenMeta = z.infer<typeof scenario> & { caseId: string; sha256: string; bytes: number };
export type ScreenBundle = { version: 1; sha256: string; bytes: number; scenarios: ScreenMeta[] };

function invalid(): never { throw Error("场景清单、断言或截图证据无效或已变化。"); }

function directory(record: string) {
  if (!path.isAbsolute(record) || /^[\\/]{2}/.test(record) || path.resolve(record) !== record) invalid();
  const root = path.parse(record).root;
  let parent = root;
  for (const name of path.dirname(record).slice(root.length).split(path.sep).filter(Boolean)) {
    if (/[:\u0000-\u001f]|[. ]$/.test(name)) invalid();
    parent = path.join(parent, name);
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid();
  }
  const name = path.basename(record);
  if (!name || /[:\u0000-\u001f]|[. ]$/.test(name)) invalid();
  const rootDir = path.join(fs.realpathSync.native(parent), name + ".scenarios");
  const stat = fs.lstatSync(rootDir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  const command = fs.lstatSync(record, { throwIfNoEntry: false });
  if (command && (!command.isFile() || command.nlink !== 1)) invalid();
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(rootDir) !== rootDir) invalid();
  return { rootDir, stat };
}

function same(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// A bounded descriptor read prevents a file growing past the budget between
// stat and read. Reject replacement, parent redirection and shared files.
function fileInfo(file: string, budget: number) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(budget) ||
      fs.realpathSync.native(file) !== file) invalid();
  return before;
}
function read(file: string, before: fs.BigIntStats) {
  const bytes = Buffer.alloc(Number(before.size));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(before, fs.fstatSync(fd, { bigint: true }))) invalid();
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) invalid();
      offset += n;
    }
    if (!same(before, fs.fstatSync(fd, { bigint: true }))) invalid();
  } finally { fs.closeSync(fd); }
  return bytes;
}

// Browser screenshots only: 8-bit RGB/RGBA, no interlacing, auxiliary data,
// animation or trailing payload. Bound inflation before decoding scanlines.
function png(bytes: Buffer, { width, height }: ScreenMeta["viewport"]) {
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
      bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height ||
      bytes[24] !== 8 || (bytes[25] !== 2 && bytes[25] !== 6) || bytes.readUIntBE(26, 3) !== 0) invalid();
  const chunks: Buffer[] = [];
  let end = 8;
  while (end < bytes.length) {
    const start = end, size = bytes.readUInt32BE(start), type = bytes.toString("latin1", start + 4, start + 8);
    end += size + 12;
    if (end > bytes.length || crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) invalid();
    if (start === 8) {
      if (type !== "IHDR" || size !== 13) invalid();
    } else if (type === "IDAT" && chunks.length < 4096) chunks.push(bytes.subarray(start + 8, end - 4));
    else if (type === "IEND" && !size && end === bytes.length && chunks.length) {
      const stride = 1 + width * (bytes[25] === 2 ? 3 : 4), expected = stride * height;
      const payload = Buffer.concat(chunks);
      // Node's info:true exposes consumed input, including for streams
      // followed by extra data that inflateSync would otherwise ignore.
      const { buffer: data, engine } = inflateSync(payload, { maxOutputLength: expected, info: true }) as unknown as
        { buffer: Buffer; engine: { bytesWritten: number } };
      if (data.length !== expected || engine.bytesWritten !== payload.length) invalid();
      for (let pos = 0; pos < expected; pos += stride) if (data[pos]! > 4) invalid();
      return;
    } else invalid();
  }
  invalid();
}

export function parseScenarioJson(raw: Buffer): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const parsed: unknown = JSON.parse(text);
  // Count structural keys before stripping any untrusted response fields.
  const fields = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
  if (fields(text) !== fields(JSON.stringify(parsed))) invalid();
  return parsed;
}

// Both manifests share one closed file list. A metadata-only observation
// read verifies the directory and file identities without inflating images.
function scenarioFiles(record: string) {
  const root = directory(record);
  if (!root) return;
  const { rootDir } = root, names = new Set<string>();
  const handle = fs.opendirSync(rootDir);
  try {
    for (let entry; (entry = handle.readSync());) {
      if (!entry.isFile() || names.size >= 14) invalid();
      names.add(entry.name);
    }
  } finally { handle.closeSync(); }
  if (!names.size) return;
  const files = new Map<string, fs.BigIntStats>();
  function register(name: string, cap: number) {
    if (!names.delete(name)) invalid();
    const info = fileInfo(path.join(rootDir, name), cap);
    files.set(name, info);
    return Number(info.size);
  }
  const load = (name: string) => read(path.join(rootDir, name), files.get(name)!);
  const observations = "observations.json";
  if (names.has(observations)) register(observations, 64 * 1024);
  if (names.has(manifest)) register(manifest, 64 * 1024);
  const raw = files.has(manifest) ? load(manifest) : undefined;
  const scenarios = raw ? schema.parse(parseScenarioJson(raw)).scenarios : [];
  let remaining = 4 * limit;
  for (const item of scenarios) remaining -= register(item.png, Math.min(limit, remaining));
  if (names.size) invalid();
  function finish() {
    const again = directory(record);
    if (!again || again.rootDir !== rootDir || !same(root!.stat, again.stat)) invalid();
    for (const [name, before] of files)
      if (!same(before, fs.lstatSync(path.join(rootDir, name), { bigint: true }))) invalid();
  }
  return { raw, scenarios, load, finish, observations: files.has(observations) ? observations : undefined };
}

export function observationBytes(record: string) {
  const files = scenarioFiles(record);
  if (!files) return;
  const bytes = files.observations ? files.load(files.observations) : undefined;
  files.finish();
  return bytes;
}

function inspect(record: string, cases: ParsedCheckReport["cases"] | null, id?: string) {
  const files = scenarioFiles(record);
  if (!files?.raw) { files?.finish(); return; }
  if (!cases) invalid();
  const { raw } = files;
  const ids = new Set<string>(), images = new Set<string>(), assertions = new Set<string>();
  let selected: Buffer | undefined;
  const scenarios = files.scenarios.map(item => {
    const { width, height } = item.viewport;
    let masked = 0;
    for (const m of item.masks) {
      if (m.x + m.width > width || m.y + m.height > height) invalid();
      masked += m.width * m.height;
    }
    if (width * height > 8_388_608 || masked * 4 > width * height ||
        ids.has(item.id.toLowerCase()) || images.has(item.png.toLowerCase()) || assertions.has(item.assertion)) invalid();
    ids.add(item.id.toLowerCase()); images.add(item.png.toLowerCase()); assertions.add(item.assertion);
    const matches = cases.filter(c => c.name === item.assertion);
    if (matches.length !== 1 || matches[0]!.status !== item.status) invalid();
    const caseId = scenarioLabel(2048).parse(matches[0]!.id);
    const bytes = files.load(item.png);
    png(bytes, item.viewport);
    if (item.id === id) selected = bytes;
    return { ...item, caseId, bytes: bytes.length, sha256: hash(bytes) };
  });
  files.finish();
  const bundle: ScreenBundle = { version: 1, sha256: hash(raw), bytes: raw.length, scenarios };
  return { bundle, selected };
}

export function collectScreens(record: string, report: ParsedCheckReport): ScreenBundle | undefined {
  try {
    const cases = !report.issue && (report.format === "tap" || report.format === "junit") ? report.cases : null;
    return inspect(record, cases)?.bundle;
  } catch { return invalid(); }
}

export function screenBytes(record: string, bundle: ScreenBundle, id: string): Buffer {
  try {
    const cases = bundle.scenarios.map(s => ({ id: s.caseId, name: s.assertion, status: s.status }));
    const result = inspect(record, cases, id);
    if (!result?.selected || !isDeepStrictEqual(result.bundle, bundle)) invalid();
    return result.selected;
  } catch { return invalid(); }
}
