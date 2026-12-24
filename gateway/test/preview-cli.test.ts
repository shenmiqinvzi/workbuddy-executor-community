import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";

const host = "127.0.0.1";
const page = "<main>sample</main>";
const gateway = path.resolve(import.meta.dirname, "..");
type Plan = { workspace: string; port: number; timeoutMs: number };

async function listen(port = 0) {
  const server = http.createServer((_req, res) => res.end("existing service"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    port: address.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

async function freePort(port = 0) {
  const probe = await listen(port);
  await probe.close();
  return probe.port;
}

async function fixture(t: TestContext, timeoutMs = 15_000): Promise<Plan> {
  const workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "preview-cli-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3 }));
  fs.writeFileSync(path.join(workspace, "index.html"), page);
  return { workspace, port: await freePort(), timeoutMs };
}

// Never pass a capability URL to an assertion, an exception message or a test name.
function message(line: string | undefined): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(line ?? ""); }
  catch { assert.fail("Expected a JSON lifecycle event"); }
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid lifecycle event");
  return value as Record<string, unknown>;
}

function probe(port: number, route = "/", method = "GET", headers: http.OutgoingHttpHeaders = {}) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const fail = () => reject(Error("Loopback request failed"));
    const req = http.request({ host, port, path: route, method, headers, agent: false }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", data => { body += data; });
      res.on("error", fail).on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", fail).setTimeout(3000, () => req.destroy(Error("Request timed out"))).end();
  });
}

type Ready = (child: ChildProcessWithoutNullStreams, route: string) => Promise<void>;

async function invoke(plan: Plan, fingerprint?: string, onReady?: Ready) {
  const address = "http://" + host + ":" + plan.port + "/";
  const mode = fingerprint === undefined ? ["--inspect"] : ["--start", fingerprint];
  const child = spawn(process.execPath, ["--import", "tsx", "src/preview-cli.ts", ...mode,
    "--workspace", plan.workspace, "--page", "index.html", "--address", address,
    "--timeout-ms", String(plan.timeoutMs), "--stop", "stdin"], {
    cwd: gateway, windowsHide: true, timeout: 25_000, killSignal: "SIGKILL",
  });
  const finished = new Promise<number | null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", code => resolve(code));
  });
  const lines: string[] = [];
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
  const first = new Promise<string | undefined>(resolve => {
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
    output.on("line", line => { lines.push(line); resolve(line); });
    output.on("close", () => resolve(undefined));
  });
  try {
    let route: string | undefined;
    if (onReady) {
      const ready = message(await first);
      assert.ok(ready.status === "ready" && typeof ready.url === "string" && ready.url.startsWith(address),
        "Preview must bind only to the inspected loopback origin");
      route = ready.url.slice(address.length - 1);
      assert.ok(/^\/[a-zA-Z0-9_-]+$/.test(route), "Expected a private, non-root preview path");
      await onReady(child, route);
    }
    const code = await finished;
    assert.ok(code !== null, "The CLI crashed, was killed or failed to exit");
    if (route) assert.ok(![stderr, ...lines.slice(1)].join("\n").includes(route),
      "The preview path must only appear in the ready event");
    const transcript = [stderr, ...lines].join("\n");
    assert.ok(!transcript.includes("sample"), "CLI output disclosed page text");
    if (code !== 0) {
      assert.ok(!transcript.includes(path.basename(plan.workspace)), "Failure disclosed a local path");
      assert.ok(!transcript.includes('"ready"'), "A rejected preview emitted ready");
    }
    return { lines, code };
  } finally {
    // A failed assertion must not strand a child or terminate another listener.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await finished;
  }
}

async function inspect(plan: Plan) {
  const { code, lines } = await invoke(plan);
  assert.equal(code, 0);
  assert.equal(lines.length, 1);
  const result = message(lines[0]);
  assert.ok(result.status === "inspected" && typeof result.fingerprint === "string" &&
    /^[0-9a-f]{64}$/.test(result.fingerprint) && !("url" in result), "Missing inspection without a live URL");
  await freePort(plan.port);
  return result.fingerprint;
}

async function lifecycle(plan: Plan, fingerprint: string, reason: string, ready: Ready) {
  const { code, lines } = await invoke(plan, fingerprint, ready);
  assert.equal(code, 0);
  assert.equal(lines.length, 2);
  const stopped = message(lines[1]);
  assert.ok(stopped.status === "stopped" && stopped.reason === reason, "Unexpected preview stop reason");
  await freePort(plan.port);
}

test("U12.3 inspected page serves only its own URL until Enter and leaves an unrelated service alive", async t => {
  const existing = await listen();
  t.after(existing.close);
  const plan = await fixture(t);
  const fingerprint = await inspect(plan);
  await lifecycle(plan, fingerprint, "stdin", async (child, route) => {
    const get = await probe(plan.port, route);
    assert.equal(get.status, 200);
    assert.ok(get.body === page);
    assert.ok(get.headers["cache-control"] === "no-store" && get.headers["referrer-policy"] === "no-referrer");
    assert.ok(get.headers["content-security-policy"]?.includes("default-src 'none'"));
    const head = await probe(plan.port, route, "HEAD");
    assert.ok(head.status === 200 && head.body === "" && head.headers["content-length"] === String(Buffer.byteLength(page)));
    for (const rejected of [
      await probe(plan.port), await probe(plan.port, "/index.html"), await probe(plan.port, route, "POST"),
      await probe(plan.port, route, "GET", { host: "localhost:" + plan.port }),
      await probe(plan.port, route, "GET", { "sec-fetch-site": "cross-site" }),
    ]) assert.ok(rejected.status >= 400 && rejected.status < 500 && !rejected.body.includes("sample"));
    child.stdin.write("\r\n");
  });
  assert.ok((await probe(existing.port)).body === "existing service");
});

test("U12.3 EOF and timeout release the preview while its parent remains alive", async t => {
  const plan = await fixture(t, 1000);
  const fingerprint = await inspect(plan);
  await lifecycle(plan, fingerprint, "eof", async child => { child.stdin.end(); });
  let start = 0;
  await lifecycle(plan, fingerprint, "timeout", async (_child, route) => {
    start = performance.now();
    assert.equal((await probe(plan.port, route)).status, 200);
  });
  assert.ok(performance.now() - start >= plan.timeoutMs - 200, "Preview timed out before its deadline");
});

// Windows terminates the process directly for child.kill("SIGTERM").
if (process.platform !== "win32") test("U12.3 SIGTERM closes the listening handle before exiting normally", async t => {
  const plan = await fixture(t);
  await lifecycle(plan, await inspect(plan), "signal", async child => { assert.ok(child.kill("SIGTERM")); });
});

test("U12.3 changing the page or lifetime after inspection refuses startup and reveals no page text", async t => {
  const plan = await fixture(t);
  const fingerprint = await inspect(plan);
  assert.notEqual((await invoke({ ...plan, timeoutMs: plan.timeoutMs + 1 }, fingerprint)).code, 0);
  fs.writeFileSync(path.join(plan.workspace, "index.html"), "<main>sample edited</main>");
  assert.notEqual((await invoke(plan, fingerprint)).code, 0);
  await freePort(plan.port);
});

test("U12.3 a port occupied after inspection belongs to the original listener even after startup fails", async t => {
  const plan = await fixture(t);
  const fingerprint = await inspect(plan);
  const existing = await listen(plan.port);
  t.after(existing.close);
  assert.ok((await probe(plan.port)).body === "existing service");
  assert.notEqual((await invoke(plan, fingerprint)).code, 0);
  assert.ok((await probe(plan.port)).body === "existing service");
});

test("U12.3 inspection rejects ambiguous options, non-loopback addresses and unbounded service plans", async t => {
  const plan = await fixture(t);
  const base = ["--inspect", "--workspace", plan.workspace, "--page", "index.html"];
  const endpoint = "--address", address = "http://127.0.0.1:" + plan.port + "/";
  const lifetime = ["--timeout-ms", "1000", "--stop", "stdin"];
  for (const tail of [
    [endpoint, "http://0.0.0.0:4000/", ...lifetime],
    [endpoint, "http://localhost:4000/", ...lifetime],
    [endpoint, "http://127.0.0.1:65536/", ...lifetime],
    [endpoint, address + "?redirect=1", ...lifetime],
    [endpoint, address, "--timeout-ms", "600001", "--stop", "stdin"],
    [endpoint, address, "--timeout-ms", "1000"],
    [endpoint, address, ...lifetime, endpoint, address],
    [endpoint, address, ...lifetime, "--start", "0".repeat(64)],
  ]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/preview-cli.ts", ...base, ...tail],
      { cwd: gateway, windowsHide: true, encoding: "utf8", timeout: 15_000 });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(plan.workspace));
  }
  await freePort(plan.port);
});
