/**
 * Resource-source evidence (C01/C02 wiring).
 *
 * The collectors observe the three fixed loopback endpoints; this module turns
 * what one poll actually saw into a document a reader can audit: which endpoint,
 * what the capability statement expects from it, whether the payload conformed,
 * how old the reading is, and what nobody publishes at all.
 *
 * Two rules the document keeps:
 *   - A read never collects. The evidence is the memory of the last poll; a
 *     reader that finds nothing sees `unknown` and is told why.
 *   - An unknown value stays unknown. `freshness` and `conformance` may say
 *     `stale` or `invalid`; neither is ever smoothed into `fresh`/`complete`.
 */

import {
  type PayloadConformance,
  type ResourceSourceEndpoint,
  type SourceConfigurationCheck,
  type SourceFreshness,
  unprovidedFacts,
} from "./resource-source-capability.js";

/** Binding note: bump when the evidence shape changes. */
export const SOURCE_EVIDENCE_SCHEMA = "workbuddy-executor/source-evidence-1";

/** One endpoint as the last poll left it. */
export interface SourceEvidenceEntry {
  readonly endpoint: ResourceSourceEndpoint;
  readonly collection: "collected" | "failed";
  /** Why the last poll failed; null after a good poll. */
  readonly code: string | null;
  readonly configuration: SourceConfigurationCheck;
  readonly conformance: PayloadConformance | null;
  readonly freshness: SourceFreshness;
  readonly collectedAt: string | null;
  readonly sourceObservedAt: string | null;
  readonly expiresAt: string | null;
  readonly limitations: readonly string[];
}

/** One collector: its connection, the endpoint it reads and its last evidence. */
export interface SourceEvidenceCollector {
  readonly connectionId: string;
  readonly endpoint: ResourceSourceEndpoint;
  readonly status: "ready" | "blocked" | "unknown";
  readonly evidence: SourceEvidenceEntry | null;
  readonly reason: string | null;
}

export interface SourceEvidenceDocument {
  readonly schemaVersion: typeof SOURCE_EVIDENCE_SCHEMA;
  readonly readOnly: true;
  readonly observedAt: string;
  readonly unprovidedFacts: readonly string[];
  readonly collectors: readonly SourceEvidenceCollector[];
  readonly note: string;
}

const NOTE =
  "这个文档只报告采集器上一次轮询看到的东西：GET 不会触发采集，未知就是没有证据。" +
  "三个端点能说什么由能力表固定；缺失字段不会当成零或空值。";

/**
 * Assemblies the document from whatever the collectors already hold. A collector
 * with no evidence is reported as `unknown` with the reason it gave, never as
 * ready.
 */
export function buildSourceEvidenceDocument(input: {
  readonly now: Date;
  readonly collectors: readonly SourceEvidenceCollector[];
}): SourceEvidenceDocument {
  return {
    schemaVersion: SOURCE_EVIDENCE_SCHEMA,
    readOnly: true,
    observedAt: input.now.toISOString(),
    unprovidedFacts: unprovidedFacts(),
    collectors: input.collectors.map(collector => ({
      connectionId: collector.connectionId,
      endpoint: collector.endpoint,
      status: collector.status,
      evidence: collector.evidence,
      reason: collector.reason,
    })),
    note: NOTE,
  };
}
