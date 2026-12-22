import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { inspectSchema } from "../src/schema-report.js";
import { TaskStore } from "../src/task-store.js";
import { buildIsolatedEnv } from "./support/isolated-env.js";

const gateway = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function digest(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function startHost(database: string): Promise<{ port: number; child: ReturnType<typeof spawn> }> {
  const child = spawn(process.execPath, ["scripts/workbench-desktop-host.mjs"], {
    cwd: gateway,
    env: buildIsolatedEnv(path.dirname(database), {
      WORKBUDDY_DB_FILE: database,
      WORKBUDDY_CONFIG_DIR: path.dirname(database),
      WORKBUDDY_CLI_ELECTRON: path.join(path.dirname(database), "absent.exe"),
      WORKBUDDY_WORKBENCH_DIAGNOSTICS: "0",
    }),
    // The desktop app keeps this host's stdin open for its lifetime; a closed stdin
    // makes the host shut down right after it announces the port.
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffered = "";
  const ready = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the window host never became ready: ${buffered.slice(-400)}`)), 30_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffered += chunk;
      for (const line of buffered.split(/\r?\n/)) {
        if (!line.includes("desktop_host_ready")) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number; readOnly?: boolean };
          if (typeof parsed.port === "number") {
            clearTimeout(timer);
            resolve(parsed.port);
          }
        } catch {
          // a partially written line: wait for the rest
        }
      }
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`the window host exited with ${code}: ${buffered.slice(-400)}`));
    });
  });
  return { port: await ready, child };
}

test("the window's own gateway opens the ledger without migrating it", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wb-p22-window-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const database = path.join(directory, "tasks.sqlite");
  new TaskStore(database).close();
  const before = digest(database);
  const beforeReport = inspectSchema(database);
  assert.ok(beforeReport.pending.includes("automation_meta (table)"), "the fixture predates the automation tables");

  const { port, child } = await startHost(database);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workbench/v1/readiness`);
    assert.equal(response.status, 200, "the read-only window host answers readiness");
    const body = (await response.json()) as { value?: { readOnly?: boolean; layers?: unknown[] } };
    assert.equal(body.value?.readOnly, true, "the window host describes itself as read-only");
    assert.equal(body.value?.layers?.length, 5, "every readiness layer is reported");
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("exit", resolve));
  }

  assert.equal(digest(database), before, "starting the window host does not rewrite the ledger file");
  const afterReport = inspectSchema(database);
  assert.deepEqual(afterReport.pending, beforeReport.pending, "the window host adds no table and no column");
  assert.equal(afterReport.readable, true);
});
