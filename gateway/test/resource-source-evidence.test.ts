import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { TaskStore } from "../src/task-store.js";
import { WorkBuddyQuotaCollector } from "../src/quota-observation.js";
import { WorkbenchHttpServer, workbenchHealth } from "../src/workbench-http.js";
import type { TaskApplicationService } from "../src/task-application-service.js";
import {
  SOURCE_EVIDENCE_SCHEMA,
  buildSourceEvidenceDocument,
  type SourceEvidenceEntry,
} from "../src/resource-source-evidence.js";

const row = (overrides: Record<string, unknown> = {}) => ({
  uid: "private-account-id",
  nickname: "private nickname",
  realm: "cn",
  model: "example-model",
  used: 20,
  budget: 100,
  remaining: 80,
  reset_at: null,
  cooling: false,
  estimated: false,
  ...overrides,
});

function entry(overrides: Partial<SourceEvidenceEntry> = {}): SourceEvidenceEntry {
  return {
    endpoint: "usage_remaining",
    collection: "collected",
    code: null,
    configuration: { ok: true, origin: "http://127.0.0.1:1", authenticated: true, panelToken: false },
    conformance: { endpoint: "usage_remaining", conformance: "complete", rowsRead: 1, rowsRejected: 0, missingFields: [], rejectedReasons: [] },
    freshness: { status: "fresh", ageSeconds: 2, sourceSkewSeconds: 0, reason: "within_max_age" },
    collectedAt: "2026-11-15T00:00:00.000Z",
    sourceObservedAt: "2026-11-15T00:00:00.000Z",
    expiresAt: "2026-11-15T00:01:30.000Z",
    limitations: ["routing_unverified"],
    ...overrides,
  };
}

test("an endpoint nobody has read stays unknown, and the document says why", () => {
  const now = new Date("2026-11-15T01:02:03.000Z");
  const document = buildSourceEvidenceDocument({
    now,
    collectors: [
      { connectionId: "quota-source", endpoint: "usage_remaining", status: "unknown", evidence: null, reason: "no usage source is configured for this process" },
      { connectionId: "credit-source", endpoint: "balance_summary", status: "unknown", evidence: null, reason: "no credit source is configured for this process" },
      { connectionId: "models", endpoint: "models", status: "unknown", evidence: null, reason: "the model list is read by the admission-time rate verifier" },
    ],
  });
  assert.equal(document.schemaVersion, SOURCE_EVIDENCE_SCHEMA);
  assert.equal(document.readOnly, true);
  assert.equal(document.observedAt, "2026-11-15T01:02:03.000Z");
  assert.deepEqual(document.collectors.map(item => item.status), ["unknown", "unknown", "unknown"]);
  assert.equal(document.collectors[0]?.evidence, null);
  assert.match(String(document.collectors[0]?.reason), /no usage source is configured/);
  assert.ok(document.unprovidedFacts.length > 0, "the endpoints publish no per-request identity");
  assert.match(document.note, /GET 不会触发采集/);
});

test("a collected reading keeps its own check, conformance and freshness unchanged", () => {
  const collected = entry();
  const stale = entry({ freshness: { status: "stale", ageSeconds: 600, sourceSkewSeconds: 0, reason: "max_age_exceeded" }, collectedAt: "2026-11-14T23:00:00.000Z" });
  const document = buildSourceEvidenceDocument({
    now: new Date("2026-11-15T00:10:00.000Z"),
    collectors: [
      { connectionId: "local-source", endpoint: "usage_remaining", status: "ready", evidence: collected, reason: null },
      { connectionId: "other-source", endpoint: "usage_remaining", status: "ready", evidence: stale, reason: null },
    ],
  });
  assert.deepEqual(document.collectors[0]?.evidence, collected);
  assert.deepEqual(document.collectors[1]?.evidence, stale, "a stale reading is never smoothed into fresh");
});

function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "source-evidence-"));
  const store = new TaskStore(path.join(dir, "tasks.sqlite"));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return { dir, store };
}

async function source(
  t: { after: (fn: () => void | Promise<void>) => void },
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
) {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing socket");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close(error => (error ? reject(error) : resolve()));
  }));
  return `http://127.0.0.1:${address.port}`;
}

const input = (baseUrl: string, overrides: Record<string, unknown> = {}) => ({
  id: "local-source",
  baseUrl,
  apiKey: "synthetic-private-key",
  intervalMs: 1000,
  maxAgeMs: 10000,
  timeoutMs: 5000,
  ...overrides,
});

test("the collector keeps what its own poll saw, and a failed poll holds no reading", async t => {
  const f = fixture(t);
  let fail = false;
  const url = await source(t, (_request, response) => {
    if (fail) {
      response.statusCode = 503;
      response.end(JSON.stringify({ error: "unavailable" }));
      return;
    }
    response.end(JSON.stringify({ generated_at: Date.now() / 1000, rows: [row()] }));
  });
  const collector = new WorkBuddyQuotaCollector(f.store.quotas, input(url));
  assert.equal(collector.evidence, null, "no poll yet means no evidence, not a default");
  assert.equal(collector.connectionId, "local-source");

  await collector.collect();
  const good = collector.evidence;
  assert.ok(good, "a completed poll records its evidence");
  assert.equal(good.collection, "collected");
  assert.equal(good.endpoint, "usage_remaining");
  assert.equal(good.code, null);
  assert.equal(good.freshness.status, "fresh");
  assert.equal(good.freshness.reason, "within_max_age");
  assert.ok(good.conformance, "the payload is checked against the capability statement");
  assert.notEqual(good.conformance.conformance, "invalid");
  assert.ok(good.collectedAt && good.expiresAt, "the reading keeps the clock it was observed with");
  assert.ok(good.limitations.includes("shared_pool"));

  fail = true;
  // The collector space their own polls by intervalMs; waiting is what a real
  // process does between ticks, and it keeps the second reading a real one.
  await new Promise(resolve => setTimeout(resolve, 1100));
  await collector.collect();
  const bad = collector.evidence;
  assert.ok(bad, "a failed poll is still recorded");
  assert.equal(bad.collection, "failed");
  assert.equal(bad.freshness.status, "unavailable");
  assert.equal(bad.freshness.reason, "not_collected");
  assert.equal(bad.collectedAt, null, "a failed poll never borrows the previous reading's clock");
  assert.equal(bad.sourceObservedAt, null);
  assert.equal(bad.expiresAt, null);
  assert.ok(bad.code, "the failure keeps its own reason");
  await collector.stop();
});

test("the evidence route is read-only, refuses a query and never collects on a read", async t => {
  const f = fixture(t);
  let polls = 0;
  let observes = 0;
  const document = buildSourceEvidenceDocument({
    now: new Date("2026-11-15T02:00:00.000Z"),
    collectors: [{ connectionId: "local-source", endpoint: "usage_remaining", status: "unknown", evidence: null, reason: "no poll has finished in this process yet" }],
  });
  const service = {
    readQuotaResources: () => {
      polls++;
      return f.store.quotas.read();
    },
  } as unknown as TaskApplicationService;
  const server = new WorkbenchHttpServer({
    service,
    health: () => workbenchHealth({ runtime: { release: "test", packageVersion: "test", startedAt: "test" } }),
    sourceEvidence: {
      observe: () => {
        observes++;
        return document;
      },
    },
  });
  const port = await server.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/workbench/v1/resources/source-evidence`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { schemaVersion: string; collectors: Array<{ status: string }> };
    assert.equal(body.schemaVersion, SOURCE_EVIDENCE_SCHEMA);
    assert.deepEqual(body.collectors.map(item => item.status), ["unknown"]);
    assert.equal(observes, 1);
    assert.equal(polls, 0, "reading the evidence never reads the quota store and never polls the source");

    const queried = await fetch(`http://127.0.0.1:${port}/workbench/v1/resources/source-evidence?limit=1`);
    assert.equal(queried.status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/workbench/v1/resources/source-evidence`, { method: "POST" })).status, 405);
  } finally {
    await server.close();
  }

  const failing = new WorkbenchHttpServer({
    service,
    health: () => workbenchHealth({ runtime: { release: "test", packageVersion: "test", startedAt: "test" } }),
    sourceEvidence: { observe: () => { throw new Error("no evidence"); } },
  });
  const failingPort = await failing.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${failingPort}/workbench/v1/resources/source-evidence`);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /SOURCE_EVIDENCE_UNAVAILABLE/);
  } finally {
    await failing.close();
  }
});
