import type { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { operationDigest } from "./operation-admission.js";
import { baseline, lookupStage } from "./check-ledger.js";
import { compareChecks, type CheckStage } from "./check-comparison.js";
import { screenBytes } from "./scenario-files.js";

type Scope = {taskId:string; workspace:string; attemptId:string; checkIds:string[]};
const imageKey = (stage: CheckStage, attemptId: string, id: string, sha256: string) =>
  operationDigest(["scenario-image/1",stage.taskId,stage.checkId,stage.stage,attemptId,stage.id,id,sha256]);

function stageView(value: CheckStage | null, current: string) {
  if (!value) return null;
  // Never return a path to the command, its output directory or the PNG.
  const {stage,attemptId,checkedAt,status,reason} = value;
  const scenarios = !value.evidenceInvalid && value.screens && ["passed","failed"].includes(status)
    ? value.screens.bundle.scenarios.map(({png,sha256,...meta}) =>
        ({...meta,imageId:imageKey(value,current,meta.id,sha256)})) : [];
  const observations = !value.evidenceInvalid && value.observations
    ? value.observations.bundle.observations
      .filter(item => status === "passed" || status === "failed" || (status === "checker_error" && item.kind === "capture"))
      .map(item => ({...item,observationId:operationDigest(
        ["observation/1",value.taskId,value.checkId,value.stage,current,value.id,item])})) : [];
  return {stage,attemptId,checkedAt,status,reason,scenarios,observations};
}

function pair(db: DatabaseSync, scope: Scope, checkId: string) {
  const {taskId,workspace,attemptId} = scope;
  const before = baseline(db,"gateway",taskId,checkId,workspace);
  const after = lookupStage(db,"gateway",{taskId,attemptId,checkId,stage:"after"});
  if (after?.fingerprint && after.fingerprint.root !== workspace)
    throw Error("Scenario check does not belong to this workspace.");
  return {before,after};
}

export function scenarioIndex(db: DatabaseSync, scope: Scope) {
  const checks = scope.checkIds.flatMap(checkId => {
    const {before,after} = pair(db,scope,checkId);
    if (![before,after].some(s => s?.screens || s?.observations || s?.screenIssue)) return [];
    const {comparable,reason} = compareChecks(before,after);
    return [{checkId,before:stageView(before,scope.attemptId),after:stageView(after,scope.attemptId),comparable,reason}];
  });
  return checks.length ? {taskId:scope.taskId,attemptId:scope.attemptId,checks} : null;
}

// Resolve through the active check, not a path or stage supplied by a browser.
// An image belongs to the attempt and to the stage where it was collected.
export function scenarioImage(db: DatabaseSync, scope: Scope, imageId: string) {
  if (!/^[0-9a-f]{64}$/.test(imageId)) return;
  for (const checkId of scope.checkIds) {
    const {before,after} = pair(db,scope,checkId);
    for (const stage of [before,after]) {
      if (!stage?.screens || stage.evidenceInvalid || !["passed","failed"].includes(stage.status)) continue;
      const {record,bundle} = stage.screens;
      const item = bundle.scenarios.find(v => imageKey(stage,scope.attemptId,v.id,v.sha256) === imageId);
      if (item) return screenBytes(record,bundle,item.id);
    }
  }
}

// Keep references to the exact evidence used in the independent review. The
// ordinary hash check still covers the command, inputs and supervisor output.
export function scenarioHashes(db: DatabaseSync, taskId: string, attemptId: string, checkId: string, workspace: string) {
  const {before,after} = pair(db,{taskId,attemptId,workspace,checkIds:[checkId]},checkId);
  const values: Record<string,string> = {};
  for (const stage of [before,after]) {
    if (!stage || (!stage.screens && !stage.observations)) continue;
    const timedOut = stage === before && stage.status === "checker_error" &&
      stage.observations?.bundle.observations.some(item => item.kind === "capture");
    if (stage.evidenceInvalid || !stage.fingerprint || (!timedOut && !["passed","failed"].includes(stage.status)))
      throw Error("The scenario evidence is stale.");
    if (stage.observations) {
      const {record,bundle} = stage.observations;
      values[path.join(record + ".scenarios","observations.json")] = bundle.sha256;
    }
    if (!stage.screens) continue;
    const {record,bundle} = stage.screens;
    const root = record + ".scenarios";
    values[path.join(root,"scenarios.json")] = bundle.sha256;
    for (const item of bundle.scenarios) values[path.join(root,item.png)] = item.sha256;
  }
  if (Object.keys(values).length)
    values.$scenarios = operationDigest([taskId,attemptId,checkId,before?.id,after?.id,values]);
  return values;
}

export function scenariosCurrent(db: DatabaseSync, taskId: string, attemptId: string, workspace: string,
    checks: Array<{checkId:string; kind:string; fileHashes:Record<string,string>}>) {
  try {
    return checks.every(check => check.kind !== "command" || !check.fileHashes.$scenarios ||
      scenarioHashes(db,taskId,attemptId,check.checkId,workspace).$scenarios === check.fileHashes.$scenarios);
  } catch { return false; }
}
