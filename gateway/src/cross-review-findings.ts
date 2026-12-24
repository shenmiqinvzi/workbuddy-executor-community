import { z } from "zod";
import { AdmissionError } from "./collaboration.js";
import { scrubText } from "./delivery-export.js";
import { safeMemoryRelative } from "./memory-export.js";
import { operationDigest } from "./operation-admission.js";

const maxRequest = 64 * 1024, maxSegments = 128, maxText = 2 * 1024 * 1024;
function invalid(): never {
  throw new AdmissionError("CROSS_REVIEW_DECISION_INVALID", "请核对裁决内容、报告的完整分段及需求和目标文件的实际行号，移除敏感信息。");
}

function plain(value: string) {
  if (!value.trim() || value !== value.trim() || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u.test(value)) return false;
  const scan = value.normalize("NFKC");
  return !scrubText(scan).redacted &&
    !/(?:口令|密[码碼钥鑰匙]|私[钥鑰]|令牌|凭[据证]|憑[據證]|授[权權][码碼])/u.test(scan) &&
    !/(?:secret|token|passwd|password|credentials?|cookie|authorization|(?:api|access|private|session)[ _-]?key(?:[ _-]?id)?)["'\x60]?\s*[:=]/i.test(scan) &&
    !/\b[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:[^/\s@]+@/i.test(scan);
}

function relative(name: string) {
  // safeMemoryRelative is the lexical check used when the review input is
  // created. Do not resolve a reference against any live working directory.
  return name !== "." && plain(name) && safeMemoryRelative(name) === name &&
    safeMemoryRelative(name.normalize("NFKC")) === name.normalize("NFKC") &&
    !name.split("/").some(part => /^(?:\.(?:azure|kube|docker|pypirc|m2)|node_modules|conin\$|conout\$|(?:com|lpt)[0-9])(?:[.\-_]|$)|~\d+(?:\.|$)/i
      .test(part.normalize("NFKC")));
}

const text = z.string().min(1).max(2000).refine(plain);
const line = z.number().int().min(1).max(maxText);
const bounds = { first: line, last: line };
type Span = { first: number; last: number };
const ordered = (span: Span) => span.first <= span.last;
const file = z.string().min(1).max(506).refine(value =>
  value === "patch.diff" || (value.startsWith("files/") && relative(value.slice(6))));
const segment = z.discriminatedUnion("kind", [
  z.strictObject({ ...bounds, kind: z.literal("context"), reason: text }),
  z.strictObject({
    ...bounds, kind: z.literal("finding"), decision: z.enum(["confirmed", "dismissed", "unresolved"]),
    severity: z.enum(["blocking", "general"]), reason: text, steps: text, expected: text, actual: text, impact: text,
    requirement: z.strictObject(bounds).refine(ordered),
    target: z.strictObject({ file, ...bounds }).refine(ordered),
  }),
]);
const schema = z.strictObject({
  coverage: z.enum(["reviewed_findings", "no_findings"]), limits: text,
  segments: z.array(segment).min(1).max(maxSegments),
}).refine(value => {
  let next = 1, hasFindings = false;
  for (const part of value.segments) {
    if (!ordered(part) || part.first !== next) return false;
    next = part.last + 1;
    if (part.kind === "finding") hasFindings = true;
  }
  return hasFindings === (value.coverage === "reviewed_findings");
});

// Bound work before schema traversal. Reject accessors, hidden fields and
// sparse arrays instead of letting a JSON round trip alter a user's decision.
function requireJson(input: unknown) {
  let remaining = maxRequest;
  function visit(value: unknown, depth: number) {
    if (depth > 4 || remaining < 0) invalid();
    if (typeof value === "string" || typeof value === "number") {
      if (typeof value === "string" && value.length > 2000) invalid();
      remaining -= Buffer.byteLength(JSON.stringify(value));
      return;
    }
    if (!value || typeof value !== "object") invalid();
    const proto = Object.getPrototypeOf(value), array = Array.isArray(value);
    if (array ? proto !== Array.prototype || value.length > maxSegments : proto !== null && proto !== Object.prototype) invalid();
    const keys = Reflect.ownKeys(value);
    if (array && (keys.pop() !== "length" || keys.length !== value.length)) invalid();
    if (keys.length > (array ? maxSegments : 12)) invalid();
    remaining -= 2 + Math.max(0, keys.length - 1);
    keys.forEach((key, index) => {
      if (typeof key !== "string" || key.length > 32 || (array && key !== String(index))) invalid();
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry?.enumerable || !("value" in entry)) invalid();
      if (!array) remaining -= Buffer.byteLength(JSON.stringify(key)) + 1;
      visit(entry.value, depth + 1);
    });
  }
  visit(input, 0);
  if (remaining < 0) invalid();
}

export function parseFindings(input: unknown) {
  try {
    requireJson(input);
    return schema.parse(input);
  } catch { return invalid(); }
}
export type Findings = ReturnType<typeof parseFindings>;

type Source = { report: string; requirementsPath: string; files: ReadonlyMap<string, string> };

// Keep exact line terminators in the digest. A final terminator belongs to
// the last line, and two consecutive terminators represent a blank line.
function lines(raw: string, maxBytes: number) {
  if (typeof raw !== "string" || raw.length > maxBytes || Buffer.byteLength(raw) > maxBytes ||
      !raw.trim() || /\r(?!\n)|[\0\p{Cs}]/u.test(raw)) invalid();
  const starts = [0];
  for (let pos = raw.indexOf("\n"); pos >= 0 && pos + 1 < raw.length; pos = raw.indexOf("\n", pos + 1))
    starts.push(pos + 1);
  return {
    count: starts.length,
    digest({ first, last }: Span, blankAllowed = false) {
      if (last > starts.length) invalid();
      const excerpt = raw.slice(starts[first - 1]!, starts[last] ?? raw.length);
      if (!blankAllowed && !/[^\s\p{Cf}]/u.test(excerpt)) invalid();
      return operationDigest(excerpt);
    },
  };
}

export function bindFindings(input: unknown, source: Source) {
  try {
    const { coverage, limits, segments } = parseFindings(input);
    if (!relative(source.requirementsPath)) invalid();
    const report = lines(source.report, maxText);
    if (segments.at(-1)!.last !== report.count) invalid();
    const material = new Map<string, ReturnType<typeof lines>>();
    let remaining = maxText;
    function read(name: string) {
      const known = material.get(name);
      if (known) return known;
      const raw = source.files.get(name);
      if (typeof raw !== "string") return invalid();
      const value = lines(raw, name === "patch.diff" ? 256 * 1024 : remaining);
      if (name !== "patch.diff") remaining -= Buffer.byteLength(raw);
      material.set(name, value);
      return value;
    }
    const path = "files/" + source.requirementsPath;
    const requirements = read(path), whole = operationDigest(source.report);
    const bound = segments.map(part => {
      const reportDigest = report.digest(part, part.kind === "context");
      if (part.kind === "context") return { ...part, reportDigest };
      const requirementDigest = requirements.digest(part.requirement);
      const targetDigest = read(part.target.file).digest(part.target);
      const findingId = operationDigest(["cross-review-finding/1", whole, part.first, part.last, reportDigest,
        path, part.requirement, requirementDigest, part.target, targetDigest]);
      return { ...part, reportDigest, findingId, requirementDigest, targetDigest };
    });
    return { coverage, limits, segments: bound };
  } catch { return invalid(); }
}
