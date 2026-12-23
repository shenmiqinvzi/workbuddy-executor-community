import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { DeepSeekStore } from "../src/deepseek-store.js";
import { DeepSeekCoordinator } from "../src/deepseek-coordinator.js";
import { deepSeekRecovery, listDeepSeekRecovery } from "../src/deepseek-recovery.js";
import { DeepSeekRpcError, type DeepSeekEvent, type DeepSeekEvents } from "../src/deepseek-client.js";
import { commandSpec } from "./support/command-spec.js";

import type { DshSession, DshTransport, DshSelection } from "../src/dsh-client.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const choice: DshSelection = { providerId: "example", modelId: "test-model", reasoningEffort: "max" };
class MockPlugin implements DshTransport {
  selected: DshSelection | null = choice;
  anchor = true;
  selections = 0;
  async models() { return { models: [{ ...choice, reasoningEfforts: ["low", "max"], credits: null }], pricingVerified: false }; }
  async selectModel({ sessionId, providerId, modelId, reasoningEffort }: DshSelection & { hostId: string; sessionId: string }) {
    this.selections++;
    this.selected = { providerId, modelId, reasoningEffort };
    return this.session({ sessionId });
  }
  prompts: Array<{ hostId: string; sessionId: string; requestId: string; text: string; expectedSelection?: DshSelection }> = [];
  log: DeepSeekEvent[] = []; disconnect = false; losePromptReply = false; cancelCalls = 0; stopped = false;
  constructor(readonly workspace: string) {}
  resolveHostId(hostId = "host") { return hostId; }
  async health() { return { ready: true }; }
  async sessions() { return { sessions: [await this.session({ sessionId: "session" })] }; }
  async create() { return this.session({ sessionId: "new-session" }); }
  async session({ sessionId }: { hostId?: string; sessionId: string }): Promise<DshSession> { return { sessionId, workspace: this.workspace, busy: false, running: false, attached: true, selectedModel: this.selected }; }
  async prompt(input: { hostId: string; sessionId: string; requestId: string; text: string; expectedSelection?: DshSelection }) { this.prompts.push(input); if (this.losePromptReply) throw new Error("reply lost after acceptance"); return { accepted: true, requestId: input.requestId, turnId: `turn-${input.requestId}` }; }
  async events({ afterSeq, limit, requestId, sessionId }: { hostId: string; sessionId: string; requestId: string; afterSeq: number; limit: number }): Promise<DeepSeekEvents> {
    if (this.disconnect) throw new Error("socket offline");
    const events = this.log.filter((event) => event.seq > afterSeq).slice(0, limit);
    return { events, cursor: events.at(-1)?.seq ?? afterSeq, modelEvidence: this.anchor ? { ...choice, requestId, sessionId, headerSeq: 0 } : undefined };
  }
  async cancel() { this.cancelCalls++; return { requested: true, stopped: this.stopped }; }
  emit(requestId: string, type: DeepSeekEvent["type"], text = "", turnId = `turn-${requestId}`) { this.log.push({ seq: this.log.length, requestId, turnId, type, text }); }
}
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deepseek-logic-"));
  const file = path.join(dir, "tasks.sqlite"); const store = new DeepSeekStore(file); const plugin = new MockPlugin(dir);
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true })); cleanups.push(() => store.close());
  return { dir, file, store, plugin, coordinator: new DeepSeekCoordinator(store, plugin) };
}
async function draftFixture() {
  const { dir, store, plugin, coordinator, file } = setup();
  fs.mkdirSync(path.join(dir, "orders"));
  const workspace = fs.realpathSync.native(path.join(dir, "orders"));
  const source = path.join(workspace, "value.txt");
  fs.writeFileSync(source, "1");
  const spec = { executable: process.execPath, args: ["-e", "process.exit(+require('fs').readFileSync('value.txt','utf8'))"],
    cwd: workspace, inputs: ["value.txt"], timeoutSeconds: 15 };
  const taskId = "draft", sessionId = "session";
  const original = plugin.session.bind(plugin);
  plugin.session = async args => ({ ...await original(args), workspace });
  const { task } = await coordinator.send({ expectedSelection: choice, taskId, objective: "correct totals",
    sessionId, workspace, constraints: ["Only change value.txt"], acceptanceCommands: [JSON.stringify(spec)] });
  async function failCurrent() {
    const { requestId, attemptId } = store.get(taskId)!;
    plugin.emit(requestId, "completed", "TASK_STATUS: completed\nREMAINING_PROBLEMS: worker text must not become draft instructions");
    assert.equal((await coordinator.sync(taskId)).state, "needs_review");
    const result = await store.runCheckStage(path.join(dir, "runs"), { taskId, checkId: "check-1", workspace,
      stage: "after", attemptId, operationId: "operation-" + attemptId, spec }, "copy");
    assert.equal(result.status, "failed", result.reason ?? undefined);
    return store.reworkDraft(taskId)!;
  }
  const draft = await failCurrent();
  assert.equal(draft.status, "review", draft.reasons.join(", "));
  const input = { taskId, feedback: draft.feedback, expectedDraftId: draft.draftId, expectedSelection: choice };
  return { coordinator, store, plugin, file, draft, input, source, task, failCurrent };
}

test("U6.3 DSH previews are read-only and the reviewed attempt is consumed once across two clients", async () => {
  const { coordinator, store, plugin, file, draft, input, task, failCurrent } = await draftFixture();
  const reconnect = new DeepSeekStore(file);
  cleanups.push(() => reconnect.close());
  const other = new DeepSeekCoordinator(reconnect, plugin);
  assert.deepEqual(reconnect.reworkDraft(task.taskId), draft);
  assert.deepEqual(draft.scope, task.constraints);
  assert.doesNotMatch(draft.feedback, /worker text|process\.exit/);
  assert.equal(plugin.prompts.length, 1);
  const results = await Promise.allSettled([coordinator.continue(input), other.continue(input)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(store.attempts(task.taskId).length, 2);
  assert.equal(store.reworkDraft(task.taskId), null);
  const next = store.get(task.taskId)!;
  assert.deepEqual(next.constraints, task.constraints);
  assert.deepEqual(next.expectedSelection, task.expectedSelection);
  assert.equal(next.sessionId, task.sessionId);
  assert.notEqual(next.attemptId, task.attemptId);
  const repeated = await failCurrent();
  assert.equal(repeated.status, "paused");
  assert.match(repeated.reasons.join(), /进展/);
  await assert.rejects(other.continue(input), /DRAFT_STALE/);
  await assert.rejects(other.continue({ ...input, expectedDraftId: repeated.draftId }), /DRAFT_STALE/);
  assert.equal(plugin.prompts.length, 2);
});

test("U6.3 DSH rejects altered checks, model drift, stale inputs and missing stop evidence", async () => {
  const { coordinator, store, plugin, source, task, input, draft } = await draftFixture();
  await assert.rejects(coordinator.continue({ ...input, acceptanceCommands: task.acceptanceCommands }), /original checks/);
  plugin.selected = { ...choice, reasoningEffort: "low" };
  await assert.rejects(coordinator.continue(input), /MODEL_BINDING_CHANGED/);
  plugin.selected = choice;
  fs.writeFileSync(source, "0");
  await assert.rejects(coordinator.continue(input), { code: "CHECK_STAGE_STALE" });
  assert.deepEqual(store.reworkDraft(task.taskId), draft, "the snapshot reader does not inspect current project files");
  store.update(task.taskId, task.attemptId, { runOpen: true });
  const paused = store.reworkDraft(task.taskId)!;
  assert.equal(paused.status, "paused");
  assert.match(paused.reasons.join(), /停止/);
  await assert.rejects(coordinator.continue(input), /DRAFT_STALE/);
  assert.equal(plugin.prompts.length, 1);
});

test("taskId duplicate dispatches once and atomically locks a session across stores", async () => {
  const { coordinator, plugin, file } = setup();
  const task = await coordinator.send({ expectedSelection: choice, taskId: "one", objective: "write", sessionId: "session" });
  const secondStore = new DeepSeekStore(file); cleanups.push(() => secondStore.close());
  const second = new DeepSeekCoordinator(secondStore, plugin);
  assert.equal((await second.send({ expectedSelection: choice, taskId: "one", objective: "different", sessionId: "session" })).created, false);
  await assert.rejects(second.send({ expectedSelection: choice, taskId: "two", objective: "overlap", sessionId: "session" }), /active task one/);
  assert.equal(plugin.prompts.length, 1);
  assert.equal(task.task.requestId, secondStore.get("one")?.requestId);
});
test("a lost prompt reply is uncertain, never automatically resent, and recovered from persisted events", async () => {
  const { coordinator, plugin, file } = setup(); plugin.losePromptReply = true;
  const sent = await coordinator.send({ expectedSelection: choice, taskId: "uncertain", objective: "write", sessionId: "session" });
  assert.equal(sent.task.runOpen, true); assert.equal(sent.task.dispatchState, "uncertain");
  await assert.rejects(coordinator.continue({ taskId: "uncertain", feedback: "retry" }), /not been confirmed stopped/);
  const recoveredStore = new DeepSeekStore(file); cleanups.push(() => recoveredStore.close());
  const recovered = new DeepSeekCoordinator(recoveredStore, plugin);
  await recovered.send({ expectedSelection: choice, taskId: "uncertain", objective: "write", sessionId: "session" });
  assert.equal(plugin.prompts.length, 1);
  plugin.emit(sent.task.requestId, "started", "actually accepted"); plugin.emit(sent.task.requestId, "completed", "created artifact");
  const result = await recovered.sync("uncertain"); assert.equal(result.state, "needs_review"); assert.equal(result.runOpen, false);
});
test("U5.1 local receipts survive lost acknowledgement and restart, two connections recover exactly one native outcome", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ack-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "tasks.sqlite");
  const plugin = new MockPlugin(dir);
  plugin.losePromptReply = true;
  const original = new DeepSeekStore(file);
  const sent = await new DeepSeekCoordinator(original, plugin).send(input).finally(() => original.close());
  assert.equal(sent.task.dispatchState, "uncertain");
  const stores = [new DeepSeekStore(file), new DeepSeekStore(file)] as const;
  cleanups.push(() => stores.forEach(store => store.close()));
  const clients = stores.map(store => new DeepSeekCoordinator(store, plugin));
  const local = listDeepSeekRecovery(stores[0], input.taskId);
  assert.equal(local.readOnly, true);
  const before = local.tasks[0]!;
  assert.equal(before.recovery.source, "local_receipts");
  assert.equal(before.recovery.observation, null);
  assert.ok(before.recovery.missing.includes("dispatch_receipt"));
  assert.equal(before.recovery.facts.stop, "unconfirmed");
  assert.deepEqual(stores[1].get(input.taskId), sent.task);
  plugin.emit(sent.task.requestId, "started");
  plugin.emit(sent.task.requestId, "completed", "one verified result");
  const results = await Promise.all(clients.map(client => client.sync(input.taskId)));
  for (const [index, result] of results.entries()) {
    assert.equal(result.taskId, sent.task.taskId);
    assert.equal(result.hostId, sent.task.hostId);
    assert.equal(result.sessionId, sent.task.sessionId);
    assert.equal(result.requestId, sent.task.requestId);
    assert.equal(result.attemptId, sent.task.attemptId);
    assert.equal(result.report, "one verified result");
    assert.equal(result.state, "needs_review");
    const store = stores[index]!;
    assert.equal(store.attempts(input.taskId).length, 1);
    assert.deepEqual(store.events(result.attemptId).map(e => e.type), ["started", "completed"]);
    const recovery = deepSeekRecovery(store, result, sent.task).recovery;
    assert.equal(recovery.observation?.before.dispatchState, "uncertain");
    assert.equal(recovery.observation?.after.dispatchState, "accepted");
    assert.equal(recovery.facts.stop, "terminal_event");
    assert.equal(recovery.facts.terminalSeq, 1);
    assert.equal(recovery.facts.model, "verified");
    assert.ok(recovery.next.some(item => item.action === "deepseek_accept_task"));
  }
  assert.deepEqual(results[0], results[1]);
  assert.equal(plugin.prompts.length, 1);
  assert.equal(plugin.cancelCalls, 0);
});
test("U5.2 assistant output, stale turns, timeout and disconnect cannot release the original session", async () => {
  const { coordinator, plugin, store } = setup();
  const task = (await coordinator.send(input)).task;
  const local = () => listDeepSeekRecovery(store, task.taskId).tasks[0]!.recovery;
  const originalSession = plugin.session.bind(plugin);
  plugin.session = async args => ({ ...await originalSession(args), busy: true, running: true });
  plugin.emit(task.requestId, "progress", "PRIVATE_REPORT_BODY");
  plugin.log[0]!.rawType = "assistant/message";
  plugin.emit("foreign", "completed", "OTHER_REQUEST");
  plugin.emit(task.requestId, "completed", "OLD_RESULT", "prior-turn");
  plugin.log.push({ seq: 3, requestId: task.requestId, type: "completed", rawType: "turn/end", text: "MISSING_TURN" });
  plugin.log.push({ seq: 4, requestId: task.requestId, turnId: task.turnId, type: "completed", rawType: "assistant/message", text: "BAD_ENVELOPE" });
  await coordinator.sync(task.taskId);
  const pending = local();
  assert.equal(pending.facts.assistantMessageSeq, 0);
  assert.equal(pending.facts.terminalSeq, null);
  assert.equal(pending.facts.lastMatchedSeq, 0);
  assert.equal(pending.facts.stop, "unconfirmed");
  assert.equal(pending.facts.sessionOccupied, true);
  assert.ok(pending.next.some(item => item.action === "deepseek_get_task" && item.reason.includes("消息")));
  assert.doesNotMatch(JSON.stringify(pending), /PRIVATE_REPORT_BODY|OTHER_REQUEST|OLD_RESULT|BAD_ENVELOPE/);
  for (const action of ["deepseek_accept_task", "deepseek_continue_task", "release_session"]) {
    assert.ok(pending.forbidden.some(item => item.action === action && item.reason));
    assert.equal(pending.next.some(item => item.action === action), false);
  }
  store.update(task.taskId, task.attemptId, { deadlineAt: "2000-01-01T00:00:00.000Z" });
  assert.equal((await coordinator.sync(task.taskId)).blockingKind, "deadline");
  plugin.disconnect = true;
  await coordinator.sync(task.taskId);
  const lost = local();
  assert.equal(lost.facts.deadlineElapsed, true);
  assert.ok(lost.missing.includes("bridge_connection"));
  assert.ok(lost.missing.includes("confirmed_stop"));
  assert.doesNotMatch(JSON.stringify(lost), /socket offline/);
  await assert.rejects(coordinator.accept(task.taskId, "review", ["file"]), /confirmed completed/);
  await assert.rejects(coordinator.continue({ taskId: task.taskId, feedback: "fix" }), /confirmed stopped/);
  await assert.rejects(coordinator.send({ ...input, taskId: "another" }), /busy, detached or changed/);
  plugin.session = originalSession;
  // A later idle observation without a terminal event still cannot release this attempt.
  await assert.rejects(coordinator.send({ ...input, taskId: "another" }), /active task/);
  plugin.disconnect = false;
  plugin.emit(task.requestId, "completed", "actual result");
  const readEvents = plugin.events.bind(plugin);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  plugin.events = async args => {
    assert.equal(args.requestId, task.requestId);
    const page = await readEvents(args);
    await paused;
    return page;
  };
  const slowObserver = coordinator.observeRecovery(task.taskId);
  plugin.events = readEvents;
  const completed = await coordinator.sync(task.taskId);
  assert.equal(completed.report, "actual result");
  const recovered = local();
  assert.equal(recovered.facts.stop, "terminal_event");
  assert.equal(recovered.facts.terminalSeq, 5);
  assert.equal(recovered.facts.sessionOccupied, false);
  assert.ok(recovered.next.some(item => item.action === "deepseek_continue_task"));
  const next = (await coordinator.continue({ taskId: task.taskId, feedback: "revise" })).task;
  const persisted = store.get(task.taskId);
  assert.equal(persisted?.attemptId, next.attemptId);
  release();
  const changed = (await slowObserver).recovery;
  assert.deepEqual(store.get(task.taskId), persisted);
  assert.equal(changed.observation?.sameAttempt, false);
  assert.equal(changed.observation?.before.requestId, task.requestId);
  assert.equal(changed.observation?.after.requestId, next.requestId);
  assert.ok(changed.missing.includes("current_attempt_observation"));
  assert.equal(changed.facts.terminalSeq, null);
  assert.equal(changed.facts.assistantMessageSeq, null);
  assert.equal(changed.facts.sessionOccupied, true);
});
test("a cancellation request remains open until the bridge confirms stop or the original queued request is withdrawn", async () => {
  const { coordinator, plugin, store } = setup();
  plugin.prompt = async args => ({ requestId: args.requestId, accepted: true });
  const { task } = await coordinator.send(input);
  const waiting = await coordinator.cancel(task.taskId);
  const uncertain = deepSeekRecovery(store, waiting.task);
  assert.equal(uncertain.cancelRequested, true);
  assert.equal(uncertain.recovery.facts.stop, "unconfirmed");
  assert.ok(uncertain.recovery.missing.includes("confirmed_stop"));
  plugin.log.push({ seq: 0, requestId: task.requestId, type: "cancelled", rawType: "agent/inbox/spliced" });
  const cancelled = deepSeekRecovery(store, await coordinator.sync(task.taskId));
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.recovery.facts.stop, "terminal_event");
  assert.equal(cancelled.recovery.facts.terminalSeq, 0);
  assert.ok(cancelled.recovery.forbidden.some(item => item.action === "deepseek_continue_task"));
});
test("only matching request and turn can finish the current attempt; late old events cannot finish rework", async () => {
  const { dir, coordinator, plugin, store } = setup();
  const firstCheck = commandSpec(dir, { args: ["-p", "'check one'"] }), secondCheck = commandSpec(dir, { args: ["-p", "'check two'"] });
  const first = (await coordinator.send({ expectedSelection: choice, taskId: "rework", objective: "preserve original", sessionId: "session", constraints: ["keep existing"], acceptanceCommands: [firstCheck] })).task;
  plugin.emit("other-request", "completed", "foreign"); plugin.emit(first.requestId, "completed", "wrong turn", "unrelated-turn");
  assert.equal((await coordinator.sync("rework")).state, "working");
  plugin.emit(first.requestId, "completed", "version one"); assert.equal((await coordinator.sync("rework")).state, "needs_review");
  const next = (await coordinator.continue({ taskId: "rework", feedback: "fix one detail", acceptanceCommands: [secondCheck] })).task;
  assert.equal(next.sessionId, first.sessionId); assert.notEqual(next.requestId, first.requestId); assert.equal(next.attempt, 2);
  assert.match(plugin.prompts[1]!.text, /preserve original/); assert.match(plugin.prompts[1]!.text, /keep existing/); assert.match(plugin.prompts[1]!.text, /check one/); assert.match(plugin.prompts[1]!.text, /check two/);
  plugin.emit(first.requestId, "completed", "late old result"); assert.equal((await coordinator.sync("rework")).state, "working");
  plugin.emit(next.requestId, "completed", "version two"); const final = await coordinator.sync("rework"); assert.equal(final.report, "version two");
  assert.equal(store.attempts("rework")[0]?.report, "version one"); assert.equal(store.attempts("rework").length, 2);
});
test("disconnect and deadline block supervision while retaining active session ownership", async () => {
  const { coordinator, plugin, store } = setup();
  const sent = (await coordinator.send({ expectedSelection: choice, taskId: "timeout", objective: "long task", sessionId: "session" })).task;
  plugin.disconnect = true; assert.equal((await coordinator.sync("timeout")).state, "blocked");
  plugin.disconnect = false; store.update(sent.taskId, sent.attemptId, { deadlineAt: "2000-01-01T00:00:00.000Z" });
  const timed = await coordinator.sync("timeout"); assert.equal(timed.runOpen, true); assert.match(timed.blockingReason!, /deadline elapsed/);
  await assert.rejects(coordinator.send({ expectedSelection: choice, taskId: "cannot-overlap", objective: "new", sessionId: "session" }), /active task/);
  await assert.rejects(coordinator.continue({ taskId: "timeout", feedback: "try again" }), /not been confirmed stopped/);
  plugin.emit(sent.requestId, "completed", "late real completion"); assert.equal((await coordinator.sync("timeout")).state, "needs_review");
  assert.equal(plugin.prompts.length, 1);
});
test("cancellation request is distinct from confirmed stop and cannot unlock a live session", async () => {
  const { coordinator, plugin } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "cancel", objective: "long", sessionId: "session" })).task;
  const pending = await coordinator.cancel("cancel", "stop work"); assert.equal(pending.remoteStopped, false); assert.equal(pending.task.cancelRequested, true); assert.equal(pending.task.runOpen, true);
  await assert.rejects(coordinator.continue({ taskId: "cancel", feedback: "replacement" }), /not been confirmed stopped/);
  plugin.emit(task.requestId, "progress", "still finishing tool"); assert.equal((await coordinator.sync("cancel")).state, "blocked");
  plugin.emit(task.requestId, "cancelled", "tool stopped"); const stopped = await coordinator.sync("cancel"); assert.equal(stopped.state, "cancelled"); assert.equal(stopped.runOpen, false);
  await coordinator.send({ expectedSelection: choice, taskId: "after-stop", objective: "new task", sessionId: "session" }); assert.equal(plugin.prompts.length, 2);
});
test("waiting for permission remains active and rework cannot bypass the pending input", async () => {
  const { coordinator, plugin } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "permission", objective: "work", sessionId: "session" })).task;
  plugin.emit(task.requestId, "waiting_input", "Approve file write in Harness"); const pending = await coordinator.sync("permission");
  assert.equal(pending.state, "blocked"); assert.equal(pending.runOpen, true); await assert.rejects(coordinator.continue({ taskId: "permission", feedback: "continue" }), /not been confirmed stopped/);
});
test("acceptance needs confirmed completion, independent evidence and real nonempty artifact paths", async () => {
  const { coordinator, plugin, dir } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "accept", objective: "write", sessionId: "session" })).task;
  await assert.rejects(coordinator.accept("accept", "done", ["checked"]), /confirmed completed/);
  plugin.emit(task.requestId, "completed", "created output"); await coordinator.sync("accept");
  await assert.rejects(coordinator.accept("accept", "done", []), /concrete evidence/);
  await assert.rejects(coordinator.accept("accept", "done", ["read output"], [path.join(dir, "missing")]), /ENOENT/);
  const output = path.join(dir, "output.md"); fs.writeFileSync(output, "verified content");
  const accepted = await coordinator.accept("accept", "reviewed", ["Read output.md and confirmed requested content"], [output]); assert.equal(accepted.state, "accepted");
  plugin.emit(task.requestId, "failed", "late failure"); assert.equal((await coordinator.sync("accept")).state, "accepted");
});
test("stale callback cannot regress a completed or accepted attempt", async () => {
  const { coordinator, plugin, store } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "race", objective: "finish", sessionId: "session" })).task;
  plugin.emit(task.requestId, "completed", "done"); await coordinator.sync("race");
  const stale = store.update(task.taskId, task.attemptId, { state: "working" }, { expectedOpen: true }); assert.equal(stale.state, "needs_review");
});

test("native zero-based first event recovers an uncertain dispatch", async () => {
  const { coordinator, plugin, store } = setup(); plugin.losePromptReply = true;
  const task = (await coordinator.send({ expectedSelection: choice, taskId: "seq-zero", objective: "recover first event", sessionId: "session" })).task;
  assert.equal(task.lastEventSeq, -1);
  plugin.emit(task.requestId, "accepted", "accepted at sequence zero");
  const recovered = await coordinator.sync("seq-zero");
  assert.equal(recovered.dispatchState, "accepted"); assert.equal(recovered.lastEventSeq, 0); assert.equal(recovered.state, "working");
  assert.equal(store.events(task.attemptId)[0]?.seq, 0);
});

test("a completed turn without an assistant result cannot accept a user prompt as report", async () => {
  const { coordinator, plugin } = setup();
  const task = (await coordinator.send({ expectedSelection: choice, taskId: "no-result", objective: "create output", sessionId: "session" })).task;
  plugin.emit(task.requestId, "progress", "user task text, not a result");
  plugin.emit(task.requestId, "completed");
  const completed = await coordinator.sync("no-result"); assert.equal(completed.report, ""); assert.equal(completed.state, "needs_review");
  await assert.rejects(coordinator.accept("no-result", "done", ["claimed verified"]), /no result text or artifact evidence/);
});

test("explicit pre-admission rejection releases its reservation; admission-unknown remains locked", async () => {
  const { coordinator, plugin } = setup();
  plugin.prompt = async () => { throw new DeepSeekRpcError("bridge/session-busy", "another turn won the admission race", true); };
  const rejected = await coordinator.send({ expectedSelection: choice, taskId: "rejected", objective: "work", sessionId: "session" });
  assert.equal(rejected.task.runOpen, false); assert.equal(rejected.task.dispatchState, "rejected"); assert.equal(rejected.task.state, "failed");
  plugin.prompt = async () => { throw new DeepSeekRpcError("bridge/admission-unknown", "native call may have submitted"); };
  const unknown = await coordinator.send({ expectedSelection: choice, taskId: "unknown", objective: "work", sessionId: "session" });
  assert.equal(unknown.task.runOpen, true); assert.equal(unknown.task.dispatchState, "uncertain");
  await assert.rejects(coordinator.send({ expectedSelection: choice, taskId: "overlap", objective: "work", sessionId: "session" }), /active task unknown/);
});
test("a real assistant report declaring blocked is not eligible for acceptance", async () => {
  const { coordinator, plugin } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "declared-blocked", objective: "work", sessionId: "session" })).task;
  plugin.emit(task.requestId, "completed", "TASK_STATUS: blocked\nREMAINING_PROBLEMS: missing input");
  const result = await coordinator.sync(task.taskId); assert.equal(result.state, "blocked"); assert.equal(result.runOpen, false);
  await assert.rejects(coordinator.accept(task.taskId, "done", ["checked"]), /confirmed completed/);
});

test("identity or not-found errors after native admission never release an uncertain run", async () => {
  const { coordinator, plugin } = setup();
  plugin.prompt = async () => { throw new DeepSeekRpcError("bridge/session-identity-mismatch", "second inspect failed after admission"); };
  const result = await coordinator.send({ expectedSelection: choice, taskId: "post-admission", objective: "work", sessionId: "session" });
  assert.equal(result.task.runOpen, true); assert.equal(result.task.dispatchState, "uncertain");
});

test("disconnect then empty successful page clears only a transport blocker and wait remains bounded", async () => {
  const { coordinator, plugin } = setup();
  await coordinator.send({ expectedSelection: choice, taskId: "transport-recovery", objective: "long tool", sessionId: "session" });
  plugin.disconnect = true; const disconnected = await coordinator.sync("transport-recovery");
  assert.equal(disconnected.blockingKind, "transport"); assert.match(disconnected.syncError!, /socket offline/);
  plugin.disconnect = false; const recovered = await coordinator.sync("transport-recovery");
  assert.equal(recovered.state, "working"); assert.equal(recovered.blockingReason, undefined); assert.equal(recovered.syncError, undefined);
  const started = Date.now(); const waited = await coordinator.wait("transport-recovery", 0.04);
  assert.equal(waited.task.state, "working"); assert.ok(Date.now() - started >= 20); assert.ok(Date.now() - started < 1000);
});
test("transport recovery preserves permission and cancellation blockers on empty event pages", async () => {
  const { coordinator, plugin } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "preserve-blocker", objective: "needs input", sessionId: "session" })).task;
  plugin.emit(task.requestId, "waiting_input", "Approve in App"); await coordinator.sync(task.taskId);
  plugin.disconnect = true; const lost = await coordinator.sync(task.taskId); assert.equal(lost.blockingKind, "waiting_input"); assert.equal(lost.blockingReason, "Approve in App");
  plugin.disconnect = false; const connected = await coordinator.sync(task.taskId); assert.equal(connected.state, "blocked"); assert.equal(connected.blockingKind, "waiting_input");
  await coordinator.cancel(task.taskId); plugin.disconnect = true; await coordinator.sync(task.taskId); plugin.disconnect = false;
  const cancelled = await coordinator.sync(task.taskId); assert.equal(cancelled.blockingKind, "cancel_requested"); assert.equal(cancelled.runOpen, true);
});
test("oversized event pages shrink adaptively, persist the safe size and recover every event without redispatch", async () => {
  const { coordinator, plugin, store } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "large-page", objective: "large output", sessionId: "session" })).task;
  for (let i = 0; i < 7; i++) plugin.emit(task.requestId, "progress", `tool progress ${i}`); plugin.emit(task.requestId, "completed", "actual result");
  const originalEvents = plugin.events.bind(plugin); const limits: number[] = [];
  plugin.events = async (input) => { limits.push(input.limit); if (input.limit > 3) throw new DeepSeekRpcError("bridge/response-too-large", "Use smaller event page limit"); return originalEvents(input); };
  let synced = await coordinator.sync(task.taskId); assert.equal(synced.eventPageLimit, 3); assert.deepEqual(limits, [100, 50, 25, 12, 6, 3]);
  synced = await coordinator.sync(task.taskId); synced = await coordinator.sync(task.taskId);
  assert.equal(synced.state, "needs_review"); assert.equal(synced.lastEventSeq, 7); assert.equal(store.events(task.attemptId).length, 8); assert.equal(plugin.prompts.length, 1);
  assert.deepEqual(limits.slice(6), [3, 3]);
});
test("a single oversized event remains explicitly blocked at page size one without releasing ownership", async () => {
  const { coordinator, plugin } = setup(); const task = (await coordinator.send({ expectedSelection: choice, taskId: "huge-event", objective: "huge single output", sessionId: "session" })).task;
  const limits: number[] = []; plugin.events = async (input) => { limits.push(input.limit); throw new DeepSeekRpcError("bridge/response-too-large", "too large"); };
  const blocked = await coordinator.sync(task.taskId); assert.equal(blocked.state, "blocked"); assert.equal(blocked.runOpen, true); assert.equal(blocked.eventPageLimit, 1); assert.match(blocked.blockingReason!, /One persisted Harness event/);
  limits.length = 0; await coordinator.sync(task.taskId); assert.deepEqual(limits, [1]); assert.equal(plugin.prompts.length, 1);
});
test("pre-admission marker is required before an RPC rejection can release the session lock", async () => {
  const { coordinator, plugin } = setup(); plugin.prompt = async () => { throw new DeepSeekRpcError("bridge/session-busy", "unmarked rejection"); };
  const task = (await coordinator.send({ expectedSelection: choice, taskId: "unmarked", objective: "work", sessionId: "session" })).task;
  assert.equal(task.runOpen, true); assert.equal(task.dispatchState, "uncertain");
});

test("routine progress cannot clear a pending input or cancellation; a new native step resumes input", async () => {
  const { coordinator, plugin } = setup();
  const task = (await coordinator.send({ expectedSelection: choice, taskId: "input-progress", objective: "work", sessionId: "session" })).task;
  plugin.emit(task.requestId, "waiting_input", "Answer the pending Harness question");
  plugin.emit(task.requestId, "progress", "Unrelated tool telemetry");
  const waiting = await coordinator.sync(task.taskId);
  assert.equal(waiting.state, "blocked"); assert.equal(waiting.blockingKind, "waiting_input");
  assert.equal(waiting.blockingReason, "Answer the pending Harness question");
  plugin.log.push({ seq: plugin.log.length, requestId: task.requestId, turnId: task.turnId, type: "progress", rawType: "step/start" });
  assert.equal((await coordinator.sync(task.taskId)).state, "working");
  await coordinator.cancel(task.taskId);
  plugin.emit(task.requestId, "waiting_input", "A question was logged while stopping");
  const stopping = await coordinator.sync(task.taskId);
  assert.equal(stopping.blockingKind, "cancel_requested"); assert.equal(stopping.runOpen, true);
});

test("rework can explicitly replace obsolete acceptance checks while retaining original scope and history", async () => {
  const { dir, coordinator, plugin, store } = setup();
  const versionOne = commandSpec(dir, { args: ["-p", "'version must be 1'"] }), versionTwo = commandSpec(dir, { args: ["-p", "'version must be 2'"] });
  const first = (await coordinator.send({ expectedSelection: choice, taskId: "revised-checks", objective: "create version one", sessionId: "session", constraints: ["Only output.json"], acceptanceCommands: [versionOne] })).task;
  plugin.emit(first.requestId, "completed", "version one ready"); await coordinator.sync(first.taskId);
  const next = (await coordinator.continue({ taskId: first.taskId, feedback: "Change version to 2", acceptanceCommands: [versionTwo], acceptanceMode: "replace" })).task;
  assert.deepEqual(next.acceptanceCommands, [versionTwo]);
  assert.deepEqual(next.constraints, ["Only output.json"]); assert.equal(next.sessionId, first.sessionId);
  assert.doesNotMatch(plugin.prompts[1]!.text, /version must be 1/);
  assert.deepEqual(store.attempts(first.taskId)[0]?.acceptanceCommands, [versionOne]);
});

test("empty replacement checks reject before reserving a new attempt", async () => {
  const { coordinator, plugin, store } = setup();
  const task = (await coordinator.send({ expectedSelection: choice, taskId: "empty-checks", objective: "work", sessionId: "session" })).task;
  plugin.emit(task.requestId, "completed", "done"); await coordinator.sync(task.taskId);
  await assert.rejects(coordinator.continue({ taskId: task.taskId, feedback: "update", acceptanceMode: "replace", acceptanceCommands: [] }), /nonempty complete revised list/);
  assert.equal(plugin.prompts.length, 1); assert.equal(store.get(task.taskId)?.attempt, 1);
});

const input = { taskId: "model-test", sessionId: "session", objective: "check", expectedSelection: choice };

test("missing or unavailable choices, bad checks and unavailable sessions never prepare a model", async () => {
  const { plugin, store, coordinator } = setup();
  plugin.selected = null;
  await assert.rejects(coordinator.send({ ...input, expectedSelection: undefined }), /MODEL_REQUIRED/);
  for (const change of [{ providerId: "wrong" }, { modelId: "missing" }, { reasoningEffort: null }, { reasoningEffort: "other" }]) {
    await assert.rejects(coordinator.send({ ...input, expectedSelection: { ...choice, ...change } }), /MODEL_UNVERIFIED/);
  }
  await assert.rejects(coordinator.send({ ...input, acceptanceCommands: ["plain text"] }), /COMMAND_SPEC_REQUIRED/);
  const idle = await plugin.session(input);
  for (const change of [{ running: true }, { busy: true }, { attached: false }, { sessionId: "other" }]) {
    plugin.session = async () => ({ ...idle, ...change });
    await assert.rejects(coordinator.send(input), /busy, detached or changed/);
  }
  assert.equal(plugin.prompts.length, 0);
  assert.equal(plugin.selections, 0);
  assert.equal(store.list().length, 0);
});

test("a catalog without reasoning options needs explicit null, and duplicate sends cannot rebind", async () => {
  const { coordinator, plugin } = setup();
  plugin.selected = null;
  plugin.models = async () => ({ models: [{ ...choice, reasoningEfforts: [], credits: null }], pricingVerified: false });
  const sent = await coordinator.send({ ...input, expectedSelection: { ...choice, reasoningEffort: null } });
  assert.equal(sent.ok, true);
  assert.equal(plugin.prompts[0]?.expectedSelection?.reasoningEffort, null);
  assert.equal((await coordinator.send(input)).ok, false);
  assert.equal((await coordinator.send({ ...input, expectedSelection: undefined })).created, false);
  assert.equal(plugin.prompts.length, 1);
});

test("a concurrent model change between preflight and preparation is never overwritten", async () => {
  const { plugin, coordinator } = setup();
  const read = plugin.session.bind(plugin);
  plugin.session = async arg => {
    const result = await read(arg);
    plugin.selected = { ...choice, reasoningEffort: "low" };
    return result;
  };
  const result = await coordinator.send(input);
  assert.match(result.task.blockingReason!, /MODEL_BINDING_CHANGED/);
  assert.equal(plugin.selections, 0);
  assert.equal(plugin.prompts.length, 0);
});

test("reserve before preparation, and never prompt after stale readback or cancellation", async () => {
  for (const cancel of [false, true]) {
    const { plugin, store, coordinator } = setup();
    plugin.selected = null;
    const select = plugin.selectModel.bind(plugin);
    plugin.selectModel = async request => {
      const current = store.get(input.taskId)!;
      assert.equal(current.dispatchState, "reserved");
      assert.deepEqual(current.expectedSelection, choice);
      const response = await select(request);
      if (cancel) await coordinator.cancel(input.taskId);
      else plugin.selected = { ...choice, reasoningEffort: "low" };
      return response;
    };
    const r = await coordinator.send(input);
    assert.equal(plugin.selections, 1);
    assert.equal(r.ok, false);
    assert.equal(r.task.runOpen, false);
    assert.equal(r.task.dispatchState, "rejected");
    assert.equal(plugin.prompts.length, 0);
  }
});

test("rework after restart preserves the binding and cannot silently switch a drifted session", async () => {
  const { plugin, file, coordinator, store } = setup();
  const first = (await coordinator.send(input)).task;
  plugin.emit(first.requestId, "completed", "done");
  await coordinator.sync(first.taskId);
  const reopened = new DeepSeekStore(file); cleanups.push(() => reopened.close());
  const other = new DeepSeekCoordinator(reopened, plugin);
  const feedback = { taskId: input.taskId, feedback: "revise" };
  plugin.selected = { ...choice, reasoningEffort: "low" };
  await assert.rejects(other.continue(feedback), /MODEL_BINDING_CHANGED/);
  await assert.rejects(other.continue({ ...feedback, expectedSelection: plugin.selected }), /MODEL_BINDING_CHANGED/);
  assert.equal(plugin.selections, 0);
  assert.equal(store.attempts(first.taskId).length, 1);
  plugin.selected = choice;
  const next = (await other.continue(feedback)).task;
  assert.equal(next.modelEvidence, undefined);
  assert.deepEqual(plugin.prompts.map(p => p.expectedSelection), [choice, choice]);
  assert.deepEqual(store.attempts(first.taskId).map(a => a.expectedSelection), [choice, choice]);
});

test("a stopped legacy task remains readable and requires an explicit first binding before rework", async () => {
  const { coordinator, store, plugin } = setup();
  const now = new Date().toISOString();
  store.reserve({ taskId: input.taskId, hostId: "host", sessionId: input.sessionId, objective: "old", acceptanceCommands: [], constraints: [],
    attemptId: "old", requestId: "old", attempt: 1, state: "failed", dispatchState: "rejected", runOpen: false,
    artifacts: [], evidence: [], createdAt: now, updatedAt: now, deadlineAt: now, lastEventSeq: -1 });
  const feedback = { taskId: input.taskId, feedback: "retry" };
  await assert.rejects(coordinator.continue(feedback), /MODEL_REQUIRED/);
  assert.equal(store.attempts(input.taskId).length, 1);
  plugin.selected = null;
  const rework = await coordinator.continue({ ...feedback, expectedSelection: choice });
  assert.equal(rework.task.attempt, 2);
  assert.equal(plugin.selections, 1);
  assert.deepEqual(store.attempts(input.taskId).map(a => a.expectedSelection), [undefined, choice]);
});

test("missing or foreign model evidence and drift across pages block acceptance", async () => {
  for (const mode of ["missing", "foreign", "drift"]) {
    const { plugin, coordinator } = setup();
    const first = (await coordinator.send(input)).task;
    plugin.anchor = mode === "drift";
    if (mode === "foreign") {
      const events = plugin.events.bind(plugin);
      plugin.events = async req => ({ ...await events(req), modelEvidence: { ...choice, headerSeq: 0, sessionId: req.sessionId, requestId: "foreign" } });
    }
    plugin.emit(first.requestId, "started");
    await coordinator.sync(first.taskId);
    if (mode === "drift") {
      for (const effort of ["low", "max"]) {
        plugin.emit(first.requestId, "progress");
        Object.assign(plugin.log.at(-1)!, { rawType: "request/header", data: { header: { config: {
          provider: choice.providerId, model: choice.modelId, reasoningEffort: effort
        } } } });
        await coordinator.sync(first.taskId);
      }
    }
    plugin.emit(first.requestId, "completed", "work done");
    const task = await coordinator.sync(first.taskId);
    assert.equal(task.state, "blocked");
    assert.equal(task.blockingKind, "model");
    assert.equal(task.runOpen, false);
    await assert.rejects(coordinator.accept(first.taskId, "reviewed", ["verified"]), /confirmed completed/);
  }
});
