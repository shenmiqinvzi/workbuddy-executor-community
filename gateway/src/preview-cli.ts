import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { parseArgs } from "node:util";
import { readPreviewPage } from "./preview-page.js";

const host = "127.0.0.1";
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const usage = "node dist/preview-cli.js (--inspect | --start <fingerprint>) --workspace <absolute> " +
  "--page <relative.html> --address http://127.0.0.1:<port>/ --timeout-ms <1000..600000> --stop stdin";

function request(args: string[]) {
  const string = { type: "string" } as const;
  const { values, tokens } = parseArgs({
    args, strict: true, allowPositionals: false, tokens: true,
    options: { inspect: { type: "boolean" }, start: string, workspace: string, page: string,
      address: string, "timeout-ms": string, stop: string },
  });
  const { workspace, page, address, stop, start, inspect } = values;
  const duration = values["timeout-ms"];
  const port = Number(address?.match(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/$/)?.[1]);
  if (tokens.length !== Object.keys(values).length || !!inspect === (start !== undefined) ||
      !workspace || !page || !address || !duration || stop !== "stdin" ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^[1-9][0-9]{3,5}$/.test(duration) || Number(duration) > 600_000) throw Error();
  const bytes = readPreviewPage(workspace, page);
  const plan = { version: 1, workspace, page, address, timeoutMs: Number(duration), stop,
    bytes: bytes.length, sha256: digest(bytes) };
  const fingerprint = digest(JSON.stringify(plan));
  if (!inspect && start !== fingerprint) throw Error();
  return { plan, bytes, port, fingerprint, inspect };
}

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-DNS-Prefetch-Control": "off",
  "Connection": "close",
};

function allowed(req: IncomingMessage, port: number, route: string) {
  const site = req.headers["sec-fetch-site"];
  return req.headers.host === host + ":" + port && req.url === route &&
    (req.method === "GET" || req.method === "HEAD") && !req.headers.origin &&
    (!site || site === "none" || site === "same-origin") &&
    !req.headers["transfer-encoding"] && !req.headers["content-length"];
}

// The CLI owns the listening handle. Nothing from the project runs on the
// host, and stopping a preview never looks up a process by port or PID.
async function preview({ plan, port, bytes }: ReturnType<typeof request>) {
  const route = "/" + randomBytes(24).toString("hex");
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    if (!allowed(req, port, route)) {
      res.writeHead(404, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Length": bytes.length });
    res.end(req.method === "GET" ? bytes : undefined);
  });
  server.maxConnections = 16;
  server.setTimeout(3000);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.off("error", reject);
      resolve();
    });
  });

  type Exit = "stdin" | "eof" | "timeout" | "signal";
  const input = process.stdin;
  let reason: Exit;
  try {
    reason = await new Promise<Exit>((resolve, reject) => {
      const signal = () => finish("signal");
      const data = (chunk: Buffer) => {
        if (chunk.includes(10) || chunk.includes(13)) finish("stdin");
      };
      const eof = () => finish("eof");
      function finish(why: Exit, error?: Error) {
        clearTimeout(timer);
        process.off("SIGINT", signal).off("SIGTERM", signal);
        input.off("data", data).off("end", eof).off("error", eof).off("close", eof);
        // After the first read, a paused Windows pipe can keep this standalone
        // CLI alive while the parent still holds the write end.
        input.destroy();
        server.off("error", failed);
        if (error) reject(error);
        else resolve(why);
      }
      function failed(error: Error) { finish("signal", error); }
      const timer = setTimeout(() => finish("timeout"), plan.timeoutMs);
      server.once("error", failed);
      process.once("SIGINT", signal).once("SIGTERM", signal);
      input.once("end", eof).once("close", eof).once("error", eof).on("data", data);
      console.log(JSON.stringify({ status: "ready", url: plan.address + route.slice(1), timeoutMs: plan.timeoutMs }));
      if (input.destroyed || input.readableEnded) eof();
    });
  } finally {
    await new Promise<void>(done => {
      server.close(() => done());
      server.closeAllConnections();
    });
  }
  console.log(JSON.stringify({ status: "stopped", reason }));
}

async function main() {
  let spec;
  try { spec = request(process.argv.slice(2)); }
  catch {
    console.error("预览参数、静态页面或确认摘要无效。请检查内容并重新核对。");
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  if (spec.inspect) {
    console.log(JSON.stringify({ status: "inspected", ...spec.plan, fingerprint: spec.fingerprint }));
    return;
  }
  await preview(spec);
}

main().catch(() => {
  console.error("本地预览服务不可用。请核对指定端口和终端，不会接管已有服务。");
  process.exitCode = 2;
});
