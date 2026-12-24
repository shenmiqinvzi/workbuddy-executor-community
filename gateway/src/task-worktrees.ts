import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { reviewReadiness } from "./cross-review-readiness.js";
import type { TaskStore, StoredTask } from "./task-store.js";
import { comparisonMember, findComparison, saveComparison, type ComparisonMember, type ComparisonSpec } from "./comparison-groups.js";
import { comparisonDraft, validateComparisonTerms, assertCommittedInputs } from "./comparison-terms.js";
import { assertCleanCandidate } from "./worktree-git.js";
import { operationDigest } from "./operation-admission.js";
import { comparisonEvidence } from "./comparison-evidence.js";
import { scenariosCurrent } from "./scenario-evidence.js";
import { compareCandidateChecks } from "./comparison-checks.js";
import { readChoice, reserveChoice, completeChoice, type ChoiceRecord, type ChoiceRequest } from "./comparison-decisions.js";
import { assertCandidateSequence, assertCandidateStopped, assertGroupIdle, assertCandidateCreation } from "./comparison-sequence.js";
import { applyTree, createTree, digest, inspectTree, refuse, removeTree, repository, verifyTree, type TreeBinding } from "./worktree-git.js";

type Decision = "adopt" | "discard";
type Candidate = { groupId: string; groupDigest: string; slot: "A" | "B" };
type QualityMode = { crossReview?: true; comparison?: Candidate };
const memberTag = ({group, slot}: ComparisonMember): Candidate =>
  ({ groupId: group.spec.groupId, groupDigest: group.digest, slot });
const sameCandidate = (a?: Candidate, b?: Candidate) =>
  (!a && !b) || (!!a && !!b && a.groupId === b.groupId && a.groupDigest === b.groupDigest && a.slot === b.slot);
type Receipt = QualityMode & { taskId: string; decision: Decision; previewId: string; files: string[]; filesDigest: string; indexDigest?: string; sourceDigest?: string; projectDigest?: string; reviewProofDigest?: string; resolvedAt: string; cleanupPending: boolean; cleanupCode?: string };
type Row = { task_id: string; source: string; workspace: string; stage: string; binding: string | null; checksum: string | null; receipt: string | null };
type Binding = TreeBinding & QualityMode & { draftIssue?: "WORKTREE_STALE" | "COMPARISON_TERMS"; retainedBy?: string };
const quality = { crossReview: true } as const;
const qualityDomain = "cross-review/1";
// A gateway unaware of quality mode must reject this binding. Preserve the
// original checksum and public shape exactly for ordinary worktrees.
const checksum = (taskId: string, body: string, crossReview = false, comparison?: Candidate, retainedBy?: string) =>
  digest(retainedBy ? ["comparison-retained/1", taskId, body] :
    comparison ? ["comparison/1", taskId, body] : crossReview ? [qualityDomain, taskId, body] : [taskId, body]);
export function loadTreeBinding(row: Row): Binding {
  if (!row.binding) refuse("WORKTREE_IDENTITY", "Missing isolated workspace binding.");
  let binding: Binding;
  try { binding = JSON.parse(row.binding); }
  catch { return refuse("WORKTREE_IDENTITY", "Invalid isolated workspace binding."); }
  if (binding?.repo?.root !== row.source || binding.workspace !== row.workspace ||
      (binding.draftIssue !== undefined && (!binding.comparison || !["WORKTREE_STALE", "COMPARISON_TERMS"].includes(binding.draftIssue))) ||
      (binding.crossReview !== undefined && binding.crossReview !== true) ||
      (binding.comparison !== undefined && (!binding.comparison || binding.crossReview ||
        !["A", "B"].includes(binding.comparison.slot) || !binding.comparison.groupId ||
        !/^[a-f0-9]{64}$/.test(binding.comparison.groupDigest))) ||
      (binding.retainedBy !== undefined && (!binding.comparison || !/^[a-f0-9]{64}$/.test(binding.retainedBy))) ||
      row.checksum !== checksum(row.task_id, row.binding, binding.crossReview, binding.comparison, binding.retainedBy))
    refuse("WORKTREE_IDENTITY", "Workspace binding does not match.");
  return binding;
}
const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const within = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};

// A review accepts an execution. Transferring the reviewed delta is a separate,
// explicitly confirmed local action. Never replay a write after a process exit.
export class TaskWorktrees {
  constructor(private readonly store: TaskStore, private readonly reviewRuns?: string) {
    store.database.exec(`CREATE TABLE IF NOT EXISTS task_worktrees (
      task_id TEXT PRIMARY KEY, source TEXT NOT NULL, workspace TEXT NOT NULL UNIQUE,
      stage TEXT NOT NULL, binding TEXT, checksum TEXT, receipt TEXT
    )`);
  }

  private find(id: string) {
    return this.store.database.prepare("SELECT * FROM task_worktrees WHERE task_id=?").get(id) as Row | undefined;
  }
  // The original choice survives cleanup. It also prevents replacing a
  // quality binding with a newly checksummed ordinary binding.
  private mode(row: Row, binding?: Binding): QualityMode {
    const db = this.store.database;
    const member = comparisonMember(this.store, row.task_id);
    const saved = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktree_quality'").get()
      ? db.prepare("SELECT digest FROM task_worktree_quality WHERE task_id=?").get(row.task_id) : undefined;
    if (member) {
      if (saved || member.group.repo.root !== row.source || (binding && operationDigest(member.group.repo) !== operationDigest(binding.repo)))
        refuse("COMPARISON_CORRUPT", "候选组与隔离目录不一致。");
      return { comparison: memberTag(member) };
    }
    if (!saved) return {};
    if (saved.digest !== digest([qualityDomain, row.task_id, row.source, row.workspace]))
      refuse("WORKTREE_IDENTITY", "隔离目录与原交叉审查选择不匹配。");
    return quality;
  }
  private load(row: Row): Binding {
    const binding = loadTreeBinding(row);
    const mode = this.mode(row, binding);
    if (binding.crossReview !== mode.crossReview || !sameCandidate(binding.comparison, mode.comparison))
      refuse("WORKTREE_IDENTITY", "隔离目录的交叉审查选择已改变。");
    if (binding.retainedBy) {
      const saved = this.choiceStatus(binding.comparison!.groupId);
      if (saved?.state !== "decided" || saved.request.choiceId !== binding.retainedBy ||
          saved.request.choice === "discard" || saved.request.choice === binding.comparison!.slot)
        refuse("COMPARISON_CORRUPT", "保留目录与原组决定不符。");
    }
    return binding;
  }
  private describe(row: Row) {
    const binding = row.binding ? this.load(row) : null;
    const mode: QualityMode = binding?.comparison ? { comparison: binding.comparison } :
      binding ? (binding.crossReview ? quality : {}) : this.mode(row);
    const receipt = row.receipt ? JSON.parse(row.receipt) as Receipt : null;
    if ((receipt && (receipt.crossReview !== mode.crossReview || !sameCandidate(receipt.comparison, mode.comparison) ||
          (mode.crossReview && receipt.decision === "adopt"
            ? !/^[0-9a-f]{64}$/.test(receipt.reviewProofDigest ?? "") : receipt.reviewProofDigest !== undefined))) ||
        ((mode.crossReview || mode.comparison) && ((!binding && row.stage !== "creating" && row.stage !== "closed") ||
          Boolean(receipt) !== (row.stage === "cleanup" || row.stage === "closed"))))
      refuse("WORKTREE_IDENTITY", "交叉审查选择与隔离记录不一致。");
    return { taskId: row.task_id, source: row.source, workspace: row.workspace, stage: row.stage,
      base: binding?.repo.base ?? null, receipt, ...mode, ...(binding?.draftIssue ? {draftIssue:binding.draftIssue} : {}) };
  }
  status(taskId: string) {
    const row = this.find(taskId);
    if (!row) refuse("WORKTREE_UNKNOWN", "No isolated worktree for this task.");
    return this.describe(row);
  }
  waitingCrossReview(taskId: string): boolean {
    if (!this.store.database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktrees'").get()) return false;
    const row = this.find(taskId);
    if (!row) return false;
    const status = this.describe(row);
    return status.crossReview === true && status.stage !== "closed" && !status.receipt;
  }
  // Worktrees outlive their tasks, and may not have a task yet. Do not join
  // through the paginated task list or read bindings, file lists or diffs here.
  summaries() {
    const db = this.store.database;
    const hasQuality = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_worktree_quality'").get();
    const rows = db.prepare(`SELECT w.task_id AS taskId, w.source, w.workspace, w.stage,
      ${hasQuality ? "q.digest" : "NULL"} AS qualityId,
      t.state AS taskState, json_extract(w.receipt,'$.decision') AS decision,
      json_extract(w.receipt,'$.cleanupPending') AS pending, json_extract(w.receipt,'$.taskId') AS receiptId
      FROM task_worktrees w LEFT JOIN tasks t ON t.task_id=w.task_id
      ${hasQuality ? "LEFT JOIN task_worktree_quality q ON q.task_id=w.task_id" : ""}
      ORDER BY w.rowid DESC`).all();
    return rows.map(({ taskId, source, workspace, stage, taskState, decision, pending, receiptId, qualityId }) => {
      if (qualityId !== null && qualityId !== digest([qualityDomain, taskId, source, workspace]))
        refuse("WORKTREE_IDENTITY", "隔离目录与原交叉审查选择不匹配。");
      const decided = stage === "cleanup" || stage === "closed";
      if (!["creating", "resolving", "open", "cleanup", "closed"].includes(String(stage)) ||
          (decided ? (receiptId !== taskId || pending !== Number(stage === "cleanup") || (decision !== "adopt" && decision !== "discard"))
                   : decision !== null || pending !== null || receiptId !== null))
        refuse("WORKTREE_IDENTITY", "The saved worktree decision is inconsistent.");
      const member = comparisonMember(this.store, String(taskId));
      return { taskId, source, workspace, stage, taskState, decision, ...(qualityId !== null ? quality : {}),
        ...(member ? {comparison:memberTag(member)} : {}) };
    });
  }

  panel(taskId: string) {
    const snapshot = this.store.database.prepare(`SELECT w.stage, w.checksum, w.receipt, w.source, w.workspace, t.state, t.revision
      FROM task_worktrees w LEFT JOIN tasks t ON t.task_id=w.task_id WHERE w.task_id=?`);
    const before = snapshot.get(taskId);
    if (!before) refuse("WORKTREE_UNKNOWN", "No isolated worktree for this task.");
    const result = before.stage === "open" ? this.preview(taskId, true) : this.status(taskId);
    // A decision need not change the task revision. Do not display a preview
    // alongside a receipt written by another client during Git inspection.
    if (JSON.stringify(before) !== JSON.stringify(snapshot.get(taskId)))
      refuse("READ_CONFLICT", "The task or worktree changed during inspection.");
    const receipt = result.receipt;
    if (result.stage === "cleanup" || result.stage === "closed") {
      if (!receipt || receipt.taskId !== taskId || !["adopt", "discard"].includes(receipt.decision) ||
          receipt.cleanupPending !== (result.stage === "cleanup") || !Array.isArray(receipt.files) ||
          !receipt.files.every(file => typeof file === "string") || !Number.isFinite(Date.parse(receipt.resolvedAt)) ||
          !/^[a-f0-9]{64}$/.test(receipt.previewId)) refuse("WORKTREE_IDENTITY", "The saved receipt is invalid.");
      const { decision, previewId, files, resolvedAt, cleanupPending, cleanupCode } = receipt;
      return { ...result, taskState: before.state, receipt: { taskId, decision, previewId, files, resolvedAt, cleanupPending, cleanupCode,
        ...(receipt.crossReview ? quality : {}), ...(receipt.reviewProofDigest ? {reviewProofDigest:receipt.reviewProofDigest} : {}),
        ...(receipt.comparison ? {comparison:receipt.comparison} : {}) } };
    }
    if (receipt || !["creating", "resolving", "open"].includes(result.stage))
      refuse("WORKTREE_IDENTITY", "The saved worktree stage is invalid.");
    return { ...result, taskState: before.state };
  }
  private open(taskId: string) {
    const row = this.find(taskId);
    if (!row || row.stage !== "open") refuse("WORKTREE_NOT_OPEN", "Inspect the persisted worktree status before continuing.");
    return this.load(row);
  }

  // Enforce the reservation both at baseline capture and at task creation,
  // including non-MCP callers. Never fall back to the user's source tree.
  assertWorkspace(taskId: string, workspace?: string) {
    const member = comparisonMember(this.store, taskId);
    const rows = this.store.database.prepare("SELECT task_id, source, workspace, stage FROM task_worktrees WHERE task_id=? OR stage<>'closed'").all(taskId) as Row[];
    if (member && !rows.some(row => row.task_id === taskId))
      refuse("COMPARISON_RESERVED", "候选编号已预留，请先从比较组建立对应的隔离目录。");
    if (!rows.length) return;
    const root = workspace && fs.existsSync(workspace) ? fs.realpathSync.native(workspace) : undefined;
    for (const row of rows) {
      if (row.task_id === taskId) {
        if (row.stage !== "open" || !root || !same(root, row.workspace))
          refuse("WORKTREE_BINDING", "Use this task's open isolated workspace, never its source.");
        const binding = this.open(taskId);
        if (binding.draftIssue) refuse(binding.draftIssue, "这份候选的初始基线或输入无效，请预览后明确放弃。");
        verifyTree(binding);
        if (member) {
          assertCandidateSequence(this.store, member);
          if (!this.store.get(taskId)) assertCleanCandidate(binding);
        }
      } else if (root && (within(row.workspace, root) || within(root, row.workspace))) {
        refuse("WORKTREE_BINDING", "This isolated workspace belongs to another task.");
      } else if (root && (within(row.source, root) || within(root, row.source)) &&
          comparisonMember(this.store, row.task_id)) {
        refuse("WORKTREE_BUSY", "比较期间不能向原项目或重叠目录派工。");
      }
    }
  }

  assertCreation(taskId: string, workspace?: string, contract?: unknown) {
    this.assertWorkspace(taskId, workspace);
    const member = comparisonMember(this.store, taskId);
    if (member) assertCandidateCreation(this.store, member, workspace!, contract);
  }

  prepare(taskId: string, directory: string, expectedRepoDigest?: string, crossReview = false) {
    return this.checkout(taskId, directory, expectedRepoDigest, crossReview);
  }

  beginComparison(input: ComparisonSpec) {
    const spec = structuredClone(input);
    validateComparisonTerms(spec);
    this.checkout(spec.taskA, spec.source, undefined, false, {spec, slot:"A"});
    return this.comparison(spec.groupId);
  }

  prepareComparisonB(groupId: string, expectedDigest: string) {
    const group = findComparison(this.store, groupId);
    if (!group || group.digest !== expectedDigest) refuse("COMPARISON_CONFLICT", "请重新核对原比较组及摘要。");
    const { spec } = group;
    this.checkout(spec.taskB, spec.source, undefined, false, {spec, slot:"B", expected:expectedDigest});
    return this.comparison(groupId);
  }

  evidence(groupId: string, expectedDigest: string, current?: ReturnType<TaskWorktrees["panel"]>) {
    return comparisonEvidence(this.store, groupId, expectedDigest, current);
  }

  comparison(groupId: string) {
    const group = findComparison(this.store, groupId);
    if (!group) refuse("COMPARISON_UNKNOWN", "未找到该比较组。");
    const candidates = (["A", "B"] as const).map(slot => {
      const taskId = slot === "A" ? group.spec.taskA : group.spec.taskB;
      const row = this.find(taskId), task = this.store.get(taskId);
      const status = row && this.describe(row);
      if ((task && !status) || (status && !sameCandidate(status.comparison, memberTag({group, slot}))))
        refuse("COMPARISON_CORRUPT", "请核对候选编号和隔离目录。");
      const draftIssue = status?.draftIssue;
      if (status?.stage === "open" && !task && !draftIssue) verifyTree(this.open(taskId));
      const draft = status?.stage === "open" && !task && !draftIssue ? comparisonDraft({group, slot}, status.workspace) : undefined;
      return { slot, taskId, stage: status?.stage ?? "reserved", taskState: task?.state ?? null,
        workspace:status?.workspace, draft, draftIssue };
    });
    return {groupId, groupDigest:group.digest, source:group.repo.root, base:group.repo.base,
      version:group.version, candidates, canAdopt:false as const};
  }

  choiceStatus(groupId: string): ChoiceRecord | undefined {
    const saved = readChoice(this.store, groupId);
    if (saved && saved.request.groupDigest !== findComparison(this.store, groupId)?.digest)
      refuse("COMPARISON_CORRUPT", "比较组与保存的决定不匹配。");
    return saved;
  }

  private choiceSnapshot(groupId: string, expectedDigest: string) {
    const group = findComparison(this.store, groupId);
    if (!group || group.digest !== expectedDigest) refuse("COMPARISON_CONFLICT", "请重新核对原比较组及摘要。");
    if (this.choiceStatus(groupId)) refuse("COMPARISON_DECIDED", "已保留组决定，请核对原请求。");
    const {taskA, taskB} = group.spec;
    const members = (["A", "B"] as const).map(slot => {
      const taskId = slot === "A" ? taskA : taskB;
      assertCandidateStopped(this.store, taskId);
      if (this.find(taskId)?.stage !== "open")
        refuse("COMPARISON_WAIT", "请先核对两份候选的停止、关闭和工作树状态。");
      const binding = this.open(taskId);
      if (binding.retainedBy || binding.draftIssue || binding.comparison?.groupDigest !== group.digest ||
          binding.comparison.slot !== slot) refuse("COMPARISON_CONFLICT", "候选不属于原始比较组。");
      const inspection = this.inspect(taskId, binding, true);
      if (!inspection.canDiscard) refuse("COMPARISON_WAIT", "候选仍有未结束的操作。");
      return {slot, taskId, binding, inspection};
    });
    const checks = compareCandidateChecks(this.store, group);
    const candidates = members.map(({slot, taskId, binding, inspection}) => {
      const {tree, previewId} = inspection;
      // Only this specific blocker means all existing review, scope,
      // deliverable and Git checks passed, with the group hold remaining.
      const verified = checks.length > 0 && checks.every(c => (slot === "A" ? c.a : c.b).status === "passed");
      const blocker = inspection.blocker !== "WORKTREE_COMPARISON_REQUIRED"
        ? inspection.blocker ?? "WORKTREE_REVIEW_REQUIRED" : verified ? null : "WORKTREE_REVIEW_STALE";
      return {slot,taskId,workspace:binding.workspace,previewId,canAdopt:!blocker,blocker,
        changes:tree.changes,diff:tree.diff,diffIssue:tree.diffIssue};
    });
    const choiceId = operationDigest(["comparison-choice/1",groupId,group.digest,0,
      candidates.map(c => [c.slot,c.taskId,c.previewId,c.blocker]), checks]);
    if (this.choiceStatus(groupId) || members.some(m => this.find(m.taskId)?.stage !== "open" ||
        this.store.get(m.taskId)?.revision !== m.inspection.revision))
      refuse("READ_CONFLICT", "核对期间候选已变化，请刷新原组。");
    const preview = {groupId,groupDigest:group.digest,choiceId,decisionVersion:0 as const,
      source:group.repo.root,base:group.repo.base,canDiscardAll:true,candidates};
    return {preview,members};
  }

  previewChoice(groupId: string, expectedDigest: string) {
    return this.choiceSnapshot(groupId, expectedDigest).preview;
  }

  // The first commit owns the only permission to call Git. An interrupted
  // owner leaves both rows resolving. No replay, including a replay by that
  // same client, can turn an unknown write into a second application.
  decideChoice(request: ChoiceRequest): ChoiceRecord {
    const db = this.store.database;
    if (db.isTransaction) refuse("COMPARISON_CONFLICT", "组决定需要独立事务。");
    const {groupId, groupDigest, choiceId, choice} = request;
    const prior = this.choiceStatus(groupId);
    if (prior) {
      if (operationDigest(prior.request) === operationDigest(request)) return prior;
      return refuse("COMPARISON_DECIDED", "另一窗口已保留原决定，请先查询结果。");
    }
    const {preview,members} = this.choiceSnapshot(groupId, groupDigest);
    if (choiceId !== preview.choiceId || request.decisionVersion !== preview.decisionVersion)
      refuse("WORKTREE_STALE", "候选、检查或项目文件已变化，请重新核对双方预览。");
    const winner = members.find(m => m.slot === choice);
    if (choice !== "discard" && !preview.candidates.some(c => c.slot === choice && c.canAdopt))
      refuse("COMPARISON_INELIGIBLE", "所选候选缺少有效验收、命令结果或可写回的完整差异。");

    const receipts = members.filter(m => !winner || winner === m).map(m =>
      this.receipt(m.taskId, winner ? "adopt" : "discard", m.inspection.previewId, m.binding, m.inspection.tree));
    const record = () => {
      for (const {taskId, binding, inspection} of members) {
        const row = this.find(taskId);
        if (!row || row.stage !== "resolving" || row.receipt || digest(this.load(row)) !== digest(binding) ||
            this.store.get(taskId)?.revision !== inspection.revision)
          refuse("COMPARISON_PENDING", "组决定已保留，无法确认两个目录的状态。请保留现场。");
        const receipt = receipts.find(r => r.taskId === taskId);
        if (receipt) {
          receipt.resolvedAt = new Date().toISOString();
          const saved = db.prepare("UPDATE task_worktrees SET stage='cleanup',receipt=? WHERE task_id=? AND stage='resolving'")
            .run(JSON.stringify(receipt), taskId);
          if (saved.changes !== 1) refuse("COMPARISON_PENDING", "未能保存候选回执。");
        } else {
          // Rotate the unchosen tree's binding and preview. Old gateways and
          // stale single-tree confirmation tickets cannot remove it.
          const body = JSON.stringify({...binding, retainedBy:choiceId});
          const saved = db.prepare("UPDATE task_worktrees SET stage='open',binding=?,checksum=? WHERE task_id=? AND stage='resolving'")
            .run(body, checksum(taskId, body, false, binding.comparison, choiceId), taskId);
          if (saved.changes !== 1) refuse("COMPARISON_PENDING", "未能确认保留目录。");
        }
      }
      return completeChoice(this.store, request);
    };
    const initial = this.store.atomic(() => {
      const saved = reserveChoice(this.store, request);
      assertGroupIdle(this.store);
      for (const {taskId,binding,inspection,slot} of members) {
        assertCandidateStopped(this.store, taskId);
        const current = this.open(taskId);
        const task = this.closed(taskId,current,true);
        if (digest(current) !== digest(binding) || task?.revision !== inspection.revision ||
            (choice === slot && this.review(task, inspection.tree.changes.map(item => item.file), current) !== "WORKTREE_COMPARISON_REQUIRED"))
          refuse("WORKTREE_STALE", "原始目录或验收已变化。");
        const locked = db.prepare("UPDATE task_worktrees SET stage='resolving' WHERE task_id=? AND stage='open' AND receipt IS NULL").run(taskId);
        if (locked.changes !== 1) refuse("COMPARISON_CONFLICT", "另一窗口已开始处理隔离目录。");
      }
      return winner ? saved : record();
    });
    let result = initial;
    if (winner) {
      try {
        applyTree(winner.binding, winner.inspection.tree);
        result = this.store.atomic(record);
      } catch {
        refuse("COMPARISON_PENDING", "写回结果尚未确认。请核对原项目、候选与组回执，不要重试写回。");
      }
    }
    for (const receipt of receipts.reverse()) this.cleanup(receipt);
    return result;
  }

  private checkout(taskId: string, directory: string, expectedRepoDigest?: string, crossReview = false,
      candidate?: { spec: ComparisonSpec; slot: "A" | "B"; expected?: string }) {
    if (typeof crossReview !== "boolean") refuse("WORKTREE_BINDING", "请明确选择隔离任务的交叉审查模式。");
    const repo = repository(directory);
    if (expectedRepoDigest && expectedRepoDigest !== digest(repo))
      refuse("WORKTREE_STALE", "原项目或基线已改变，请重新核对。");
    const existing = this.find(taskId);
    if (existing) {
      if (!same(repo.root, existing.source)) refuse("WORKTREE_BINDING", "Task ID belongs to another repository.");
      const status = this.describe(existing);
      if (!!candidate !== !!status.comparison) refuse("WORKTREE_BINDING", "请使用原比较组核对候选。");
      if (candidate) {
        const member = comparisonMember(this.store, taskId);
        if (!member || member.slot !== candidate.slot || operationDigest(member.group.spec) !== operationDigest(candidate.spec) ||
            operationDigest(member.group.repo) !== operationDigest(repo) || (candidate.expected && candidate.expected !== member.group.digest))
          refuse("COMPARISON_CONFLICT", "已有候选与本次比较请求不一致。");
      }
      if ((status.crossReview === true) !== crossReview)
        refuse("WORKTREE_BINDING", "已有隔离任务不能更改交叉审查模式。");
      if (existing.stage === "open") verifyTree(this.load(existing));
      return status;
    }
    if (candidate?.slot === "A") assertCommittedInputs(candidate.spec, repo);
    const parent = fs.realpathSync.native(path.dirname(path.resolve(this.store.file)));
    const workspace = path.join(within(repo.root, parent) ? path.dirname(repo.root) : parent, "wb-tree-" + randomUUID());
    if (within(repo.root, workspace)) refuse("WORKTREE_ROOT", "The isolated tree must be outside the source.");
    const tag = this.store.atomic(() => {
      let tag: Candidate | undefined;
      if (candidate) {
        if (candidate.slot === "A") saveComparison(this.store, candidate.spec, repo);
        const member = comparisonMember(this.store, taskId);
        if (!member || member.slot !== candidate.slot || operationDigest(member.group.spec) !== operationDigest(candidate.spec) ||
            operationDigest(member.group.repo) !== operationDigest(repo) || (candidate.expected && member.group.digest !== candidate.expected))
          refuse("COMPARISON_CONFLICT", "比较组已改变，请重新核对。");
        assertGroupIdle(this.store);
        assertCandidateSequence(this.store, member);
        tag = memberTag(member);
      } else if (comparisonMember(this.store, taskId)) {
        refuse("COMPARISON_RESERVED", "已有比较组预留此任务编号。");
      }
      if (this.store.get(taskId) || this.store.operations.unresolvedForTask(taskId) ||
          this.store.database.prepare("SELECT 1 FROM workspace_scope_baselines WHERE task_id=?").get(taskId))
        refuse("WORKTREE_TASK_EXISTS", "Prepare isolation before submitting a new task.");
      for (const row of this.store.database.prepare("SELECT source,workspace FROM task_worktrees WHERE stage<>'closed'").all() as Row[]) {
        if (tag?.slot === "B" && row.source === repo.root && this.find(candidate!.spec.taskA)?.workspace === row.workspace) continue;
        if (within(row.source, repo.root) || within(repo.root, row.source) || within(row.workspace, repo.root))
          refuse("WORKTREE_BUSY", "Resolve the existing worktree for this project first.");
      }
      this.store.database.prepare("INSERT INTO task_worktrees(task_id,source,workspace,stage) VALUES(?,?,?,'creating')").run(taskId, repo.root, workspace);
      if (crossReview) {
        this.store.database.exec("CREATE TABLE IF NOT EXISTS task_worktree_quality(task_id TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL)");
        this.store.database.prepare("INSERT INTO task_worktree_quality(task_id,digest) VALUES(?,?)")
          .run(taskId, digest([qualityDomain, taskId, repo.root, workspace]));
      }
      return tag;
    });
    try {
      const tree = createTree(repo, workspace);
      // Once Git supplied a verified binding, keep an invalid checkout
      // inspectable and discardable. Never dispatch or silently delete it.
      let draftIssue: Binding["draftIssue"];
      if (tag) {
        try {
          if (digest(repository(repo.root)) !== digest(repo) || (tag.slot === "B" &&
              operationDigest(Object.fromEntries(tree.files)) !== operationDigest(Object.fromEntries(this.open(candidate!.spec.taskA).files))))
            draftIssue = "WORKTREE_STALE";
          if (!draftIssue) comparisonDraft(comparisonMember(this.store, taskId)!, tree.workspace);
        } catch (error) {
          draftIssue = (error as {code?: string})?.code === "COMPARISON_TERMS" ? "COMPARISON_TERMS" : "WORKTREE_STALE";
        }
      }
      const binding = JSON.stringify(tag ? { ...tree, comparison:tag, draftIssue } : crossReview ? { ...tree, ...quality } : tree);
      const opened = this.store.database.prepare("UPDATE task_worktrees SET stage='open', binding=?, checksum=? WHERE task_id=? AND workspace=? AND stage='creating'")
        .run(binding, checksum(taskId, binding, crossReview, tag), taskId, workspace);
      if (opened.changes !== 1) refuse("WORKTREE_STALE", "隔离目录预留已改变，请保留现场。");
      if (draftIssue) refuse(draftIssue, "候选基线或输入不一致。已保留隔离目录，不能派工，请查看比较组并确认是否放弃。");
    } catch (error) {
      // Never recursively delete an unverified path on a failed checkout.
      if (!fs.existsSync(workspace)) this.store.atomic(() => {
        const removed = this.store.database.prepare("DELETE FROM task_worktrees WHERE task_id=? AND stage='creating'").run(taskId);
        if (removed.changes && crossReview) this.store.database.prepare("DELETE FROM task_worktree_quality WHERE task_id=?").run(taskId);
      });
      throw error;
    }
    return this.status(taskId);
  }

  private closed(taskId: string, binding: TreeBinding, together = false) {
    const member = comparisonMember(this.store, taskId);
    if (member?.slot === "A" && !together && this.choiceStatus(member.group.spec.groupId)?.state !== "decided") {
      const peer = this.find(member.group.spec.taskB);
      if (peer && peer.stage !== "closed") refuse("COMPARISON_PEER", "请先处理候选 B，再清理候选 A。");
    }
    const task = this.store.get(taskId);
    if ((task && (!task.workspace || !same(path.resolve(task.workspace), binding.workspace) || !this.store.operations.isClosed(task))) ||
        this.store.operations.pendingForWorktree(taskId))
      refuse("WORKTREE_ACTIVE", "Wait for verified stop, then accept or close the original task before deciding.");
    return task;
  }

  private review(task: StoredTask | undefined, files: string[], binding: Binding) {
    if (!task || task.state !== "accepted" || !task.attemptId || !task.evidence?.[0]) return "WORKTREE_REVIEW_REQUIRED";
    const record = this.store.reviews.get(task.taskId, task.evidence[0]);
    const check = this.store.workspaceProtection.latest(task.taskId, task.attemptId);
    const scope = record.checks.find(item => item.checkId === "$scope");
    if (record.taskId !== task.taskId || record.reviewId !== task.evidence[0] ||
        this.store.reviews.list(task.taskId).at(-1)?.reviewId !== record.reviewId ||
        record.attemptId !== task.attemptId || record.sessionId !== task.sessionId || record.runtimeSource !== task.runtimeSource ||
        !check?.inventoryDigest || scope?.status !== "passed" || scope.fileHashes.inventory !== check.inventoryDigest ||
        !scenariosCurrent(this.store.database,task.taskId,task.attemptId,binding.workspace,record.checks))
      return "WORKTREE_REVIEW_STALE";
    this.store.workspaceProtection.assertAcceptance(task.taskId, task.attemptId);
    const allowed = new Set(check.changes.filter(change => change.category === "deliverable").flatMap(change => [change.path, change.previousPath]));
    if (!files.every(file => allowed.has(file))) return "WORKTREE_NOT_DELIVERABLE";
    return binding.comparison ? "WORKTREE_COMPARISON_REQUIRED" :
      binding.crossReview ? "WORKTREE_CROSS_REVIEW_REQUIRED" : null;
  }

  private inspect(taskId: string, binding: Binding, together = false) {
    const tree = inspectTree(binding);
    const task = this.store.get(taskId);
    let blocker: string | null, canDiscard = false;
    try {
      this.closed(taskId, binding, together);
      canDiscard = true;
      blocker = binding.draftIssue ?? (!tree.changes.length ? "WORKTREE_EMPTY" : tree.conflicts.length ? "WORKTREE_CONFLICT"
        : this.review(task, tree.changes.map(change => change.file), binding));
    } catch (error) { blocker = (error as {code?: string}).code ?? "WORKTREE_REVIEW_STALE"; }
    const reviewStatus = blocker === "WORKTREE_CROSS_REVIEW_REQUIRED" && this.reviewRuns
      ? reviewReadiness(this.store, this.reviewRuns, taskId, createHash("sha256").update(tree.diff).digest("hex"))
      : undefined;
    const previewId = digest([taskId, binding.workspaceId, task?.revision, tree.fingerprint, task?.state, task?.evidence, blocker, canDiscard,
      ...(reviewStatus?.proofDigest ? [reviewStatus.proofDigest] : []),
      ...(binding.crossReview ? [qualityDomain] : []), ...(binding.comparison ? [binding.comparison] : []),
      ...(binding.retainedBy ? [binding.retainedBy] : [])]);
    return { tree, previewId, blocker, canDiscard, revision: task?.revision, reviewStatus };
  }

  preview(taskId: string, desktopPanel = false) {
    const binding = this.open(taskId);
    const { tree, previewId, blocker, canDiscard, reviewStatus } = this.inspect(taskId, binding);
    const ready = reviewStatus?.state === "ready" && !!reviewStatus.proofDigest;
    const adoptionBlocker = ready ? (desktopPanel ? null : "WORKTREE_DESKTOP_CONFIRMATION_REQUIRED") : blocker;
    const status = this.status(taskId);
    if (status.stage !== "open" || status.crossReview !== binding.crossReview || !sameCandidate(status.comparison, binding.comparison))
      refuse("READ_CONFLICT", "The worktree changed during inspection.");
    return { ...status, previewId, changes: tree.changes, diff: tree.diff, diffFiles: tree.diffFiles, diffIssue: tree.diffIssue,
      conflicts: tree.conflicts, conflictFiles: tree.conflictFiles,
      ...(reviewStatus ? { reviewStatus } : {}), canAdopt: !adoptionBlocker, adoptionBlocker, canDiscard };
  }

  finish(taskId: string, decision: Decision, previewId: string, mode: "resume" | "decide" = "resume"): Receipt {
    if (decision !== "adopt" && decision !== "discard") refuse("WORKTREE_DECISION", "Choose adopt or discard.");
    const prior = this.status(taskId).receipt;
    if (mode === "resume" && prior && prior.decision === decision && prior.previewId === previewId)
      return prior.cleanupPending ? this.cleanup(prior) : prior;
    const binding = this.open(taskId);
    const { tree, previewId: expected, blocker, canDiscard, revision, reviewStatus } = this.inspect(taskId, binding);
    if (expected !== previewId) refuse("WORKTREE_STALE", "Files or task state changed. Review a fresh preview.");
    if (decision === "discard" && !canDiscard) refuse("WORKTREE_ACTIVE", "Wait for closure before discarding the worktree.");
    const qualityAdoption = decision === "adopt" && binding.crossReview === true;
    if (qualityAdoption && reviewStatus?.state === "ready" && mode !== "decide")
      refuse("WORKTREE_DESKTOP_CONFIRMATION_REQUIRED", "审查已完成，请在桌面核对完整差异并单独确认采纳。");
    if (decision === "adopt" && blocker && !(qualityAdoption && reviewStatus?.state === "ready" && reviewStatus.proofDigest))
      refuse(blocker, "This preview cannot be applied. Resolve the reported conflict or discard the isolated changes.");
    this.store.atomic(() => {
      const current = this.open(taskId);
      if (digest(current) !== digest(binding)) refuse("WORKTREE_STALE", "隔离目录绑定已改变，请重新核对预览。");
      const task = this.closed(taskId, current);
      if (qualityAdoption) {
        // Recheck the entire evidence set under the same write lock as the
        // claim, before leaving the open state required by reviewSource.
        const checked = this.inspect(taskId, current);
        if (checked.reviewStatus?.state !== "ready" || checked.previewId !== previewId ||
            checked.reviewStatus.proofDigest !== reviewStatus?.proofDigest)
          refuse("WORKTREE_STALE", "交叉审查或补丁已变化，请重新核对。");
      } else if (task?.revision !== revision || (decision === "adopt" && this.review(task, tree.changes.map(change => change.file), current)))
        refuse("WORKTREE_STALE", "Task or review changed during confirmation.");
      const claim = this.store.database.prepare("UPDATE task_worktrees SET stage='resolving' WHERE task_id=? AND stage='open'").run(taskId);
      if (!claim.changes) refuse("WORKTREE_NOT_OPEN", "The worktree is already being resolved.");
    });
    if (decision === "adopt") applyTree(binding, tree);
    const receipt = this.receipt(taskId, decision, previewId, binding, tree);
    if (qualityAdoption) receipt.reviewProofDigest = reviewStatus!.proofDigest;
    this.store.database.prepare("UPDATE task_worktrees SET stage='cleanup', receipt=? WHERE task_id=?").run(JSON.stringify(receipt), taskId);
    return this.cleanup(receipt);
  }

  private receipt(taskId: string, decision: Decision, previewId: string, binding: Binding, tree: ReturnType<typeof inspectTree>) {
    const receipt: Receipt = { taskId, decision, previewId, files: tree.changes.map(change => change.file),
      ...(binding.crossReview ? quality : {}), ...(binding.comparison ? {comparison:binding.comparison} : {}),
      // Cleanup drops the full inventory. Keep only a commitment to the original
      // repository identity so an explicit retest cannot follow a reused path.
      ...(decision === "adopt" ? {
        sourceDigest: digest([taskId, previewId, binding.workspace, binding.repo]),
        // Project knowledge can follow a rename. Its identity commitment does
        // not relax the stricter path, HEAD and branch checks for an actual retest.
        projectDigest: digest([taskId, previewId, binding.workspaceId, binding.repo.rootId]),
      } : {}),
      filesDigest: tree.filesDigest, indexDigest: tree.indexDigest, resolvedAt: new Date().toISOString(), cleanupPending: true };
    return receipt;
  }

  // The transfer is already final. A locked file (common on Windows) must
  // never turn a cleanup retry into a second attempt to write the source.
  retryCleanup(taskId: string, decision: Decision, previewId: string): Receipt {
    const { stage, receipt } = this.status(taskId);
    if (stage !== "cleanup" || !receipt?.cleanupPending || receipt.taskId !== taskId ||
        receipt.decision !== decision || receipt.previewId !== previewId)
      refuse("WORKTREE_STALE", "Refresh the original cleanup receipt.");
    return this.cleanup(receipt);
  }

  private cleanup(receipt: Receipt) {
    // The durable decision already exists. Serialize concurrent removals
    // without leaving a permanent owner or a new stage on process exit.
    return this.store.atomic(() => this.cleanupLocked(receipt));
  }

  private cleanupLocked(receipt: Receipt) {
    const { taskId } = receipt;
    const row = this.find(taskId)!;
    const current = this.describe(row).receipt;
    if (!current || current.taskId !== taskId || current.decision !== receipt.decision ||
        current.previewId !== receipt.previewId || current.filesDigest !== receipt.filesDigest || current.indexDigest !== receipt.indexDigest ||
        current.crossReview !== receipt.crossReview)
      refuse("WORKTREE_STALE", "The saved decision changed.");
    if (row.stage === "closed") return current;
    if (row.stage !== "cleanup" || !current.cleanupPending) refuse("WORKTREE_STALE", "Refresh the original receipt.");
    receipt = current;
    const binding = this.load(row);
    this.closed(taskId, binding);
    try { removeTree(binding, receipt.filesDigest, receipt.indexDigest); }
    catch (error) {
      receipt.cleanupCode = (error as NodeJS.ErrnoException).code ?? "WORKTREE_CLEANUP_FAILED";
      this.store.database.prepare("UPDATE task_worktrees SET receipt=? WHERE task_id=? AND stage='cleanup'").run(JSON.stringify(receipt), taskId);
      return receipt;
    }
    delete receipt.cleanupCode;
    receipt.cleanupPending = false;
    this.store.database.prepare("UPDATE task_worktrees SET stage='closed', receipt=?, binding=NULL, checksum=NULL WHERE task_id=?").run(JSON.stringify(receipt), taskId);
    return receipt;
  }
}
