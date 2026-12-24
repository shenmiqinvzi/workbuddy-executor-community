import { createHash } from "node:crypto";
import { z } from "zod";
import type { ParsedCheckReport } from "./check-report.js";
import { observationBytes, parseScenarioJson, scenarioLabel } from "./scenario-files.js";

// Limit public labels too. Discarding a response alone cannot protect a
// credential pasted into a column name, test name or description.
const privateValue = /(?:\b(?:sk|ghp|github_pat|xoxb)[_-][\w-]{4,}|(?:token|secret|password|api[-_ ]?key|令牌|密钥|密码|口令)\s*["']?\s*[:=_-]\s*\S|(?:mock|fake|demo)[-_](?:key|secret|token)[-_])/iu;
const label = (max: number) => scenarioLabel(max).refine(s => !privateValue.test(s.normalize("NFKC")));
const name = label(63).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
  .refine(s => !["__proto__", "constructor", "prototype"].includes(s.toLowerCase()));
const column = z.object({
  name, nullable: z.boolean(),
  type: z.enum(["text", "char", "varchar", "int", "integer", "smallint", "bigint", "number", "decimal",
    "numeric", "float", "double", "real", "bool", "boolean", "date", "time", "datetime", "timestamp",
    "uuid", "json", "jsonb", "blob", "binary"]),
}).strict();
const distinct = (rows: {name: string}[]) => new Set(rows.map(r => r.name.toLowerCase())).size === rows.length;
const table = z.object({ name, columns: z.array(column).min(1).max(64).refine(distinct) }).strict();
const common = {
  id: label(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/), title: label(120), assertion: label(256),
  step: z.number().int().min(1).max(9999),
};
const http = z.number().int().min(100).max(599);
const observation = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("api"), method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
    expected: http, actual: http, response: z.unknown().optional() }).strict(),
  z.object({ ...common, kind: z.literal("capture"), reason: z.literal("timeout") }).strict(),
  z.object({ ...common, kind: z.literal("schema"), tables: z.array(table).min(1).max(16).refine(distinct)
    .refine(tables => tables.reduce((sum, t) => sum + t.columns.length, 0) <= 256) }).strict(),
]).transform(row => {
  if (row.kind !== "api") return row;
  const { response: _discarded, ...safe } = row;
  return safe;
});
const schema = z.object({ version: z.literal(1), observations: z.array(observation).min(1).max(64) }).strict();
export type Observation = z.infer<typeof observation> & { caseId: string; status: "passed" | "failed" };
export type ObservationBundle = { version: 1; sha256: string; bytes: number; observations: Observation[] };

function invalid(): never { throw Error("观察清单、文件或断言无法核实。"); }

export function collectObservations(record: string, report: ParsedCheckReport): ObservationBundle | undefined {
  try {
    const raw = observationBytes(record);
    if (!raw) return;
    if (report.issue || !["tap", "junit"].includes(report.format)) invalid();
    const parsed = schema.parse(parseScenarioJson(raw));
    const ids = new Set<string>(), steps = new Set<number>();
    const observations = parsed.observations.map((row): Observation => {
      const id = row.id.toLowerCase();
      if (ids.has(id) || steps.has(row.step)) invalid();
      ids.add(id);
      steps.add(row.step);
      const matches = report.cases.filter(c => c.name === row.assertion);
      if (matches.length !== 1) invalid();
      const { id: caseId, status } = matches[0]!;
      if ((status !== "passed" && status !== "failed") ||
          (row.kind === "api" && row.expected !== row.actual && status === "passed") ||
          (row.kind === "capture" && status !== "failed")) invalid();
      return { ...row, caseId: label(2048).parse(caseId), status };
    });
    observations.sort((a, b) => a.step - b.step);
    return { version: 1, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex"), observations };
  } catch { return invalid(); }
}
