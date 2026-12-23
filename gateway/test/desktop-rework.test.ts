import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AutoRework, PermissionInput, PermissionPreview } from "../src/auto-rework.js";
import { AdmissionError } from "../src/collaboration.js";
import { DesktopControlSession } from "../src/desktop-control.js";
import { DesktopReworkSession } from "../src/desktop-rework.js";
import { desktopCommandHandler } from "../scripts/workbench-desktop-commands.mjs";

const grant = { taskId: "task", attemptId: "round-1", revision: "r1", decision: "grant", permissionId: null, rounds: 2, minutes: 15 };
const revoke = { ...grant, decision: "revoke", permissionId: randomUUID(), rounds: null, minutes: null };
const action = "rework_permission";

function fixture(refuse = false) {
  let now = Date.UTC(2026, 11, 24);
  const proposals: PermissionPreview[] = [], confirmed: PermissionPreview[] = [];
  const engine = {
    async preview(input: PermissionInput) {
      const proposal = {
        ...input, permissionId: input.permissionId ?? randomUUID(), requestId: randomUUID(),
        digest: String(proposals.length + 1).padStart(64, "0"),
        title: "Task", workspace: "C:/project", sessionId: "session-1", rate: "x1.00",
        execution: { executorId: "workbuddy", connectionId: "host", providerId: "source", modelId: "model", reasoningEffort: null },
        scope: ["src/a.ts"], checks: ["test"], rounds: input.rounds ?? 1,
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 300_000).toISOString(),
        validUntil: new Date(now + (input.minutes ?? -1) * 60_000).toISOString(),
        previousId: null, bindingHash: "b".repeat(64)
      } as PermissionPreview;
      proposals.push(proposal);
      return proposal;
    },
    async confirm(proposal: PermissionPreview) {
      confirmed.push(proposal);
      if (refuse) throw new AdmissionError("QUOTE_CHANGED", "费率已变化。");
      return { state: proposal.decision === "grant" ? "active" : "revoked", permissionId: proposal.permissionId };
    }
  };
  const permissions = new DesktopReworkSession(run => run(engine as unknown as AutoRework), () => now);
  const controls = new DesktopControlSession({
    permissions, inspect: async () => { throw Error("unexpected inspect"); },
    enqueue: async () => { throw Error("unexpected enqueue"); }, receipt: () => null, forAttempt: () => []
  });
  const handle = desktopCommandHandler({}, controls);
  return { permissions, handle, proposals, confirmed, advance: (ms: number) => { now += ms; } };
}

test("U6.5 only the native permission review can issue a confirmation for the original proposal", async () => {
  const { handle, proposals, confirmed } = fixture();
  await assert.rejects(handle(action, grant), /Unsupported desktop command/);
  await assert.rejects(desktopCommandHandler({})(action + "_preview", grant), /Unsupported desktop command/);
  const ref = await handle(action + "_preview", grant);
  assert.deepEqual(Object.keys(ref).sort(), ["digest", "requestId"]);
  const original = structuredClone(proposals[0]!);
  proposals[0]!.scope.push("unexpected");
  const shown = await handle(action + "_review", ref);
  assert.deepEqual(Object.keys(shown).sort(), [
    "requestId", "digest", "confirmationId", "decision", "permissionId", "taskId", "attemptId", "revision", "title",
    "workspace", "sessionId", "execution", "rate", "scope", "checks", "rounds", "validUntil", "expiresAt"
  ].sort());
  assert.deepEqual(shown.scope, original.scope);
  shown.checks.push("unexpected");
  shown.execution.modelId = "substitute";
  assert.equal(confirmed.length, 0);
  const result = await handle(action + "_commit", { ...ref, confirmationId: shown.confirmationId });
  assert.equal(result.state, "active");
  assert.deepEqual(confirmed, [original]);
});

test("U6.5 a malformed or extended grant or revoke request never reaches the engine", async () => {
  const { permissions, proposals } = fixture();
  for (const bad of [null, [], {}, { ...grant, confirmationId: randomUUID() }, { ...grant, decision: "accept" },
    { ...grant, permissionId: randomUUID() }, { ...grant, taskId: " task" }, { ...grant, attemptId: "a\nb" },
    { ...grant, revision: "" }, { ...grant, minutes: "1" }, { ...grant, minutes: 0 }, { ...grant, minutes: 1441 },
    { ...grant, rounds: 1.1 }, { ...grant, rounds: 11 }, { ...grant, rounds: false },
    { ...revoke, permissionId: "forged" }, { ...revoke, rounds: 1 }, { ...revoke, minutes: 1 }]) {
    await assert.rejects(permissions.preview(bad), { code: "INVALID_REQUEST" });
  }
  assert.equal(proposals.length, 0);
});

test("U6.5 a forged, transplanted or altered confirmation cannot authorize a permission change", async () => {
  const { permissions, confirmed } = fixture();
  const ref = await permissions.preview(grant);
  const other = await permissions.preview(revoke);
  assert.throws(() => permissions.review({ ...ref, decision: "revoke" }), { code: "INVALID_REQUEST" });
  assert.throws(() => permissions.review({ ...ref, digest: other.digest }), { code: "DRAFT_CHANGED" });
  const { confirmationId } = permissions.review(ref);
  for (const bad of [ref, { ...ref, confirmationId: randomUUID() }, { ...other, confirmationId },
    { ...ref, digest: other.digest, confirmationId }]) {
    await assert.rejects(permissions.commit(bad), { code: "CONFIRMATION_REQUIRED" });
  }
  await assert.rejects(permissions.commit({ ...ref, confirmationId, rounds: 9 }), { code: "INVALID_REQUEST" });
  await assert.rejects(fixture().permissions.commit({ ...ref, confirmationId }), { code: "CONFIRMATION_REQUIRED" });
  assert.equal(confirmed.length, 0);
});

test("U6.5 concurrent native windows and later replays share one consumption", async () => {
  const { permissions, confirmed } = fixture();
  const ref = await permissions.preview(grant);
  const first = { ...ref, confirmationId: permissions.review(ref).confirmationId };
  const second = { ...ref, confirmationId: permissions.review(ref).confirmationId };
  const [one, two] = await Promise.allSettled([permissions.commit(first), permissions.commit(second)]);
  assert.equal(one.status, "fulfilled");
  assert.equal(two.status, "rejected");
  assert.equal(two.reason.code, "CONFIRMATION_ALREADY_USED");
  await assert.rejects(permissions.commit(first), { code: "CONFIRMATION_ALREADY_USED" });
  assert.throws(() => permissions.review(ref), { code: "DRAFT_CHANGED" });
  assert.equal(confirmed.length, 1);
});

test("U6.5 even a refused engine confirmation retires its window", async () => {
  const { permissions, confirmed } = fixture(true);
  const ref = await permissions.preview(grant);
  const commit = { ...ref, confirmationId: permissions.review(ref).confirmationId };
  await assert.rejects(permissions.commit(commit), { code: "QUOTE_CHANGED" });
  await assert.rejects(permissions.commit(commit), { code: "CONFIRMATION_ALREADY_USED" });
  assert.equal(confirmed.length, 1);
});

test("U6.5 preview expiry and the requested permission deadline both gate grant, but not a fresh revocation", async () => {
  const { permissions, confirmed, advance } = fixture();
  const short = await permissions.preview({ ...grant, minutes: 1 });
  const grantWindow = permissions.review(short);
  advance(60_000);
  await assert.rejects(permissions.commit({ ...short, confirmationId: grantWindow.confirmationId }), { code: "DRAFT_EXPIRED" });
  const expired = await permissions.preview(grant);
  advance(300_000);
  assert.throws(() => permissions.review(expired), { code: "DRAFT_EXPIRED" });
  assert.equal(confirmed.length, 0);
  const cancel = await permissions.preview(revoke);
  const result = await permissions.commit({ ...cancel, confirmationId: permissions.review(cancel).confirmationId });
  assert.equal(result.state, "revoked");
  assert.equal(result.permissionId, revoke.permissionId);
});

test("U6.5 an evicted proposal cannot be revived by an older window", async () => {
  const { permissions, confirmed } = fixture();
  const ref = await permissions.preview(grant);
  const { confirmationId } = permissions.review(ref);
  for (let i = 0; i < 16; i++) await permissions.preview(grant);
  await assert.rejects(permissions.commit({ ...ref, confirmationId }), { code: "DRAFT_CHANGED" });
  assert.equal(confirmed.length, 0);
});
