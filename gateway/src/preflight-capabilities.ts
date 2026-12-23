import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { PreflightCheck } from "./dispatch-preflight-types.js";
import { codeHashOf } from "./readiness.js";
import { runtimeVersion } from "./runtime-version.js";

/** An observation supplied by the client, never inferred from the server's own tools. */
export const clientToolsSchema = z.array(z.object({
  name: z.string().min(1).max(200),
  parameters: z.array(z.string().min(1).max(200)).max(200).optional(),
  inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).optional(),
})).max(512).optional().describe("Optional current MCP tools/list tools array, or [{name, parameters: [field names]}]. Omit if unavailable.");

type Version = { packageVersion?: string; codeHash?: string };
const restart = "确认安装目录和版本，重启对应的网关进程，再重新预检。";
const refresh = "重新连接对应的 MCP 服务，刷新 tools/list；若清单仍旧，请重启客户端后再预检。";

/** Compare independent observations. The caller cannot supply either version through MCP. */
export function checkPreflightVersions(running: Version & { pid: number }, disk: Version, compiled: boolean): PreflightCheck[] {
  const mismatch = !!running.packageVersion && !!disk.packageVersion && running.packageVersion !== disk.packageVersion;
  const checks: PreflightCheck[] = [
    { code: "runtime.version", required: true, source: "runtime-version (process startup)",
      status: running.packageVersion ? "ready" : "unknown",
      message: `运行进程 PID ${running.pid}，启动时版本 ${running.packageVersion ?? "未知"}。`, next: running.packageVersion ? "" : restart },
    { code: "disk.version", required: true, source: "package.json",
      status: !disk.packageVersion ? "unknown" : mismatch ? "blocked" : "ready",
      message: !disk.packageVersion ? "无法读取磁盘上的网关版本。" : `磁盘版本 ${disk.packageVersion}${mismatch ? " 与运行进程不一致" : ""}。`,
      next: !disk.packageVersion || mismatch ? restart : "" },
  ];
  const comparable = compiled && !!running.codeHash && !!disk.codeHash;
  const matches = comparable && running.codeHash === disk.codeHash;
  checks.push({ code: "runtime.code", required: compiled, source: "runtime-version / readiness.codeHashOf",
    status: !comparable ? "unknown" : matches ? "ready" : "blocked",
    message: !compiled ? "正在直接运行 TypeScript 源码，无法比较已构建的 JavaScript 文件。"
      : !comparable ? "缺少运行进程或磁盘代码摘要。" : matches ? "运行进程与磁盘代码摘要一致。" : "启动后的磁盘代码已变化。",
    next: !compiled ? "发布验证时从构建产物启动并复查。" : matches ? "" : restart });
  return checks;
}

function readDiskVersion(root: string, compiled: boolean): Version {
  let packageVersion: string | undefined;
  try {
    const version = JSON.parse(fs.readFileSync(path.join(root, "..", "package.json"), "utf8")).version;
    if (typeof version === "string" && /^[0-9A-Za-z.+-]{1,100}$/.test(version)) packageVersion = version;
  } catch { /* Keep the observation unknown. Do not substitute the process version. */ }
  return { packageVersion, codeHash: compiled ? codeHashOf(root) : undefined };
}

export function checkPreflightCapabilities(input: {
  clientTools?: unknown;
  requiredTools: Readonly<Record<string, readonly string[]>>;
}): PreflightCheck[] {
  const file = fileURLToPath(import.meta.url);
  const compiled = file.endsWith(".js");
  const checks = checkPreflightVersions(runtimeVersion, readDiskVersion(path.dirname(file), compiled), compiled);
  const requirements = Object.entries(input.requiredTools);
  if (!requirements.length) return checks;

  const source = "client tools/list";
  const parsed = clientToolsSchema.safeParse(input.clientTools);
  if (!parsed.success || !parsed.data) {
    checks.push({ code: "client.tools", source, required: input.clientTools !== undefined, status: "unknown",
      message: parsed.success ? "未提供客户端工具清单，无法判断缓存的工具和参数。" : "客户端工具清单格式无效。",
      next: "可提供本次客户端实际看到的 tools/list 工具数组后复查。" });
    return checks;
  }
  for (const [name, required] of requirements) {
    const entries = parsed.data.filter(item => item.name === name);
    const tool = entries[0];
    if (!tool || entries.length !== 1) {
      checks.push({ code: `client.tool.${name}`, source, required: true, status: "blocked",
        message: tool ? `客户端清单包含重复的 ${name}，无法确定能力。` : `客户端缺少工具 ${name}。`, next: refresh });
      continue;
    }
    const schema = tool.inputSchema;
    const fields = schema ? Object.keys(schema.properties ?? {}) : tool.parameters;
    for (const field of required) {
      if (fields?.includes(field)) continue;
      checks.push({ code: `client.parameter.${name}.${field}`, source, required: true, status: fields ? "blocked" : "unknown",
        message: fields ? `${name} 缺少参数 ${field}。` : `未提供 ${name} 的参数定义，无法确认 ${field}。`, next: refresh });
    }
  }
  if (!checks.some(check => check.source === source)) {
    checks.push({ code: "client.tools", source, required: true, status: "ready", message: "客户端清单包含所需工具和参数。", next: "" });
  }
  return checks;
}
