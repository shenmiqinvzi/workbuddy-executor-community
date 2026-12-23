/** Observations only. No part of a report grants permission to dispatch. */
export interface PreflightCheck {
  code: string;
  status: "ready" | "blocked" | "unknown" | "warning";
  required: boolean;
  source: string;
  message: string;
  next: string;
}

export function blocksDispatch(item: PreflightCheck): boolean {
  return item.status === "blocked" || (item.required && item.status !== "ready");
}

export interface DispatchPreflight {
  readOnly: true;
  ready: boolean;
  phase: "prediction" | "actual";
  observedAt: string;
  checks: PreflightCheck[];
  binding: {
    revision: number | null;
    projectId: string | null;
    directoryFingerprint: string | null;
    capabilityId: string | null;
    termsDigest: string;
  };
}
