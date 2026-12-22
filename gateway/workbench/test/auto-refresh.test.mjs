import test from 'node:test';
import assert from 'node:assert/strict';
import { readRefreshPages } from '../auto-refresh.mjs';

test('more than 50 tasks: newest page appears while preserving prefix and pagination', async () => {
    const all = Array.from({length: 130}, (_, i) => ({taskId: String(i)}));
    const calls = [];
    const source = { async list(cursor) { calls.push(cursor); const start = cursor === null ? 0 : Number(cursor) + 1; return {tasks:all.slice(start,start+50), nextAfterTaskId:start+50 < all.length ? String(start+49) : null}; }, async recent() { return {tasks:all.slice(-50)}; } };
    const result = await readRefreshPages(source, 50);
    assert.deepEqual(calls, [null]);
    assert.equal(result.nextAfterTaskId, '49');
    assert.equal(result.tasks.at(-1).taskId, '129');
    assert.equal(result.tasks.length, 100);
    assert.equal(result.tailIds.length, 50);
});
test('failure leaves snapshot to caller rather than returning partial data', async () => {
    const source = { async list() { return {tasks:[], nextAfterTaskId:null}; }, async recent() { throw Error('offline'); } };
    await assert.rejects(readRefreshPages(source, 0), /offline/);
});
