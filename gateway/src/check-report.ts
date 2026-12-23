/** A deliberately small, bounded subset of Node TAP and JUnit. Any uncertainty
 * invalidates the whole report. Partial results must never look like repairs. */
export type ParsedCheckReport = {
  format: "tap" | "junit" | "exit";
  cases: Array<{ id: string; name: string; status: "passed" | "failed" | "skipped" }>;
  issue: string | null;
};
type Status = ParsedCheckReport["cases"][number]["status"];
type Add = (path: string[], classname: string, name: string, status: Status) => void;
const maxBytes = 2 * 1024 * 1024;
const maxCases = 5000, maxDepth = 32, maxTokens = 100000;

class InvalidReport extends Error {}
function reject(issue = "report_invalid"): never { throw new InvalidReport(issue); }

export function parseCheckReport(text: string, expected?: "tap" | "junit" | null): ParsedCheckReport {
  const head = text.slice(0, maxBytes);
  const tap = /^(?:TAP version\b|# Subtest: |(?:not )?ok [0-9]+ - |1\.\.[0-9]+\s*$|Bail out!)/m.test(head);
  const junit = /<(?:testsuite[s]?|testcase)(?:[ \t\r\n/>]|$)/.test(head) || /^\s*<!(?:DOCTYPE|ENTITY)\b/i.test(head);
  const format = tap && /^\s*TAP version\b/.test(head) ? "tap" : junit ? "junit" : tap ? "tap" : expected ?? "exit";
  try {
    if (text.length > maxBytes || Buffer.byteLength(text) > maxBytes) reject("report_limit");
    if (format === "exit") return { format, cases: [], issue: null };
    if (!text.trim() || (!tap && !junit)) reject("report_missing");
    if (expected && format !== expected) reject("report_format");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd\ufffe\uffff\ud800-\udfff]/u.test(text)) reject("report_unsafe");
    const cases: ParsedCheckReport["cases"] = [], seen = new Set<string>();
    let budget = maxBytes;
    const add: Add = (path, classname, name, status) => {
      if (!name.trim()) reject();
      // JSON tuple encoding avoids separator collisions. Temporary directories,
      // line numbers, timings and result positions are never part of the key.
      const id = JSON.stringify([path, classname, name]);
      if (id.length > 2048 || cases.length === maxCases || (budget -= id.length) < 0) reject("report_limit");
      if (seen.has(id)) reject("report_duplicate");
      seen.add(id);
      cases.push({ id, name, status });
    };
    const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (format === "tap") parseTap(source, add);
    else parseJUnit(source, add);
    if (!cases.length) reject("report_empty");
    return { format, cases, issue: null };
  } catch (error) {
    return { format, cases: [], issue: error instanceof InvalidReport ? error.message : "report_invalid" };
  }
}

function parseTap(source: string, add: Add) {
  const lines = source.split("\n");
  if (lines.length > maxTokens) reject("report_limit");
  let i = 0;
  if (/^TAP version (?:13|14)$/.test(lines[0]!)) i++;
  const totals: Record<Status, number> = { passed: 0, failed: 0, skipped: 0 };
  const counters = new Map<string, number>();
  const unescape = (s: string) => s.replace(/\\([#\\])/g, "$1");
  function group(path: string[]): boolean {
    if (path.length > maxDepth) reject("report_limit");
    const indent = "    ".repeat(path.length);
    let plan: number | undefined, count = 0, ended = false, failed = false;
    let subtest: string | undefined, childrenFailed: boolean | undefined;
    while (i < lines.length) {
      const raw = lines[i]!;
      if (!raw.trim()) { i++; continue; }
      if (!raw.startsWith(indent)) break;
      const line = raw.slice(indent.length);
      if (line.startsWith("    ")) {
        if (!subtest || childrenFailed !== undefined) reject();
        childrenFailed = group([...path, unescape(subtest)]);
        continue;
      }
      i++;
      if (line.startsWith("# Subtest: ")) {
        if (ended || subtest !== undefined) reject();
        subtest = line.slice(11);
        if (!subtest.trim()) reject();
        continue;
      }
      if (line.startsWith("#")) {
        const footer = /^# (tests|pass|fail|cancelled|skipped|todo) ([0-9]+)$/.exec(line);
        if (!path.length && footer) {
          if (counters.has(footer[1]!)) reject("report_count");
          counters.set(footer[1]!, Number(footer[2]));
        }
        continue;
      }
      const range = /^1\.\.([0-9]+)(?: # SKIP(?: .*)?)?$/.exec(line);
      if (range) {
        if (plan !== undefined || subtest !== undefined) reject("report_count");
        plan = Number(range[1]);
        if (plan > maxCases * 2) reject("report_limit");
        if (line.includes(" #") && plan !== 0) reject();
        ended = count !== 0;
        continue;
      }
      const point = /^(not ok|ok) ([1-9][0-9]*) - (.*)$/.exec(line);
      if (!point || ended || Number(point[2]) !== ++count) reject();
      const label = point[3]!;
      const mark = label.indexOf(" #");
      const name = mark < 0 ? label : label.slice(0, mark);
      if (!name.trim() || (subtest !== undefined && subtest !== name)) reject();
      const directive = mark < 0 ? "" : /^ #\s*(SKIP|TODO)(?:\s.*)?$/i.exec(label.slice(mark))?.[1]?.toUpperCase();
      if (directive === undefined || (point[1] === "not ok" && directive === "SKIP")) reject();
      const status: Status = directive ? "skipped" : point[1] === "not ok" ? "failed" : "passed";

      // Consume the diagnostic block at this indentation only. Never parse its
      // stack trace, arbitrary YAML, or nested TAP-looking text as test points.
      const diagnostic = indent + "  ";
      let kind: string | undefined;
      if (lines[i] === diagnostic + "---") {
        i++;
        while (i < lines.length && lines[i] !== diagnostic + "...") {
          const body = lines[i++]!;
          if (!body.trim()) continue;
          if (!body.startsWith(diagnostic)) reject();
          const field = body.slice(diagnostic.length);
          if (/^(?:(?:not )?ok\b|TAP version\b|1\.\.|---|Bail out!)/.test(field)) reject();
          if (status === "passed" && /^(?:failureType|error):/.test(field)) reject();
          if (field.startsWith("type: ")) {
            if (kind) reject();
            kind = field.slice(6).replace(/^['"]|['"]$/g, "");
          }
        }
        if (i >= lines.length) reject();
        i++;
      }
      if (childrenFailed !== undefined && childrenFailed !== (status === "failed")) reject();
      if (childrenFailed === undefined && kind === "suite" && status === "failed") reject();
      if (kind !== "suite" && (childrenFailed === undefined || kind === "test")) {
        add(path, "", unescape(name), status);
        totals[status]++;
      }
      failed ||= status === "failed";
      subtest = undefined;
      childrenFailed = undefined;
    }
    if (subtest !== undefined || plan !== count) reject("report_count");
    return failed;
  }
  group([]);
  if (i !== lines.length) reject();
  const sum = totals.passed + totals.failed + totals.skipped;
  if ((counters.has("tests") && counters.get("tests") !== sum) ||
      (counters.has("pass") && counters.get("pass") !== totals.passed) ||
      (counters.has("fail") && (counters.get("fail")! + (counters.get("cancelled") ?? 0)) !== totals.failed) ||
      (counters.has("skipped") && (counters.get("skipped")! + (counters.get("todo") ?? 0)) !== totals.skipped)) reject("report_count");
}

const predefined = new Map([["amp", "&"], ["apos", "'"], ["quot", '"'], ["lt", "<"], ["gt", ">"]]);
function decode(value: string): string {
  // One pass through predefined entities and XML 1.0 character references.
  // No DTD, custom entities, subsequent expansion, network or file access.
  return value.replace(/&(?:(amp|apos|quot|lt|gt|#[0-9]{1,7}|#x[0-9a-fA-F]{1,6});)?/g, (_, key?: string) => {
    if (!key) reject("report_unsafe");
    if (predefined.has(key)) return predefined.get(key)!;
    const n = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    if (!(n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0xd7ff) ||
      (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff))) reject("report_unsafe");
    return String.fromCodePoint(n);
  });
}

const counts = () => ({ tests: 0, failures: 0, errors: 0, skipped: 0 });
type Counts = ReturnType<typeof counts>;
const fields = Object.keys(counts()) as Array<keyof Counts>;
type Attributes = Record<string, string>;
type Frame = {
  tag: string; attrs: Attributes; path: string[]; total: Counts; direct: Counts;
  outcome?: "failure" | "error" | "skipped";
};
const children: Record<string, string[]> = {
  testsuites: ["testsuite", "testcase", "properties", "system-out", "system-err"],
  testsuite: ["testsuite", "testcase", "properties", "system-out", "system-err"],
  testcase: ["failure", "error", "skipped", "properties", "system-out", "system-err"],
  properties: ["property"],
};
const content = new Set(["failure", "error", "skipped", "system-out", "system-err", "property"]);

function caseResult(frame: Frame): Status {
  const { attrs, outcome } = frame;
  if (["failures", "errors", "passed", "failed"].some(k => k in attrs)) reject();
  let state: Status | undefined;
  function set(value: Status) {
    if (state && state !== value) reject();
    state = value;
  }
  for (const flag of [attrs.status, attrs.result]) {
    if (flag === undefined) continue;
    switch (flag.toLowerCase()) {
      case "run": case "completed": break;
      case "pass": case "passed": case "success": set("passed"); break;
      case "failed": case "failure": case "error": set("failed"); break;
      case "skipped": case "disabled": case "notrun": case "suppressed": set("skipped"); break;
      default: reject();
    }
  }
  if (attrs.failure !== undefined || attrs.error !== undefined) set("failed");
  if (attrs.skipped !== undefined || attrs.disabled !== undefined) {
    for (const flag of [attrs.skipped, attrs.disabled]) {
      if (flag === "true" || flag === "1") set("skipped");
      else if (flag !== undefined && flag !== "false" && flag !== "0") reject();
    }
  }
  if (outcome) set(outcome === "skipped" ? "skipped" : "failed");
  return state ?? "passed";
}

function parseJUnit(source: string, add: Add) {
  // Accept only the XML vocabulary used by the reporters. Scan once with a
  // bounded stack rather than matching entire elements with a greedy regexp.
  const stack: Frame[] = [];
  let pos = 0, tokens = 0, root = false;
  let suiteCount = 0;
  const summary = new Map<string, number>();
  const identifier = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
  function readName(): string {
    identifier.lastIndex = pos;
    const name = identifier.exec(source)?.[0];
    if (!name) reject();
    pos += name.length;
    return name;
  }
  function space() {
    const start = pos;
    while (pos < source.length && /[ \n\t]/.test(source[pos]!)) pos++;
    return pos !== start;
  }
  function attributes(): Attributes {
    const attrs: Attributes = Object.create(null);
    for (let n = 0; ; n++) {
      const separated = space();
      if (source[pos] === "/" || source[pos] === ">") return attrs;
      if (!separated) reject();
      if (n >= 64) reject("report_limit");
      const key = readName();
      if (key in attrs) reject();
      space();
      if (source[pos++] !== "=") reject();
      space();
      const quote = source[pos++];
      if (quote !== "'" && quote !== '"') reject();
      const end = source.indexOf(quote, pos);
      if (end < 0) reject();
      const value = source.slice(pos, end);
      if (value.includes("<")) reject();
      attrs[key] = decode(value.replace(/[\t\n]/g, " "));
      pos = end + 1;
    }
  }
  function close(tag: string) {
    const frame = stack.pop();
    if (!frame || frame.tag !== tag) reject();
    const { attrs, direct, total } = frame;
    const parent = stack.at(-1);
    if (tag === "testcase") {
      const status = caseResult(frame);
      add(frame.path, attrs.classname ?? "", attrs.name ?? "", status);
      total.tests = 1;
      if (status === "skipped") total.skipped++;
      else if (status === "failed") {
        if (frame.outcome === "error" || attrs.error !== undefined || attrs.status === "error") total.errors++;
        else total.failures++;
      }
    } else if (tag === "testsuite" || tag === "testsuites") {
      // Hierarchical JUnit reports count all leaves. Node's JUnit reporter
      // instead counts each nested suite as one direct child.
      const matches = (tally: Counts) => fields.every(k =>
        attrs[k] === undefined || (/^[0-9]+$/.test(attrs[k]) && Number(attrs[k]) === tally[k]));
      if (!matches(total) && !matches(direct)) reject("report_count");
      if (attrs.disabled !== undefined && (!/^[0-9]+$/.test(attrs.disabled) || Number(attrs.disabled) > total.skipped))
        reject("report_count");
      if (!parent) {
        // Node emits t.test parents as suites and empty suites as testcases.
        // Count both kinds together, and never let a failure go unrepresented.
        const tests = summary.get("tests");
        if (tests !== undefined && tests + (summary.get("suites") ?? 0) !== total.tests + suiteCount) reject("report_count");
        if (summary.has("fail")) {
          const failed = summary.get("fail")! + (summary.get("cancelled") ?? 0);
          if (Boolean(failed) !== Boolean(total.failures + total.errors)) reject("report_count");
        }
      }
    } else return;
    if (parent) {
      for (const k of fields) parent.total[k] += total[k];
      parent.direct.tests++;
      // A single nested suite can contribute to both failures and skips.
      if (total.errors) parent.direct.errors++;
      if (total.failures) parent.direct.failures++;
      if (total.skipped) parent.direct.skipped++;
    }
  }

  if (source.startsWith("<?xml")) {
    const declaration = /^<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])(?:[uU][tT][fF]-8|[uU][tT][fF]8)\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>/.exec(source);
    if (!declaration) reject();
    pos = declaration[0].length;
  }
  while (pos < source.length) {
    if (++tokens > maxTokens) reject("report_limit");
    const parent = stack.at(-1);
    if (source[pos] !== "<") {
      const end = source.indexOf("<", pos);
      const text = source.slice(pos, end < 0 ? source.length : end);
      if (text.includes("]]>") || (text.trim() && (!parent || !content.has(parent.tag)))) reject();
      decode(text);
      pos += text.length;
      continue;
    }
    if (source.startsWith("<!--", pos)) {
      const end = source.indexOf("--", pos + 4);
      if (end < 0 || source[end + 2] !== ">") reject();
      if (parent?.tag === "testsuites" && stack.length === 1) {
        const row = /^ (tests|suites|fail|cancelled) ([0-9]+) $/.exec(source.slice(pos + 4, end));
        if (row) {
          if (summary.has(row[1]!)) reject("report_count");
          summary.set(row[1]!, Number(row[2]));
        }
      }
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", pos)) {
      if (!parent || !content.has(parent.tag)) reject();
      const end = source.indexOf("]]>", pos + 9);
      if (end < 0) reject();
      pos = end + 3;
      continue;
    }
    pos++;
    if (source[pos] === "!" || source[pos] === "?") reject("report_unsafe");
    if (source[pos] === "/") {
      pos++;
      const tag = readName();
      space();
      if (source[pos++] !== ">") reject();
      close(tag);
      continue;
    }
    const tag = readName();
    if (!parent) {
      if (root || (tag !== "testsuites" && tag !== "testsuite")) reject();
      root = true;
    } else if (!children[parent.tag]?.includes(tag)) reject();
    const attrs = attributes();
    if (tag === "testsuite") suiteCount++;
    if (stack.length >= maxDepth || (attrs.name?.length ?? 0) > 1024) reject("report_limit");
    if (tag === "failure" || tag === "error" || tag === "skipped") {
      if (!parent || parent.outcome) reject();
      parent.outcome = tag;
    }
    const path = parent?.path ?? [];
    stack.push({ tag, attrs, path: tag === "testsuite" && attrs.name ? [...path, attrs.name] : path,
      total: counts(), direct: counts() });
    const empty = source[pos] === "/";
    if (empty) pos++;
    if (source[pos++] !== ">") reject();
    if (empty) close(tag);
  }
  if (stack.length || !root) reject();
}
