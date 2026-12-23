import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopTimeout } from '../dispatch.mjs';
import { treeLabel, filePatches, worktreeDetailPath } from '../worktrees.mjs';

test('MCP dot identifiers survive browser URL normalization and remain distinct from literal escapes', () => {
    const route = '/workbench/v1/panel/worktrees';
    for (const id of ['.', '..']) {
        const url = new URL(worktreeDetailPath(id), 'http://127.0.0.1');
        assert.equal(url.pathname, route);
        assert.equal(url.searchParams.get('taskId'), id);
    }
    assert.equal(worktreeDetailPath('%2E'), route + '/%252E');
    assert.equal(worktreeDetailPath('a/b'), route + '/a%2Fb');
});

test('allow both pipe calls and the five minute native confirmation without extending ordinary reads', () => {
    for (const action of ['dispatch', 'control', 'isolate', 'worktree'])
        assert.ok(desktopTimeout(action) > 300000 + 2 * 90000, action);
    for (const action of ['status', 'control_status', 'preview', 'control_preview', 'recommend'])
        assert.equal(desktopTimeout(action), 95000, action);
});

test('receipt wins over accepted task and unknown outcomes never imply a retry', () => {
    const row = { stage: 'open', taskState: 'accepted' };
    assert.equal(treeLabel(row), '已验收，待采纳');
    assert.equal(treeLabel({ ...row, canAdopt: false }), '采纳受阻');
    assert.equal(treeLabel({ ...row, stage: 'cleanup', decision: 'adopt' }), '已采纳，待清理');
    assert.equal(treeLabel({ ...row, stage: 'closed', receipt: { decision: 'discard' } }), '已放弃，已清理');
    assert.equal(treeLabel({ ...row, taskState: null }), '尚未派工');
    for (const stage of ['creating', 'resolving']) assert.match(treeLabel({ ...row, stage }), /待核对/);
});

test('match file patches using Git order and preserve the entire patch on ambiguous boundaries', () => {
    const first = 'diff --git a/z b/z\n+<script>diff --git a/b b/b</script>\n';
    const last = 'diff --git a/a b/a\n+diff --git a/z b/z\n';
    const row = { diff: first + last, diffFiles: ['z', 'a'], changes: [{ file: 'a' }, { file: 'z' }] };
    assert.equal(filePatches(row).get('z'), first);
    assert.equal(filePatches(row).get('a'), last);
    assert.equal(filePatches({ ...row, diffFiles: ['a', 'a'] }).size, 0);
    assert.equal(filePatches({ ...row, diff: 'unknown header\n' + row.diff }).size, 0);
});
