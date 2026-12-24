import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { loadConfig } from "./config.js";
import { TaskCoordinator } from "./coordinator.js";
import { CrossReviewDecisions } from "./cross-review-decisions.js";
import { CrossReviewDispatch } from "./cross-review-dispatch.js";
import { CrossReviewDrafts } from "./cross-review-drafts.js";
import { CrossReviewInputs } from "./cross-review-inputs.js";
import { CrossReviewRepair } from "./cross-review-repair.js";
import { assertDesktopDispatchDatabase } from "./desktop-dispatch-runtime.js";
import { loadDotEnv } from "./env.js";
import { runsDirectory } from "./run-journal.js";
import { TaskApplicationService } from "./task-application-service.js";
import { TaskStore } from "./task-store.js";
import { WorkBuddyClient } from "./workbuddy-client.js";

const invalid = (): never => { throw new AdmissionError("CROSS_REVIEW_DECISION_INVALID", ""); };
const missing = (): never => { throw new AdmissionError("CROSS_REVIEW_DATABASE_REQUIRED", ""); };

async function readRequest(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) return invalid();
    bytes += chunk.length;
    if (bytes > 128 * 1024) throw new AdmissionError("CROSS_REVIEW_DECISION_TOO_LARGE", "");
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    const request: unknown = JSON.parse(text);
    if (!request || typeof request !== "object" || Array.isArray(request)) return invalid();
    // JSON.parse already checked the grammar, but it would silently collapse
    // repeated names, including keys written using different escape sequences.
    const objects: Set<string>[] = [];
    for (const token of text.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*(:)?/g)) {
      if (token[0] === "{") objects.push(new Set());
      else if (token[0] === "}") objects.pop();
      else if (token[2]) {
        const names = objects.at(-1), name: string = JSON.parse(token[1]!);
        if (!names || names.has(name)) return invalid();
        names.add(name);
      }
    }
    return request;
  } catch { return invalid(); }
}

function checkDatabase(file: string) {
  if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
      (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(":")))) return missing();
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const entry = fs.lstatSync(dir);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return missing();
    if (dir === path.dirname(dir)) break;
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) return missing();
  }
  const db = fs.lstatSync(file, { bigint: true });
  if (!db.isFile() || db.nlink !== 1n || !db.size) return missing();
  return [db.dev, db.ino, db.birthtimeNs].join(":");
}

// TaskStore normally bootstraps a new installation. Check the explicitly
// selected database read-only before opening a writer for this one record.
function existingConfig() {
  const selected = process.env.WORKBUDDY_DB_FILE?.trim();
  if (!selected || !path.isAbsolute(selected) || /^[\\/]{2}/.test(selected)) return missing();
  loadDotEnv();
  const config = loadConfig();
  if (path.resolve(selected) !== config.dbFile) return missing();
  try {
    const identity = checkDatabase(config.dbFile);
    assertDesktopDispatchDatabase(config);
    if (checkDatabase(config.dbFile) !== identity) return missing();
    return config;
  } catch { return missing(); }
}

async function record() {
  const saveRepairInput = process.argv.length === 3 && process.argv[2] === "--save-repair-input";
  if (process.argv.length !== 2 && !saveRepairInput) return invalid();
  const request = await readRequest();
  const config = existingConfig();
  const store = new TaskStore(config.dbFile,runsDirectory(config));
  try {
    const runs = runsDirectory(config);
    const service = new TaskApplicationService(
      new TaskCoordinator(config, store, new WorkBuddyClient(config)), config.maxTaskAttempts ?? 3, runs);
    const inputs = new CrossReviewInputs(store, runs);
    const drafts = new CrossReviewDrafts(inputs, store, service, async () => { throw new Error("Catalog disabled"); });
    const dispatch = new CrossReviewDispatch(store, service, inputs, drafts, runs);
    const decisions = new CrossReviewDecisions(store, inputs, dispatch);
    if (saveRepairInput) {
      const { CrossReviewExport } = await import("./cross-review-export.js");
      const repair = new CrossReviewRepair(store, inputs, decisions);
      const { exportId, receiptDigest, adoptionAuthorized, discardAuthorized, dispatchAuthorized } =
        await new CrossReviewExport(store, inputs, repair).saveFromLocalCoordinator(request);
      if (adoptionAuthorized !== false || discardAuthorized !== false || dispatchAuthorized !== false ||
          typeof exportId !== "string" || !exportId || typeof receiptDigest !== "string" || !receiptDigest) return invalid();
      return { ok: true, exportId, receiptDigest, adoptionAuthorized, discardAuthorized, dispatchAuthorized };
    }
    const { inputId, requestId, decisionDigest, adoptionAuthorized } = decisions.recordFromLocalCoordinator(request);
    if (adoptionAuthorized !== false) return invalid();
    return { ok: true, inputId, requestId, decisionDigest, adoptionAuthorized };
  } finally { store.close(); }
}

try {
  process.stdout.write(JSON.stringify(await record()) + "\n");
} catch (error) {
  const code = error instanceof AdmissionError && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : "CROSS_REVIEW_DECISION_FAILED";
  process.stderr.write(JSON.stringify({ ok: false, code }) + "\n");
  process.exitCode = 1;
}
