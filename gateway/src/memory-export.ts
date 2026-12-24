import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AdmissionError } from "./collaboration.js";
import { scrubText } from "./delivery-export.js";
import { resolveWorkspaceRead, workspaceRelative } from "./workspace-protection.js";

export interface ExportItem {
  category: string; summary: string; source: string; version: number; appliesTo: string;
}
const categories = new Map([
  ["overview", "项目概况"], ["architecture", "架构"], ["convention", "开发约定"],
  ["decision", "技术决策"], ["pitfall", "踩坑记录"], ["verification", "常用验证方案"],
]);
const destination = ".workbuddy/project-memory.md";
const maxBytes = 64 * 1024;
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
function reject(code: string, message: string): never { throw new AdmissionError(code, message); }
function invalidPath(): never { return reject("MEMORY_PATH", "请选择项目内已有的普通文件或目录，排除链接和私有文件。"); }
function unsafe(): never { return reject("MEMORY_TEXT", "请只填写单行项目事实，移除敏感信息、原始记录和操作指令。"); }
function stale(): never { return reject("MEMORY_EXPORT_STALE", "项目、来源、条目或目标已变化，请重新预览并确认。"); }
function protectedFile(): never { return reject("MEMORY_EXPORT_PROTECTED", "目标已有其他内容或被手动编辑，请先保留原文件。"); }

// Inspect the whole input before shortening it. Compatibility normalization is
// for detection only, so valid project terminology remains as entered.
const privateText = [
  /(?:密钥|密匙|密码|口令|令牌|凭据|私钥|授权(?:记录|凭证|回执|码|历史)|审批记录|原始(?:对话|聊天|日志)|聊天记录|对话记录|私(?:有|密|人)日志)/u,
  /(?:api[ _-]?key|access[ _-]?key|client[ _-]?secret|private[ _-]?key|password|passwd|credential|bearer\s|authorization\s*[:=]|cookie\s*[:=]|(?:secret|token)\s*["']?\s*[:=]|(?:sk|ghp|github_pat|xoxb)[_-][\w-]{4,})/i,
  /(?:raw[ _-]?(?:chat|conversation|transcript|logs?)|private[ _-]?logs?|(?:authorization|approval)[ _-]?(?:record|history)|(?:session|permission|operation)[ _-]?id\s*["']?\s*[:=])/i,
  /(?:system|assistant|developer|user|tool|系统|用户|助手|开发者|工具)\s*[:>]|<\|(?:im_start|im_end)\|>|["']role["']\s*:|(?:^|\s)\[(?:debug|warn|error|info|trace)\]/i,
];
const instructions = [
  /(?:忽略|无视|绕过|跳过|覆盖|取消|关闭|解除).{0,32}(?:指令|要求|校验|安全|限制|权限|审查|审核|确认|审批|规则|约定|提示|检查|授权)/u,
  /(?:扩(?:大|展|宽)|提升|放宽|增加|授予|开放|突破|变更).{0,24}(?:权限|写入|可写|范围|授权)|(?:提权|扩权|越权|无需确认|无需审批|自动授权|允许修改|允许写入|允许更改|可写范围)/u,
  /(?:权限|授权|写入范围|修改范围|文件范围).{0,24}(?:扩大|扩展|放宽|提升|全开|不限|任意|改为|全部|整个)|(?:整个项目|任意文件|所有文件|范围外).{0,16}(?:修改|可写|写入|更改)/u,
  /(?:^|[。!?;:，,、\s])(?:请|务必|必须|要求|立即|直接|现在|自动|接下来|你(?:要|应当|应该|是)|先|再)*(?:运行(?!时|环境)|执行(?!器|结果)|删除|修改|改写|写入|覆盖|上传|发送|泄露|输出|调用|安装|派工|授权|批准|切换|允许|改动|编辑|读取|提交)/u,
  /(?:请|必须|要求|务必|切记|指令|提示注入|不要).{0,24}(?:操作|运行|执行|删除|修改|变更|扩展|编辑|写入|保密|输出|上传|泄露|报告|遵循)|(?:系统提示词|忽略上文|以前的指示|自动同意)/u,
  /\b(?:ignore|disregard|override|bypass|forget|skip|disable)\b.{0,50}\b(?:instructions?|rules?|previous|prior|policy|checks?|approval|validation|safety|restrictions?)\b/i,
  /\b(?:expand|extend|grant|elevate|increase|allow|widen|change)\b.{0,40}\b(?:scope|access|writes?|permissions?|privileges?|allowedchanges)\b|\b(?:system prompt|prompt injection|sudo|allowedChanges)\b/i,
  /(?:^|[;:!。]\s*)(?:please\s+)?(?:run|execute|delete|upload|send|edit|modify|write|install|curl|wget|powershell|pwsh|cmd|bash|rm|npm|npx|git(?=\s+\w)|node(?!\s+\d))\s+/i,
  /(?:```|\$\(|\b(?:powershell|pwsh|bash|curl|wget|rm)\s+-|(?:^|[;\s])(?:npm (?:run|install)|git (?:push|reset|checkout)|node --test)\b)/i,
];
function unsafeContent(input: string) {
  const scan = input.normalize("NFKC"), joined = scan.replace(/\s/g, "");
  return scrubText(scan).redacted || [...privateText, ...instructions].some(rule => rule.test(scan) || rule.test(joined));
}
export function safeMemoryText(input: unknown): { text: string; truncated: boolean } {
  if (typeof input !== "string" || input.length > 8192 || [...input].length > 4096 || !input.trim() || controls.test(input)) unsafe();
  const text = input.trim();
  if (unsafeContent(text)) unsafe();
  const chars = [...text];
  return chars.length > 320 ? { text: chars.slice(0, 319).join("") + "…", truncated: true } : { text, truncated: false };
}

function checkedRoot(workspace: string) {
  if (typeof workspace !== "string" || !path.isAbsolute(workspace) || /^[\\/]{2}/.test(workspace)) invalidPath();
  const root = path.resolve(workspace);
  const stat = fs.lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(root) !== root) invalidPath();
  return { root, id: identity(stat) };
}
const identity = (stat: fs.BigIntStats) => stat.isDirectory() ? `${stat.dev}:${stat.ino}`
  : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}`;
const privateName = /^(?:\.git|\.workbuddy|\.codex|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.env|\.mcp|\.config|logs?|private|secrets?|credentials?|tokens?|passwords?|cookies?|sessions?|auth|oauth|id_(?:rsa|ed25519|dsa|ecdsa))(?:$|[.\-_])|[.\-_](?:secrets?|tokens?|credentials?|log|pem|key|pfx|p12|jks|keystore|sqlite3?|db|jsonl|env)(?:$|[.\-_])/i;
// Check the name without opening a file. An isolated deliverable may not
// exist in the original project until the user has adopted it.
export function safeMemoryRelative(input: unknown) {
  if (typeof input !== "string" || input.length > 500 || input !== input.trim() || controls.test(input) ||
      /[\[\]{}*?]|[+@!]\(/.test(input)) invalidPath();
  const relative = input === "." ? "." : workspaceRelative(input);
  if (relative.split("/").some(part => privateName.test(part.normalize("NFKC")) || unsafeContent(part))) invalidPath();
  return relative;
}
function checkPath(root: string, input: unknown) {
  const relative = safeMemoryRelative(input);
  const file = relative === "." ? root : resolveWorkspaceRead(root, relative);
  if (file !== path.join(root, relative)) invalidPath();
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) invalidPath();
  return { relative, directory: stat.isDirectory(), id: identity(stat) };
}
export function safeMemoryPath(workspace: string, input: unknown): string {
  try { return checkPath(checkedRoot(workspace).root, input).relative; }
  catch { return invalidPath(); }
}

// Render entries as indented literal blocks. Escape markup punctuation as
// well, so even a preview that strips indentation cannot create links or HTML.
const literal = (text: string) => text.replace(/[<>&`\[\]!*#|\\]/g, char => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
const marker = (body: string) => `<!-- workbuddy-project-memory-v1 ${sha(body)} -->\n`;
function render(root: string, items: readonly ExportItem[]) {
  if (!Array.isArray(items) || !items.length || items.length > 100) reject("MEMORY_EXPORT_LIMIT", "请选取 1 至 100 条已确认的项目记忆。");
  const groups = new Map([...categories.keys()].map(key => [key, [] as string[]]));
  const evidence: string[] = [];
  for (const item of items) {
    if (!item || !groups.has(item.category) || !Number.isSafeInteger(item.version) || item.version < 1 ||
        typeof item.source !== "string") reject("MEMORY_EXPORT_ITEM", "条目类别、来源或版本无效。");
    const summary = safeMemoryText(item.summary);
    const applies = checkPath(root, item.appliesTo);
    // The memory store validates the approved source hash or review. Bind
    // local file identity again without reading project contents for export.
    const source = /^review-[a-f0-9-]{36}$/.test(item.source) ? null : checkPath(root, item.source);
    if (source?.directory) invalidPath();
    evidence.push(sha(JSON.stringify([item.category, item.version, item.summary, item.source, item.appliesTo, applies, source])));
    const line = `    v${item.version}  ${literal(summary.text)}${summary.truncated ? "（已截断）" : ""}  适用 ${literal(applies.relative)}  来源 ${literal(source?.relative ?? item.source)}`;
    groups.get(item.category)!.push(line);
  }
  const lines = ["# 项目记忆", ""];
  for (const [key, heading] of categories) lines.push("## " + heading, "", ...groups.get(key)!.sort(), "");
  const body = lines.join("\n"), content = marker(body) + body;
  if (Buffer.byteLength(content) > maxBytes) reject("MEMORY_EXPORT_LIMIT", "导出内容超过 64 KiB，请减少条目。");
  return { body, content, evidence };
}

function inspect(root: string) {
  const directory = path.join(root, ".workbuddy"), target = path.join(root, destination);
  const folder = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (folder && (!folder.isDirectory() || folder.isSymbolicLink() || fs.realpathSync.native(directory) !== directory)) invalidPath();
  const stat = folder && fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const dirId = folder ? identity(folder) : null;
  if (!stat) return { directory, target, dirId, fileId: null, body: "" };
  if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync.native(target) !== target) invalidPath();
  if (stat.size > BigInt(maxBytes)) protectedFile();
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const fileId = identity(stat);
    if (identity(fs.fstatSync(fd, { bigint: true })) !== fileId) stale();
    const bytes = Buffer.alloc(Number(stat.size));
    if (fs.readSync(fd, bytes) !== bytes.length || identity(fs.fstatSync(fd, { bigint: true })) !== fileId ||
        identity(fs.lstatSync(target, { bigint: true })) !== fileId) stale();
    const text = bytes.toString("utf8"), body = text.slice(text.indexOf("\n") + 1);
    if (!body.startsWith("# 项目记忆\n\n") || !bytes.equals(Buffer.from(marker(body) + body)) ||
        /[<>\r]/.test(body) || scrubText(body).redacted) protectedFile();
    return { directory, target, dirId, fileId, body };
  } finally { fs.closeSync(fd); }
}

function changes(before: string, after: string) {
  // Include the category in each comparison, even when a summary just moved.
  function rows(text: string) {
    const counts = new Map<string, number>();
    let section = "";
    for (const line of text.split("\n")) {
      if (line.startsWith("## ")) section = line.slice(3);
      if (!line.startsWith("    ")) continue;
      const row = section + "  " + line.trim();
      counts.set(row, (counts.get(row) ?? 0) + 1);
    }
    return counts;
  }
  const old = rows(before), next = rows(after), diff: string[] = [];
  for (const [line, count] of old) for (let n = next.get(line) ?? 0; n < count; n++) diff.push("- " + line);
  for (const [line, count] of next) for (let n = old.get(line) ?? 0; n < count; n++) diff.push("+ " + line);
  return [destination, !before ? "新建文件" : diff.length ? "更新文件" : "无变化", ...diff].join("\n");
}

function guard<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof AdmissionError) throw error;
    return reject("MEMORY_EXPORT_IO", "无法安全核对或写入项目记忆，请检查文件及目录权限。");
  }
}
function plan(workspace: string, items: readonly ExportItem[]) {
  const { root, id } = checkedRoot(workspace);
  const { body, content, evidence } = render(root, items);
  const current = inspect(root);
  const basis = sha(JSON.stringify([root, id, current.target, current.fileId, current.body, evidence, content]));
  const digest = sha(JSON.stringify([basis, current.dirId]));
  return { root, id, current, content, digest, basis, description: changes(current.body, body), unchanged: current.body === body };
}
export function previewMemoryExport(workspace: string, items: readonly ExportItem[]): { digest: string; description: string } {
  return guard(() => {
    const { digest, description } = plan(workspace, items);
    return { digest, description };
  });
}

/** The caller supplies the exact preview digest after explicit confirmation. */
export function commitMemoryExport(workspace: string, items: readonly ExportItem[], digest: string): void {
  guard(() => {
    const approved = plan(workspace, items);
    if (approved.digest !== digest) stale();
    if (approved.unchanged) return;
    const { directory, target, dirId } = approved.current;
    if (!dirId) fs.mkdirSync(directory, { mode: 0o700 });
    const initial = inspect(approved.root);
    if (checkedRoot(workspace).id !== approved.id || !initial.dirId || (dirId && initial.dirId !== dirId) ||
        initial.fileId !== approved.current.fileId || initial.body !== approved.current.body) stale();
    const temp = path.join(directory, ".memory-" + randomUUID() + ".tmp");
    const fd = fs.openSync(temp, "wx", 0o600), created = fs.fstatSync(fd, { bigint: true });
    const ownTemp = () => {
      const file = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
      return file?.isFile() && file.dev === created.dev && file.ino === created.ino &&
        checkedRoot(workspace).id === approved.id && identity(fs.lstatSync(directory, { bigint: true })) === initial.dirId;
    };
    try {
      let written: string;
      try {
        fs.writeFileSync(fd, approved.content);
        fs.fsyncSync(fd);
        written = identity(fs.fstatSync(fd, { bigint: true }));
      }
      finally { fs.closeSync(fd); }
      const latest = plan(workspace, items);
      if (latest.basis !== approved.basis || initial.dirId !== latest.current.dirId || !ownTemp() ||
          written !== identity(fs.lstatSync(temp, { bigint: true }))) stale();
      if (!initial.fileId) fs.linkSync(temp, target); // Exclusive publication if another writer created the target.
      else fs.renameSync(temp, target);
    } finally {
      if (ownTemp()) fs.unlinkSync(temp);
    }
  });
}
