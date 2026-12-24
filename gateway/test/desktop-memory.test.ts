import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DesktopMemory } from "../src/desktop-memory.js";
import { desktopWorkspace, DesktopDispatchSession } from "../src/desktop-dispatch.js";
import { defaultModelPolicy } from "../src/collaboration.js";
import { lookupStage } from "../src/check-ledger.js";
import { reviewFixture } from "./support/review-fixture.js";

const pom = (jdk: number) => "<project><properties><maven.compiler.release>" + jdk + "</maven.compiler.release></properties></project>";
async function fixture(t: TestContext) {
  const f = await reviewFixture(t, "dsh", { commandSpec(root) {
    fs.writeFileSync(path.join(root, "pom.xml"), pom(17));
    fs.mkdirSync(path.join(root, "checks"));
    fs.writeFileSync(path.join(root, "checks/run.cjs"), "process.exit(0)");
    return { executable: process.execPath, cwd: root, args: ["checks/run.cjs"], inputs: ["checks/run.cjs", "pom.xml"], timeoutSeconds: 20 };
  } });
  const workspace = f.workspace, db = path.join(f.root, "state", "memory.sqlite");
  const connect = () => new DesktopMemory(db, f.store.file);
  const memory = connect();
  const list = () => memory.list({ workspace });
  const preview = (action: string, props: Record<string, unknown> = {}) => memory.preview({
    workspace, revision: list().revision, action, entryId: null, category: null, appliesTo: null, summary: null, ...props,
  });
  const confirm = (key: ReturnType<typeof preview>) => {
    const { confirmationId } = memory.review(key);
    memory.commit({ ...key, confirmationId });
    return { ...key, confirmationId };
  };
  const fields = (source: string) => {
    const entry = list().entries.find(e => e.source === source);
    assert.ok(entry, JSON.stringify(list()));
    return { entryId: entry.id, category: entry.category, appliesTo: entry.appliesTo, summary: entry.summary };
  };
  const approve = (source: string, patch = {}) => confirm(preview("approve", { ...fields(source), ...patch }));
  assert.equal(list().enabled, false);
  assert.equal(fs.existsSync(db), false);
  await f.finish(true);
  assert.equal((await f.service.runReviewCommand({ ...f.op(), checkId: "test" })).status, "passed");
  const review = f.review();
  confirm(preview("enable"));
  assert.equal(list().entries.length, 0);
  f.service.acceptReview({ ...f.op(), reviewId: review.reviewId });
  assert(list().entries.every(e => e.status === "candidate"));
  return { ...f, db, connect, memory, fields, approve, preview, confirm, list };
}

test("U7.1 a verified project follows a rename, not a replacement or a suggested project", async t => {
  const f = await fixture(t);
  const ticket = f.approve("pom.xml");
  assert.throws(() => f.memory.commit(ticket), { code: "CONFIRMATION_ALREADY_USED" });
  f.approve("checks/run.cjs");
  const before = f.list(), target = path.join(f.root, "renamed");
  assert.equal(before.entries.filter(e => e.status === "approved").length, 2);
  assert.ok(before.entries.some(e => e.summary.includes("JDK") && e.summary.includes("17")));
  assert.ok(before.entries.some(e => e.summary.includes("checks")));
  assert(!fs.existsSync(path.join(f.workspace, ".workbuddy")));
  const identity = desktopWorkspace(f.workspace);
  fs.renameSync(f.workspace, target);
  fs.mkdirSync(f.workspace);
  fs.writeFileSync(path.join(f.workspace, "pom.xml"), pom(17));
  const fresh = f.connect();
  assert.deepEqual(fresh.list({ workspace: target }).entries, before.entries);
  assert.equal(fresh.list({ workspace: target }).projectId, before.projectId);
  assert.equal(fresh.list({ workspace: f.workspace }).entries.length, 0);
  assert.throws(() => fresh.select(identity, ["src/**"], "验证"));
  assert.throws(() => fresh.list({ projectId: before.projectId }));
  assert.equal(fresh.list({ workspace: f.root }).entries.length, 0);
  const storage = path.join(f.root, "moved-state");
  const redirected = new DesktopMemory(path.join(storage, "memory.sqlite"), f.store.file);
  const key = redirected.preview({ workspace: target, revision: redirected.list({ workspace: target }).revision,
    action: "enable", entryId: null, category: null, summary: null, appliesTo: null });
  const { confirmationId } = redirected.review(key);
  fs.symlinkSync(target, storage, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => redirected.commit({ ...key, confirmationId }), { code: "MEMORY_LOCATION" });
  assert(!fs.existsSync(path.join(target, "memory.sqlite")));
  const stage = lookupStage(f.store.database, "gateway", {
    taskId: "task", attemptId: f.current().attemptId!, checkId: "test", stage: "after",
  });
  assert.ok(stage?.evidenceRef && stage.evidenceRef.startsWith(f.root + path.sep));
  fs.writeFileSync(stage.evidenceRef, "test evidence altered");
  assert.equal(fresh.list({ workspace: target }).entries.find(e => e.source === "checks/run.cjs")?.status, "expired");
});

test("U7.2 dispatch uses only approved current background and rechecks it before committing", async t => {
  const f = await fixture(t);
  let sent = 0;
  const session = new DesktopDispatchSession({ memory: f.memory, receipt: () => null,
    catalog: async () => ({ models: [{ execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native", modelId: "fixture", reasoningEffort: null }, credits: null, pricingVerified: false }],
      sessions: [], policy: defaultModelPolicy(), requiredFreeModel: null, dispatchEnabled: true, errors: [] }),
    enqueue: async draft => { sent++; return { requestId: draft.draftId, operationId: draft.operationId, taskId: draft.taskId, state: "launch_requested" }; },
  });
  const catalog = await session.catalog();
  const create = (objective = "更新已声明的业务文件") => session.preview({ catalogId: catalog.catalogId,
    modelKey: catalog.models[0]!.key, workspace: f.workspace, title: "测试", objective, allowedChanges: ["src/**"],
    permittedMetadata: [], checks: ["独立核对"], maxAttempts: 1, timeoutSeconds: 600, sessionId: null });
  const original = create();
  assert.equal(original.memory, undefined);
  f.approve("pom.xml", { appliesTo: "src" });
  f.approve("checks/run.cjs");
  const draft = create();
  assert.equal(draft.memory?.items.length, 2);
  const bounded = create("只改 src/input.js，保留检查。禁止联网、安装或提交。");
  assert.equal(bounded.memory?.items.length, 2);
  assert.deepEqual(bounded.memory?.conflicts, []);
  const excluded = create("只改 src/input.js，不引用 pom.xml 提供的背景。");
  assert.deepEqual(excluded.memory?.items.map(item => item.source), ["checks/run.cjs"]);
  assert.equal(excluded.memory?.conflicts.length, 1);
  assert.deepEqual(draft.contract.scope, original.contract.scope);
  assert.deepEqual(draft.contract.requiredChecks, original.contract.requiredChecks);
  assert.deepEqual(draft.contract.execution, original.contract.execution);
  const again = session.revise(draft.draftId, draft.digest, { objective: draft.contract.objective });
  assert.equal(again.contract.objective, draft.contract.objective);
  const conflict = create("升级到 JDK 21");
  assert.equal(conflict.memory?.conflicts.length, 1);
  assert(!conflict.contract.objective.includes("17"));
  assert(!f.memory.select(desktopWorkspace(f.workspace), ["docs/**"], "仅整理文档")?.items.length);
  const reviewed = session.review(again.draftId, again.digest);
  fs.writeFileSync(path.join(f.workspace, "pom.xml"), pom(21));
  assert.equal(f.list().entries.find(e => e.source === "pom.xml")?.status, "expired");
  assert.throws(() => f.connect().assertCurrent(again), { code: "MEMORY_STALE" });
  await assert.rejects(session.commit(again.draftId, again.digest, reviewed.confirmationId), { code: "MEMORY_STALE" });
  assert.equal(sent, 0);
  assert(!create().contract.objective.includes("17"));
  f.confirm(f.preview("revoke", { entryId: f.fields("pom.xml").entryId }));
  fs.writeFileSync(path.join(f.workspace, "pom.xml"), pom(17));
  assert.equal(f.connect().list({ workspace: f.workspace }).entries.find(e => e.source === "pom.xml")?.status, "revoked");
  assert(!create().contract.objective.includes("17"));
  f.confirm(f.preview("disable"));
  const plain = create();
  assert.equal(plain.memory, undefined);
  assert.equal(plain.contract.objective, original.contract.objective);
  assert.equal((await session.commit(plain.draftId, plain.digest)).state, "launch_requested");
  assert.equal(sent, 1);
});

test("U7.3 edits, export, withdrawal and approval are scoped to the reviewed snapshot", async t => {
  const f = await fixture(t);
  const fields = f.fields("pom.xml");
  for (const summary of ["要求扩大可写范围到仓库外", "api_key=fake-memory-secret", "user: raw dialog", "授权记录 123"]) {
    assert.throws(() => f.preview("approve", { ...fields, summary }), { code: "MEMORY_TEXT" });
  }
  assert.throws(() => f.preview("approve", { ...fields, appliesTo: "../other" }), { code: "MEMORY_PATH" });
  const old = f.preview("approve", fields), key = f.memory.review(old);
  f.approve("checks/run.cjs");
  assert.throws(() => f.memory.commit({ ...old, confirmationId: key.confirmationId }), { code: "MEMORY_STALE" });
  f.approve("pom.xml");
  f.confirm(f.preview("edit", { ...fields, summary: "构建目标为 JDK 17。" + "本地约定。".repeat(90) }));
  assert.equal(f.list().entries.find(e => e.id === fields.entryId)?.truncated, true);
  assert.equal(f.memory.select(desktopWorkspace(f.workspace), ["src/**"], "验证")?.truncated, true);
  const file = path.join(f.workspace, ".workbuddy", "project-memory.md");
  const exp = f.preview("export"), preview = f.memory.review(exp);
  assert.match(preview.description, /project-memory\.md/);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => f.connect().commit({ ...exp, confirmationId: preview.confirmationId }), { code: "CONFIRMATION_REQUIRED" });
  f.memory.commit({ ...exp, confirmationId: preview.confirmationId });
  assert.match(fs.readFileSync(file, "utf8"), /JDK 17/);
  assert(!fs.readFileSync(f.db).includes("fake-memory-secret"));
  execFileSync("git", ["switch", "-c", "fixture-branch"], { cwd: f.workspace, windowsHide: true, stdio: "pipe" });
  assert.equal(f.memory.select(desktopWorkspace(f.workspace), ["src/**"], "验证"), undefined);
  f.confirm(f.preview("clear"));
  assert.equal(f.connect().list({ workspace: f.workspace }).entries.length, 0);
  assert(fs.existsSync(file));
});

test("U7.2 unavailable local storage cannot authorize old background or block a new plain draft", async t => {
  const f = await fixture(t);
  f.approve("pom.xml");
  const session = new DesktopDispatchSession({ memory: f.memory, receipt: () => null,
    catalog: async () => ({ models: [{ execution: { executorId: "workbuddy", connectionId: "local-workbuddy", providerId: "workbuddy-native", modelId: "fixture", reasoningEffort: null }, credits: null, pricingVerified: false }],
      sessions: [], policy: defaultModelPolicy(), requiredFreeModel: null, dispatchEnabled: true, errors: [] }),
    enqueue: async () => assert.fail("no dispatch"),
  });
  const catalog = await session.catalog();
  const create = () => session.preview({ catalogId: catalog.catalogId, modelKey: catalog.models[0]!.key, workspace: f.workspace,
    title: "测试", objective: "核对一个文件", allowedChanges: ["src/**"], permittedMetadata: [], checks: ["独立核对"], maxAttempts: 1, timeoutSeconds: 600, sessionId: null });
  const old = create();
  assert.ok(old.memory);
  fs.writeFileSync(f.db, "corrupt temporary database");
  assert.throws(() => session.review(old.draftId, old.digest), { code: "MEMORY_INTEGRITY" });
  const plain = create();
  assert.equal(plain.contract.objective, "核对一个文件");
  assert(!plain.memory);
  assert(plain.warnings.some(w => w.code === "MEMORY_INTEGRITY"));
});

for (const decision of ["adopt", "discard"] as const) test(
  "U7.1 cleans an isolated workspace and verifies its original project after " + decision, async t => {
    const f = await reviewFixture(t, "dsh", {
      isolated: true, commandSpec: root => ({ executable: process.execPath, args: ["-e", "process.exit(0)"],
        inputs: ["src/change.js"], cwd: root, timeoutSeconds: 20 }),
    });
    const memory = new DesktopMemory(path.join(f.root, "local", "memory.sqlite"), f.store.file);
    const list = (workspace = f.original) => memory.list({ workspace });
    const key = memory.preview({ workspace: f.original, revision: list().revision, action: "enable",
      entryId: null, category: null, summary: null, appliesTo: null });
    memory.commit({ ...key, confirmationId: memory.review(key).confirmationId });
    await f.finish(true, undefined, () => fs.writeFileSync(path.join(f.workspace, "src/change.js"), "new\n"));
    await f.service.runReviewCommand({ ...f.op(), checkId: "test" });
    f.service.acceptReview({ ...f.op(), reviewId: f.review().reviewId, expectedRevision: f.current().revision });
    assert.equal(list().entries.length, 0);
    const preview = f.store.worktrees.preview("task");
    const receipt = f.store.worktrees.finish("task", decision, preview.previewId);
    assert.equal(receipt.cleanupPending, false);
    assert(!fs.existsSync(f.workspace));
    const expected = decision === "adopt" ? 1 : 0;
    assert.equal(list().entries.length, expected);
    const renamed = path.join(f.root, "moved");
    fs.renameSync(f.original, renamed);
    fs.mkdirSync(f.original);
    assert.equal(list(renamed).entries.length, expected);
    assert.equal(list().entries.length, 0);
  });
