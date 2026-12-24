import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CollaborationRegistry } from "./collaboration.js";
import { TaskStore } from "./task-store.js";
import { TaskReviews } from "./task-reviews.js";
import { acceptanceSource } from "./task-metrics.js";
import { lookupStage, worktreeContext } from "./check-ledger.js";
import { desktopProjectId, type DesktopProjectIdentity } from "./desktop-projects.js";
import { operationDigest } from "./operation-admission.js";
import { safeMemoryPath, safeMemoryText } from "./memory-export.js";
import { digest, repository } from "./worktree-git.js";

export const categories = ["overview", "architecture", "convention", "decision", "pitfall", "verification"] as const;
export type Category = typeof categories[number];
export interface MemoryItem {
  id: string; category: Category; summary: string; source: string; appliesTo: string; version: number;
}
export interface Entry extends MemoryItem {
  sourceHash: string; reviewId: string; reviewHash: string; branchHash: string;
  checkHash?: string;
  truncated: boolean; status: "approved" | "candidate" | "revoked" | "expired";
}

export function projectBranch(root: string) {
  // No raw branch names or absolute paths in the memory database.
  if (!fs.existsSync(path.join(root, ".git"))) return operationDigest(null);
  const repo = repository(root);
  return operationDigest(repo.branch === "HEAD" ? { detached: repo.base } : repo.branch);
}
function readSource(root: string, source: string) {
  const relative = safeMemoryPath(root, source);
  const file = path.join(root, relative), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) throw Error("Unsupported memory source");
  const bytes = fs.readFileSync(file);
  return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}
function jdk(file: string, text: string) {
  const expressions = file === "pom.xml"
    ? /<(?:maven\.compiler\.release|maven\.compiler\.target|java\.version)>\s*(?:1\.)?(\d{1,2})\s*<\//g
    : /(?:JavaLanguageVersion\.of\(\s*|JavaVersion\.VERSION_|jvmToolchain\(\s*)(\d{1,2})\b/g;
  const values = new Set([...text.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").matchAll(expressions)].map(m => Number(m[1])));
  if (values.size === 1) return [...values][0];
}

// Use only read methods. Constructing a TaskStore here would run schema upgrades
// just for opening a project picker. Never return worker or reviewer prose.
function verified(db: DatabaseSync, project: DesktopProjectIdentity, reviewId: string) {
  const row = db.prepare("SELECT task_id FROM task_review_records WHERE id=? AND kind='review'").get(reviewId);
  if (!row || !/^review-[a-f0-9-]{36}$/.test(reviewId)) return null;
  const taskId = String(row.task_id);
  const collaboration: CollaborationRegistry = Object.assign(Object.create(CollaborationRegistry.prototype), { db });
  const store: TaskStore = Object.assign(Object.create(TaskStore.prototype), { db, collaboration });
  const reviews: TaskReviews = Object.assign(Object.create(TaskReviews.prototype), { db, store });
  const task = store.get(taskId), admission = collaboration.getTaskAdmission(taskId);
  if (!task?.attemptId || !task.workspace || !admission || task.state !== "accepted") return null;
  const bound = worktreeContext(db, taskId, task.workspace);
  if (bound) {
    // An accepted worktree is not a statement about the original project
    // until the matching decision has actually adopted its changes.
    if (bound.adoption !== "adopted") return null;
    const saved = db.prepare("SELECT receipt FROM task_worktrees WHERE task_id=? AND stage='closed'").get(taskId);
    if (!saved) return null;
    const { projectDigest } = JSON.parse(String(saved.receipt));
    if (projectDigest !== undefined) {
      if (projectDigest !== digest([taskId, bound.receipt, admission.workspace.device + ":" + admission.workspace.inode,
          project.device + ":" + project.inode])) return null;
    } else if (bound.source !== project.realPath ||
        bound.sourceDigest !== digest([taskId, bound.receipt, task.workspace, repository(project.realPath)])) return null;
  } else if (desktopProjectId(admission.workspace) !== desktopProjectId(project)) return null;
  const agreement = store.getContract(taskId), review = reviews.get(taskId, reviewId);
  if (agreement.state !== "found" || acceptanceSource(task, [review]) !== "gateway_review") return null;
  return { taskId, attemptId: task.attemptId, reviewHash: operationDigest(review), contract: agreement.record.contract };
}

export function memoryEntries(taskDatabase: string, project: DesktopProjectIdentity, entries: Entry[], extract: boolean, mirror?: string) {
  const root = project.realPath, results: Entry[] = structuredClone(entries);
  if (!extract && !results.length) return results;
  const unavailable = () => results.map(e => e.status === "approved" ? { ...e, status: "expired" as const } : e);
  let db: DatabaseSync | undefined;
  try {
    if (!fs.existsSync(taskDatabase)) return unavailable();
    db = new DatabaseSync(taskDatabase, { readOnly: true });
    db.exec("BEGIN");
    const branchHash = projectBranch(root);
    for (const entry of results) {
      if (entry.status !== "approved") continue;
      try {
        const proof = verified(db, project, entry.reviewId);
        const hash = entry.source === entry.reviewId ? proof?.reviewHash : readSource(root, entry.source).hash;
        if (entry.checkHash && proof && !proof.contract.requiredChecks.some(check => {
          if (check.kind !== "command") return false;
          const stage = lookupStage(db!, "gateway", { taskId: proof.taskId, attemptId: proof.attemptId, checkId: check.id, stage: "after" });
          return stage?.status === "passed" && stage.fingerprint?.inputHashes[entry.source] === hash &&
            operationDigest(stage) === entry.checkHash;
        })) { entry.status = "expired"; continue; }
        if (entry.branchHash === branchHash && proof?.reviewHash === entry.reviewHash && hash === entry.sourceHash &&
            (!mirror || entry.source === entry.reviewId || readSource(mirror, entry.source).hash === hash) &&
            safeMemoryPath(root, entry.appliesTo) === entry.appliesTo) continue;
      } catch { /* Stale entries remain visible for withdrawal. */ }
      entry.status = "expired";
    }
    if (!extract || results.length >= 64) return results;
    const recent = db.prepare("SELECT id FROM task_review_records WHERE kind='review' ORDER BY rowid DESC LIMIT 256").all();
    for (const row of recent) {
      if (results.length >= 64) break;
      const reviewId = String(row.id);
      try {
        const proof = verified(db, project, reviewId);
        if (!proof) continue;
        const offer = (source: string, sourceHash: string, category: Category, summary: string, checkHash?: string) => {
          const id = operationDigest({ projectId: desktopProjectId(project), source, reviewId });
          if (results.length >= 64 || results.some(e => e.id === id || (e.source === source && e.status !== "expired"))) return;
          const checked = safeMemoryText(summary);
          if (checked.truncated || checked.text !== summary) return;
          results.push({ id, source, sourceHash, reviewId, reviewHash: proof.reviewHash, category, summary, status: "candidate",
            branchHash, version: 1, appliesTo: ".", truncated: false, ...(checkHash ? { checkHash } : {}) });
        };
        for (const name of ["pom.xml", "build.gradle", "build.gradle.kts"]) {
          if (!fs.existsSync(path.join(root, name))) continue;
          try {
            const file = readSource(root, name), target = jdk(name, file.bytes.toString("utf8"));
            if (target) offer(name, file.hash, "convention", "构建配置声明的 JDK 版本为 " + target + "。");
          } catch { /* A linked, oversize or unreadable source cannot be proposed. */ }
        }
        for (const check of proof.contract.requiredChecks) {
          if (check.kind !== "command") continue;
          const stage = lookupStage(db, "gateway", { taskId: proof.taskId, attemptId: proof.attemptId, checkId: check.id, stage: "after" });
          if (stage?.status !== "passed" || !stage.fingerprint) continue;
          for (const [name, hash] of Object.entries(stage.fingerprint.inputHashes)) {
            if (!/(?:^|\/)(?:tests?|checks|__tests__)\//i.test(name)) continue;
            try {
              if (readSource(root, name).hash !== hash) continue;
              offer(name, hash, "verification", "已验收任务使用的测试目录为 " + path.posix.dirname(name) + "。", operationDigest(stage));
            } catch { /* No source proof. */ }
          }
        }
        if (!results.some(e => e.source.startsWith("review-") && e.status !== "revoked"))
          offer(reviewId, proof.reviewHash, "overview", "最近一次已核对的任务包含 " + proof.contract.requiredChecks.length + " 项独立验收要求。");
        break;
      } catch { /* Ignore unverified historical reviews. */ }
    }
    return results;
  } catch { return unavailable(); }
  finally { db?.close(); }
}
