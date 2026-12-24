import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopTimeout } from '../dispatch.mjs';
import { treeLabel, filePatches, worktreeDetailPath, mountWorktrees } from '../worktrees.mjs';
import { installMiniDom } from './support/mini-dom.mjs';

async function openTree(overrides = {}, writable = true, response = Error('lost reply')) {
    const {body, document} = installMiniDom();
    const h = (tag, attrs, ...children) => {
        const node = document.createElement(tag);
        for (const [key,value] of Object.entries(attrs)) {
            if (key === 'onclick') node.addEventListener('click',value);
            else node.setAttribute(key,value);
        }
        node.append(...children.flat(Infinity).filter(value=>value !== false && value != null));
        return node;
    };
    const pane = h('div', {class:'list-pane'});
    pane.prepend = child => pane.children.unshift(child);
    body.append(pane, h('span',{id:'attention-count'}));
    const taskId = 'worktree-1', previewId = 'a'.repeat(64), writes = [];
    const row = { taskId, stage:'open', source:'C:/source', workspace:'C:/tree', taskState:'accepted', previewId,
        diff:'diff', changes:[{file:'src/value.txt',kind:'added'}], canAdopt:false, canDiscard:true,
        conflicts:['src/value.txt'], adoptionBlocker:'WORKTREE_CONFLICT', ...overrides };
    const api = {kind:'live', read:async path => ({ok:true,value:path.endsWith(taskId) ? row : {items:[row]}})};
    const trees = mountWorktrees({h,source:()=>api,attentionIds:()=>[],canWrite:()=>writable,request:async (action,params)=>{
        writes.push({action,params});
        if (typeof response === 'function') return response(row, params);
        throw response;
    }});
    const tick = () => new Promise(resolve=>setImmediate(resolve));
    const id = name => document.getElementById('tree-' + name);
    const refresh = async () => { id('refresh').click(); await tick(); };
    const dialog = body.querySelector('dialog');
    dialog.showModal = () => {dialog.open = true;};
    dialog.close = () => {dialog.open = false;dialog.dispatch('close');};
    trees.attachTask(pane,taskId);
    pane.querySelector('.tree-task').click();
    await tick();
    return {dialog,id,row,writes,tick,refresh,taskId,previewId,api};
}

test('U5 conflicting, interrupted and occupied worktrees expose only the original decision or its cleanup', async () => {
    const {dialog,id,row,writes,tick,refresh,taskId,previewId} = await openTree();
    assert.match(dialog.textContent, /隔离修改暂不能采纳.*不能强制覆盖.*src\/value.txt/);
    assert.equal(id('adopt'), null);
    Object.assign(row, {stage:'resolving',conflicts:[],adoptionBlocker:null,canAdopt:true});
    await refresh();
    assert.match(dialog.textContent, /操作结果尚未确认.*不要重复写回/);
    assert.equal(id('adopt'),null);
    row.stage = 'open';
    await refresh();
    assert.equal(writes.length, 0);
    id('adopt').click();
    await tick();
    await refresh();
    assert.equal(id('adopt'),null, 'a manual refresh without a receipt is not a new write grant');
    assert.equal(id('discard'),null);
    assert.doesNotMatch(dialog.textContent, /尚未写回原项目/);
    row.stage = 'cleanup';
    row.receipt = {taskId,previewId,decision:'adopt',cleanupPending:true,cleanupCode:'EBUSY',
        resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']};
    await refresh();
    assert.match(dialog.textContent,/隔离目录仍被占用.*已写回原项目.*不会再次应用补丁/);
    assert.equal(id('adopt'),null);
    assert.equal(id('discard'),null);
    id('cleanup').click();
    await tick();
    assert.deepEqual(writes.map(w=>w.params),[{taskId,action:'adopt',previewId},{taskId,action:'cleanup',previewId}]);
    row.receipt.taskId = 'wrong-task';
    await refresh();
    assert.equal(id('cleanup'),null);
    assert.match(dialog.textContent,/操作结果尚未确认/);
});

test('U10 waiting for independent cross-review retains the patch on close in desktop and read-only views', async () => {
    for (const writable of [true,false]) {
        const {dialog,id,writes} = await openTree({conflicts:[],crossReview:true,
            adoptionBlocker:'WORKTREE_CROSS_REVIEW_REQUIRED'},writable);
        assert.equal(dialog.querySelector('.tree-label').textContent,'已验收，等待交叉审查');
        assert.match(dialog.textContent,/另一执行器.*独立.*只读交叉审查.*当前不能采纳.*关闭窗口可保留隔离修改.*src\/value.txt/);
        assert.equal(id('adopt'),null);
        assert.equal(Boolean(id('discard')),writable);
        id('close').click();
        assert.equal(dialog.open,false);
        assert.deepEqual(writes,[]);
    }
});

test('U10 distinguishes stale evidence and unresolved findings without granting adoption or masking a receipt', async () => {
    const {dialog,id,row,writes,refresh,taskId,previewId} = await openTree({conflicts:[],adoptionBlocker:'WORKTREE_CROSS_REVIEW_STALE'});
    assert.match(dialog.textContent,/交叉审查已失效.*当前补丁重新审查.*当前不能采纳/);
    assert.equal(id('adopt'),null);
    Object.assign(row,{canAdopt:true,adoptionBlocker:'WORKTREE_CROSS_REVIEW_BLOCKED'});
    await refresh();
    assert.match(dialog.textContent,/待裁决的意见.*尚未修复的阻断问题.*当前不能采纳/);
    assert.equal(id('adopt'),null);
    Object.assign(row,{stage:'closed',receipt:{taskId,previewId,decision:'discard',cleanupPending:false,
        resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']}});
    await refresh();
    assert.match(dialog.textContent,/已放弃，已清理/);
    assert.doesNotMatch(dialog.textContent,/交叉审查|关闭窗口可保留/);
    assert.deepEqual(writes,[]);
});

test('U10 the optional cross-review flag leaves ordinary worktrees and other current blockers unchanged', async () => {
    assert.equal(treeLabel({stage:'open',taskState:'accepted',crossReview:true}),'已验收，等待交叉审查');
    const {dialog,id,row,writes,refresh} = await openTree({conflicts:[],adoptionBlocker:null,canAdopt:true});
    assert.ok(id('adopt'));
    assert.doesNotMatch(dialog.textContent,/交叉审查/);
    Object.assign(row,{crossReview:true,canAdopt:false});
    await refresh();
    assert.match(dialog.textContent,/等待交叉审查/);
    assert.equal(id('adopt'),null);
    row.adoptionBlocker='WORKTREE_REVIEW_STALE';
    await refresh();
    assert.match(dialog.textContent,/文件或审查证据已变化/);
    assert.doesNotMatch(dialog.textContent,/交叉审查/);
    assert.equal(treeLabel({...row,taskState:'working'}),'执行中');
    assert.deepEqual(writes,[]);
});

const reviewStatus = {state:'ready',reviews:2,confirmed:1,dismissed:3,unresolved:0,confirmedBlocking:0,
    proofDigest:'d'.repeat(64),adoptionAuthorized:false};

test('U10 detailed cross-review states give counts and next steps without triggering a decision', async () => {
    const {dialog,row,id,writes,refresh} = await openTree({crossReview:true,conflicts:[],
        adoptionBlocker:'WORKTREE_CROSS_REVIEW_REQUIRED'});
    for (const [state,fields,label,step] of [
        ['missing',{reviews:0,confirmed:0,dismissed:0},/尚未交叉审查/,/另一执行器的只读审查/],
        ['pending',{},/等待报告验收或裁决/,/独立验收报告后逐项复现/],
        ['stale',{},/证据无法核验/,/原报告、审查材料和当前差异/],
        ['unresolved',{unresolved:4},/审查意见待核实/,/复现待核实的问题/],
        ['blocked',{confirmedBlocking:1},/已证实阻断问题/,/修复草稿.*新工作树.*重新审查/],
        ['ready',{proofDigest:reviewStatus.proofDigest},/交叉审查已完成裁决/,/单独决定是否采纳.*不授权写回/],
    ]) {
        row.reviewStatus = {...reviewStatus,proofDigest:undefined,state,...fields};
        await refresh();
        const detail = dialog.querySelector('.tree-review-status');
        if (state === 'stale') assert.doesNotMatch(detail.textContent,/采信 0 项|审查 \d+ 次/);
        assert.match(dialog.querySelector('.tree-label').textContent,label);
        assert.match(detail.textContent,step);
        assert.match(detail.textContent,/当前不能采纳/);
        assert.doesNotMatch(dialog.textContent,/还需由另一执行器|已采纳|undefined/);
        if (state === 'blocked') assert.match(detail.textContent,/审查 2 次.*采信 1 项.*其中阻断 1 项.*驳回 3 项.*待核实 0 项/);
        if (state === 'unresolved') assert.match(detail.textContent,/待核实 4 项/);
        assert.equal(id('adopt'),null);
        assert.ok(id('discard'));
    }
    assert.deepEqual(writes,[]);
});

test('U10 ready remains read-only until the gateway allows adoption and never replaces a blocker or receipt', async () => {
    const options = {crossReview:true,conflicts:[],adoptionBlocker:null,reviewStatus};
    const {dialog,row,id,writes,refresh,taskId,previewId} = await openTree(options);
    assert.ok(dialog.querySelector('.tree-review-status').textContent.includes(reviewStatus.proofDigest));
    assert.doesNotMatch(dialog.textContent,/等待交叉审查|已采纳/);
    assert.equal(id('adopt'),null);
    row.canAdopt = true;
    await refresh();
    assert.ok(id('adopt'));
    assert.doesNotMatch(dialog.textContent,/当前不能采纳|已采纳/);
    row.adoptionBlocker = 'WORKTREE_REVIEW_STALE';
    await refresh();
    assert.match(dialog.textContent,/文件或审查证据已变化/);
    assert.equal(id('adopt'),null);
    Object.assign(row,{stage:'closed',receipt:{taskId,previewId,decision:'discard',cleanupPending:false,
        resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']}});
    await refresh();
    assert.match(dialog.textContent,/已放弃，已清理/);
    assert.equal(dialog.querySelector('.tree-review-status'),null);
    assert.deepEqual(writes,[]);
    const reader = await openTree({...options,canAdopt:true},false);
    assert.match(reader.dialog.textContent,/交叉审查已完成裁决/);
    assert.equal(reader.id('adopt'),null);
    assert.equal(reader.id('discard'),null);
});

test('U10 malformed or outstanding review cannot accidentally enable adoption', async () => {
    const {dialog,row,id,writes,refresh} = await openTree({crossReview:true,conflicts:[],adoptionBlocker:null,canAdopt:true});
    assert.equal(id('adopt'),null);
    for (const change of [{state:'pending'},{state:'blocked',confirmedBlocking:1},{state:'unknown'},
        {adoptionAuthorized:true},{proofDigest:undefined},{proofDigest:'<unverified>'},{dismissed:-1},{unresolved:1},{reviews:0}]) {
        row.reviewStatus = {...reviewStatus,...change};
        await refresh();
        assert.equal(id('adopt'),null);
        assert.doesNotMatch(dialog.textContent,/已完成裁决|<unverified>|已采纳/);
    }
    assert.deepEqual(writes,[]);
});

const comparison = {groupId:'2384ca17-2da3-44ae-b93e-84e2f6a94dfd',slot:'B',groupDigest:'b'.repeat(64)};

test('U11.2 side by side evidence distinguishes failure, missing measurements and incompatible tests', async () => {
    const shell = {closed:true,rework:0,requirements:[{checkId:'equal',status:'unknown'}],
        changes:{count:1,files:['src/value.txt'],fromReceipt:false},limitations:['无可核实金额。']};
    const report = {...comparison, costComparable:false, candidates:[
        {...shell,slot:'A',state:'cancelled',taskId:'left',seconds:22,cost:null},
        {...shell,slot:'B',state:'accepted',taskId:'worktree-1',seconds:null,cost:{amount:0,unit:'credits'},
            requirements:[{checkId:'equal',status:'passed'}]},
    ],checks:[{checkId:'cutoff',comparable:false,reason:'检查脚本不同。',
        a:{status:'failed',passed:3,total:4}, b:{status:'passed',passed:null,total:null}}]};
    const {dialog,id,writes,refresh,row} = await openTree({comparison,comparisonEvidence:report,
        adoptionBlocker:'WORKTREE_COMPARISON_REQUIRED'},false);
    const text = dialog.querySelector('.candidate-report').textContent;
    assert.match(text,/候选 A.*候选 B.*已取消.*已验收/);
    assert.match(text,/独立审查 · equal未核实通过.*失败 · 3\/4 项通过.*通过/);
    assert.match(text,/22 秒未知.*返工0 次0 次.*实测费用未知0 积分/);
    assert.match(text,/cutoff 无法比较。检查脚本不同/);
    assert.equal(text.split('无可核实金额。').length,2);
    assert.doesNotMatch(text,/null|undefined|0\/0/);
    assert.equal(id('adopt'),null);
    row.comparisonEvidence = {...report,groupDigest:'0'.repeat(64)};
    await refresh();
    assert.match(dialog.textContent,/无法核对两份候选/);
    assert.doesNotMatch(dialog.textContent,/3\/4 项通过/);
    assert.deepEqual(writes,[]);
});

test('U11 a candidate with a checkout mismatch is only available for explicit discard', async () => {
    const {dialog,id,writes} = await openTree({comparison,conflicts:[],taskState:null,changes:[],
        draftIssue:'WORKTREE_STALE',adoptionBlocker:'WORKTREE_STALE',canDiscard:true,canAdopt:false},true);
    assert.match(dialog.textContent,/基线或检查输入不一致.*不能派工/);
    assert.equal(id('adopt'),null);
    assert.ok(id('discard'));
    assert.deepEqual(writes,[]);
});

test('U11 the list and detail identify the group and candidate without offering individual adoption', async () => {
    for (const writable of [true,false]) {
        const {dialog,id,row,writes,tick,refresh} = await openTree({comparison,conflicts:[],
            adoptionBlocker:'WORKTREE_COMPARISON_REQUIRED'},writable);
        assert.equal(dialog.querySelector('.tree-label').textContent,'已验收，不能单独采纳');
        assert.ok(dialog.textContent.includes(comparison.groupId));
        assert.ok(dialog.textContent.includes(comparison.groupDigest));
        assert.match(dialog.textContent,/候选 B.*不能单独采纳.*最新组预览.*src\/value.txt/);
        assert.equal(id('adopt'),null);
        assert.equal(Boolean(id('discard')),writable);
        Object.assign(row,{canAdopt:true,adoptionBlocker:null});
        await refresh();
        assert.equal(id('adopt'),null);
        dialog.querySelector('button').click();
        await tick();
        const item = dialog.querySelector('.tree-row');
        assert.ok(item.textContent.includes('候选 B · 比较组 ' + comparison.groupId + ' · ' + row.taskId));
        assert.doesNotMatch(item.textContent,/待采纳/);
        assert.deepEqual(writes,[]);
    }
});

test('U11 a peer refusal explains cleanup order and keeps the candidate identity on the final receipt', async () => {
    const candidate = {...comparison,slot:'A'};
    const {dialog,id,row,tick,refresh,writes,taskId,previewId} = await openTree({comparison:candidate,
        conflicts:[],adoptionBlocker:'WORKTREE_COMPARISON_REQUIRED'},true,{code:'COMPARISON_PEER'});
    id('discard').click();
    row.adoptionBlocker = 'COMPARISON_PEER';
    await tick();
    assert.match(dialog.textContent,/请先处理同组的候选 B.*清理完成/);
    assert.equal(dialog.textContent.match(/请先处理同组的候选 B/g).length,1);
    assert.doesNotMatch(dialog.textContent,/操作结果尚未确认|未收到确认结果/);
    await refresh();
    assert.equal(id('discard'),null);
    assert.equal(id('adopt'),null);
    assert.match(dialog.textContent,/不能单独采纳.*请先处理同组的候选 B/);
    Object.assign(row,{stage:'closed',comparison:undefined,receipt:{taskId,previewId,decision:'discard',cleanupPending:false,
        comparison:candidate,resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']}});
    await refresh();
    assert.match(dialog.textContent,/已放弃，已清理.*候选 A.*处理回执/);
    assert.ok(dialog.textContent.includes(comparison.groupDigest));
    assert.doesNotMatch(dialog.textContent,/尚未开放|请先处理/);
    assert.equal(writes.length,1);
});

const choiceId = 'c'.repeat(64);
const group = {groupId:comparison.groupId, groupDigest:comparison.groupDigest};
const decision = (choice, state = 'decided') => ({state, decisionVersion:1, request:{...group, choiceId, choice}});
function pair() {
    return {comparison, conflicts:[], adoptionBlocker:'WORKTREE_COMPARISON_REQUIRED',
        groupPreview:{...group,choiceId,decisionVersion:0,canDiscardAll:true,candidates:[
            {slot:'A',taskId:'left',canAdopt:true,blocker:null},
            {slot:'B',taskId:'worktree-1',canAdopt:true,blocker:null},
        ]}};
}

test('U11.2 only matching writable group previews offer eligible choices and a separate discard-all confirmation', async () => {
    const {dialog,id,row,refresh,writes,api} = await openTree(pair());
    for (const action of ['chooseA','chooseB','discardBoth']) assert.ok(id(action));
    assert.equal(id('adopt'), null);
    assert.equal(id('discard'), null);
    const old = id('chooseA');
    Object.assign(row.groupPreview.candidates[0], {canAdopt:false,blocker:'WORKTREE_REVIEW_REQUIRED'});
    row.groupPreview.canDiscardAll = false;
    await refresh();
    old.click();
    assert.equal(id('chooseA'), null);
    assert.equal(id('discardBoth'), null);
    assert.ok(id('chooseB'));
    assert.match(dialog.textContent,/候选 A.*独立验收/);
    for (const change of [
        {groupId:'different'}, {groupDigest:'e'.repeat(64)}, {choiceId:'invalid'}, {decisionVersion:1},
        {candidates:[{slot:'A',taskId:'left',canAdopt:true},{slot:'B',taskId:'wrong',canAdopt:true}]},
        {candidates:[row.groupPreview.candidates[1],row.groupPreview.candidates[1]]},
    ]) {
        row.groupPreview = {...pair().groupPreview,...change};
        await refresh();
        assert.match(dialog.textContent,/组预览与当前候选不匹配/);
        for (const action of ['chooseA','chooseB','discardBoth','discard','adopt']) assert.equal(id(action),null);
    }
    row.groupPreview = pair().groupPreview;
    api.kind = 'sample';
    await refresh();
    assert.match(dialog.textContent,/当前窗口只读/);
    for (const action of ['chooseA','chooseB','discardBoth','discard','adopt']) assert.equal(id(action),null);
    assert.deepEqual(writes,[]);
    const readOnly = await openTree(pair(), false);
    assert.match(readOnly.dialog.textContent,/候选 A.*候选 B.*当前窗口只读/);
    for (const action of ['chooseA','chooseB','discardBoth','discard','adopt']) assert.equal(readOnly.id(action),null);
});

test('U11.2 group writes use the open task and group choice id, with fresh independent discard for the retained tree', async () => {
    for (const [action,choice] of [['chooseA','A'],['chooseB','B'],['discardBoth','discard']]) {
        const retainedId = 'd'.repeat(64);
        const {id,writes,dialog,taskId,tick} = await openTree(pair(),true,(row,params) => {
            row.groupDecision = decision(choice);
            delete row.groupPreview;
            if (choice === 'A' && params.action === 'chooseA') {
                row.previewId = retainedId;
            } else {
                row.stage = 'closed';
                row.receipt = {taskId:row.taskId,comparison,previewId:row.previewId,decision:choice === 'B'?'adopt':'discard',
                    cleanupPending:false,files:['src/value.txt'],resolvedAt:'2026-12-23T08:00:00.000Z'};
            }
            return {taskId:row.taskId, stage:params.action === 'discard' ? 'closed' : 'decided', choice};
        });
        const control = id(action);
        control.click();
        control.click();
        await tick();
        assert.deepEqual(writes,[{action:'worktree',params:{taskId,action,previewId:choiceId}}]);
        assert.match(dialog.textContent,new RegExp('组决定' + (choice === 'discard' ? '全部放弃' : '已采纳候选 ' + choice)));
        for (const other of ['chooseA','chooseB','discardBoth','adopt']) assert.equal(id(other),null);
        if (choice === 'A') {
            assert.match(dialog.textContent,/未选中.*只移除此隔离目录/);
            id('discard').click();
            await tick();
            assert.deepEqual(writes[1],{action:'worktree',params:{taskId,action:'discard',previewId:retainedId}});
        }
        assert.equal(id('discard'), null);
    }
});

test('U11.2 an unavailable group preview cannot fall back to discarding B as a single tree', async () => {
    const {dialog,id,row,refresh,writes,taskId,previewId} = await openTree({
        comparison, comparisonUnavailable:true, conflicts:[], canDiscard:true,
        adoptionBlocker:'WORKTREE_COMPARISON_REQUIRED',
    });
    assert.match(dialog.textContent,/组预览无法核对.*保留两个目录/);
    for (const action of ['chooseA','chooseB','discardBoth','adopt','discard','cleanup']) assert.equal(id(action),null);
    Object.assign(row,{draftIssue:'COMPARISON_TERMS',taskState:null});
    await refresh();
    assert.ok(id('discard'));
    Object.assign(row,{draftIssue:undefined,taskState:'accepted',stage:'cleanup',groupDecision:decision('B'),
        receipt:{taskId,previewId,comparison,decision:'adopt',cleanupPending:true,cleanupCode:'EBUSY',
            resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']}});
    await refresh();
    assert.ok(id('cleanup'));
    assert.equal(id('discard'),null);
    assert.deepEqual(writes,[]);
});

test('U11.3 interrupted group decisions block both trees until a matching durable outcome, then only cleanup is offered', async () => {
    const {dialog,id,row,writes,taskId,previewId,refresh,tick} = await openTree(pair());
    id('chooseB').click();
    await tick();
    await refresh();
    assert.match(dialog.textContent,/比较组决定待核对.*不要重复写回/);
    assert.doesNotMatch(dialog.textContent,/尚未写回原项目/);
    assert.equal(id('chooseB'),null);
    row.groupDecision = decision('B','pending');
    row.stage = 'resolving';
    delete row.groupPreview;
    await refresh();
    for (const action of ['chooseA','chooseB','discardBoth','adopt','discard','cleanup']) assert.equal(id(action),null);
    assert.equal(writes.length,1);
    row.stage = 'cleanup';
    row.receipt = {taskId,previewId,comparison,decision:'adopt',cleanupPending:true,cleanupCode:'EBUSY',
        resolvedAt:'2026-12-23T08:00:00.000Z',files:['src/value.txt']};
    await refresh();
    assert.equal(id('cleanup'),null);
    row.groupDecision = decision('B');
    row.groupDecision.request.groupDigest = 'd'.repeat(64);
    await refresh();
    assert.equal(id('cleanup'),null);
    row.groupDecision = decision('B');
    await refresh();
    assert.match(dialog.textContent,/已采纳候选 B.*隔离目录仍被占用/);
    assert.equal(id('discard'),null);
    id('cleanup').click();
    await tick();
    assert.deepEqual(writes.map(w=>w.params),[{taskId,action:'chooseB',previewId:choiceId},{taskId,action:'cleanup',previewId}]);
    const peer = await openTree({...pair(),comparison:{...comparison,slot:'A'},stage:'resolving',
        groupDecision:decision('B','pending')});
    assert.match(peer.dialog.textContent,/比较组决定待核对/);
    for (const action of ['chooseA','chooseB','discardBoth','adopt','discard','cleanup']) assert.equal(peer.id(action),null);
});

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
