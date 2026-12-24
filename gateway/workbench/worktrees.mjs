import { formatTime } from './model.mjs';
import { recoveryGuide } from './dispatch.mjs';

const route = '/workbench/v1/panel/worktrees';
export function worktreeDetailPath(id) {
    // Browsers resolve dot-only path segments before sending the request.
    return id === '.' || id === '..' ? route + '?taskId=' + id : route + '/' + encodeURIComponent(id);
}
const kinds = { added: '新增', modified: '修改', deleted: '删除' };
const crossReviewLabels = {
    WORKTREE_CROSS_REVIEW_REQUIRED: '等待交叉审查',
    WORKTREE_CROSS_REVIEW_STALE: '交叉审查已失效',
    WORKTREE_CROSS_REVIEW_BLOCKED: '交叉审查有待解决的问题',
};
const reviewSteps = {
    missing: ['尚未交叉审查', '请为当前补丁单独确认另一执行器的只读审查。'],
    pending: ['等待报告验收或裁决', '请核对审查任务的进度，独立验收报告后逐项复现并记录裁决。'],
    stale: ['交叉审查证据无法核验', '请核对原报告、审查材料和当前差异。补丁已变化时需要重新审查。'],
    unresolved: ['审查意见待核实', '请对照需求和当前补丁复现待核实的问题，补齐证据。'],
    blocked: ['已证实阻断问题', '请保留当前补丁，核对修复草稿。修复后需在新工作树中独立验收并重新审查。'],
    ready: ['交叉审查已完成裁决', '请核对完整差异，再单独决定是否采纳。裁决本身不授权写回。'],
    invalid: ['交叉审查状态无法核验', '请刷新预览，并核对原任务的审查记录。'],
};
function reviewState(row) {
    const status = row.reviewStatus;
    if (row.crossReview !== true || status === undefined || row.receipt || row.stage !== 'open' ||
        row.taskState !== 'accepted' || row.comparison) return;
    if (!status || typeof status.state !== 'string' || !Object.hasOwn(reviewSteps, status.state) ||
        status.adoptionAuthorized !== false || (status.proofDigest !== undefined && !hash(status.proofDigest)) ||
        !['reviews','confirmed','dismissed','unresolved','confirmedBlocking'].every(key =>
            Number.isSafeInteger(status[key]) && status[key] >= 0) || status.confirmedBlocking > status.confirmed ||
        (status.state === 'ready' && (!hash(status.proofDigest) || !status.reviews || status.unresolved || status.confirmedBlocking))) return 'invalid';
    return status.state;
}
const comparisonMessages = {
    WORKTREE_COMPARISON_REQUIRED: '比较组中的候选不能单独采纳。请核对两份候选的最新组预览，关闭窗口可保留隔离修改。',
    COMPARISON_PEER: '如需放弃候选 A，请先处理同组的候选 B，待 B 清理完成后刷新预览。',
    COMPARISON_CONFLICT: '组预览或决定已变化，请刷新并核对两份候选。',
    COMPARISON_DECIDED: '该组已有决定或正在处理，请核对原回执。',
    COMPARISON_PENDING: '尚未核实组决定，请查看原回执。',
    COMPARISON_WAIT: '请先核对两份候选的停止、关闭和隔离目录状态。',
    COMPARISON_CORRUPT: '比较组记录无法核实，请保留现场并核对原决定。',
};
const groupActions = { chooseA:'A', chooseB:'B', discardBoth:'discard' };
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const groupOf = row => row.comparison ?? row.receipt?.comparison;
function matchesGroup(row, item) {
    const group = groupOf(row);
    return ['A','B'].includes(group?.slot) && typeof group.groupId === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(group.groupId) &&
        hash(group.groupDigest) && item?.groupId === group.groupId && item.groupDigest === group.groupDigest;
}
function groupOptions(row) {
    const preview = row.groupPreview, report = row.comparisonEvidence;
    if (row.stage !== 'open' || row.receipt || row.groupDecision || !matchesGroup(row, preview) ||
        preview.decisionVersion !== 0 || !hash(preview.choiceId) || typeof preview.canDiscardAll !== 'boolean' ||
        !Array.isArray(preview.candidates) || preview.candidates.length !== 2) return;
    const candidates = ['A','B'].map(slot => preview.candidates.find(c => c?.slot === slot));
    if (candidates.some(c => !c || typeof c.taskId !== 'string' || !c.taskId.trim() || typeof c.canAdopt !== 'boolean') ||
        candidates[0].taskId === candidates[1].taskId ||
        !candidates.some(c => c.slot === row.comparison.slot && c.taskId === row.taskId)) return;
    if (report && (!matchesGroup(row, report) || !Array.isArray(report.candidates) || report.candidates.length !== 2 ||
        !candidates.every(c => report.candidates.some(r => r?.slot === c.slot && r.taskId === c.taskId)))) return;
    return candidates;
}
function confirmedChoice(row) {
    const decision = row.groupDecision, request = decision?.request;
    if (decision?.state !== 'decided' || decision.decisionVersion !== 1 ||
        !matchesGroup(row, request) || !hash(request.choiceId) || !['A','B','discard'].includes(request.choice)) return;
    const chosen = request.choice === groupOf(row).slot;
    if (row.stage === 'open') {
        if (chosen || request.choice === 'discard' || row.receipt || !hash(row.previewId) || row.previewId === request.choiceId) return;
    } else if (!decided(row) || row.receipt.decision !== (chosen ? 'adopt' : 'discard')) return;
    return request.choice;
}
const blockers = {
    SOURCE_HEAD_CHANGED: '原项目分支或提交已改变，请核对基线。',
    ISOLATED_INDEX_CHANGED: '隔离目录暂存区已改变，请核对原暂存状态。',
    PATCH_CONFLICT: '补丁无法完整应用，请核对原项目的本地修改。',
    WORKTREE_REVIEW_REQUIRED: '尚无本轮通过的独立验收，请查看原任务。',
    WORKTREE_REVIEW_STALE: '文件或审查证据已变化，请重新核对审查记录。',
    WORKTREE_CROSS_REVIEW_REQUIRED: '当前补丁还需由另一执行器独立进行只读交叉审查，再由 Codex 核对审查意见。',
    WORKTREE_CROSS_REVIEW_STALE: '原交叉审查结论已失效，请针对当前补丁重新审查。',
    WORKTREE_CROSS_REVIEW_BLOCKED: '交叉审查仍有待裁决的意见或尚未修复的阻断问题，请核对原任务记录。',
    WORKTREE_NOT_DELIVERABLE: '文件超出已验收的交付范围。',
    WORKTREE_ACTIVE: '请先在原任务核对停止证据并完成验收或关闭。',
};
function adoptionBlocker(row) {
    if (row.adoptionBlocker) return row.adoptionBlocker;
    if (row.comparison) return 'WORKTREE_COMPARISON_REQUIRED';
    if (row.crossReview === true && row.taskState === 'accepted' && row.canAdopt !== true && !row.conflicts?.length)
        return 'WORKTREE_CROSS_REVIEW_REQUIRED';
}
const issues = {
    limit: '差异超过 256 KiB。',
    binary: '包含二进制文件。',
    encoding: '包含无法以 UTF-8 显示的内容。',
    incomplete: '可能包含忽略文件、二进制内容或超过 256 KiB 的差异。',
};

function decided(row) {
    const { receipt, taskId, stage } = row;
    return (stage === 'closed' || stage === 'cleanup') && receipt?.taskId === taskId &&
        ['adopt','discard'].includes(receipt.decision) && receipt.cleanupPending === (stage === 'cleanup') &&
        Array.isArray(receipt.files) && Number.isFinite(Date.parse(receipt.resolvedAt)) && /^[a-f0-9]{64}$/.test(receipt.previewId);
}
export function worktreeRecovery(row, uncertain = false) {
    const { receipt, stage } = row;
    if ((row.groupDecision && !confirmedChoice(row)) || (uncertain && groupOf(row)) ||
        (stage === 'resolving' && groupOf(row))) return {
        code:'worktree_unknown', title:'比较组决定待核对',
        known:'尚未核实比较组的完整回执。',
        missing:'组决定、原项目写回结果和两份候选的目录状态。',
        next:'刷新预览，核对组回执、原项目和两个隔离目录的文件变化。',
        blocked:'保留两个候选。不要重复写回、放弃或清理任何目录。'
    };
    if (decided(row)) {
        if (stage !== 'cleanup') return null;
        const locked = receipt.cleanupCode === 'EBUSY';
        return { code:locked ? 'cleanup_busy' : 'cleanup_pending', title:locked ? '隔离目录仍被占用' : '原决定已生效，尚待清理',
            known:(receipt.decision === 'adopt' ? '已写回原项目' : '已放弃，未写回原项目') + '。决定时间 ' + formatTime(receipt.resolvedAt) + '。',
            missing:'需确认隔离目录已释放，且没有需要保留的新增文件。',
            next:'检查目录内容，关闭占用它的终端或会话。确认后可在桌面重试清理。',
            blocked:'只清理原决定对应的目录，不会再次应用补丁。' };
    }
    if (uncertain || stage !== 'open' || receipt) return {
        code:'worktree_unknown', title:'操作结果尚未确认',
        known:stage === 'creating' ? '已记录创建隔离目录的请求。' : '已记录处理请求，未见可核对的完整回执。',
        missing:'原决定是否生效、原项目与隔离目录的实际状态。',
        next:'刷新预览，核对原任务的回执和两个目录中的文件变化。',
        blocked:'保留现场。原任务的验收状态无法证明写回结果，不要重复写回或删除目录。'
    };
    if (row.adoptionBlocker === 'WORKTREE_CONFLICT' || row.conflicts?.length) return {
        code:'adoption_blocked', title:'隔离修改暂不能采纳',
        known:'当前差异存在冲突或无法完整展示，下方列出了核对项。',
        missing:'完整、无冲突且与审查记录一致的补丁。',
        next:'保留原项目改动，逐项核对文件和 Git 基线，处理后刷新预览。',
        blocked:'不能强制覆盖文件，也不能沿用旧预览确认采纳。'
    };
    return null;
}

export function treeLabel(row) {
    const decision = row.receipt?.decision ?? row.decision;
    if (row.stage === 'closed' || row.stage === 'cleanup') {
        const label = decision === 'adopt' ? '已采纳' : decision === 'discard' ? '已放弃' : '决定待核对';
        return label + (row.stage === 'cleanup' ? '，待清理' : '，已清理');
    }
    if (row.stage !== 'open') return (row.stage === 'creating' ? '创建' : '处理') + '结果待核对';
    if (confirmedChoice(row)) return '未选中，隔离修改已保留';
    if (row.taskState === null) return '尚未派工';
    if (row.taskState === 'accepted') {
        const code = adoptionBlocker(row);
        if (Object.hasOwn(comparisonMessages, code)) return '已验收，不能单独采纳';
        const review = reviewState(row);
        if (review && (!code || Object.hasOwn(crossReviewLabels, code)) && !row.conflicts?.length)
            return '已验收，' + reviewSteps[review][0];
        if (Object.hasOwn(crossReviewLabels, code)) return '已验收，' + crossReviewLabels[code];
        return row.canAdopt === false ? '采纳受阻' : '已验收，待采纳';
    }
    return ({ queued: '排队中', working: '执行中', completed: '等待验收', needs_review: '等待验收',
        cancelled: '已取消，待处理', failed: '执行失败', blocked: '任务受阻' })[row.taskState] ?? '查看原任务';
}

export function filePatches(row) {
    if (!row.diff) return new Map();
    const sections = row.diff.split(/^diff --git /m);
    const files = row.diffFiles ?? row.changes.map(item => item.file);
    if (sections.shift() || files.length !== sections.length || new Set(files).size !== files.length) return new Map();
    const patches = new Map(files.map((file, index) => [file, 'diff --git ' + sections[index]]));
    return files.length === row.changes.length && row.changes.every(item => patches.has(item.file)) ? patches : new Map();
}

function readError(error) {
    const reason = ({
        WORKTREE_STORAGE_UNAVAILABLE: '当前任务库无法读取隔离记录，请核对网关版本和数据目录。',
        READ_CONFLICT: '读取期间记录已变化，请刷新。',
        WORKTREE_IDENTITY: '目录身份已改变，请核对两个目录，保留现场。',
        WORKTREE_LIMIT: '文件数量或大小超过检查上限，请核对隔离目录。',
        WORKTREE_PATH: '检测到链接或不安全路径，请核对隔离目录。',
        COMPARISON_CORRUPT: '比较组记录不完整或已变化，请保留两个候选并核对原任务。',
    })[error?.code];
    return reason || '读取失败，请检查网关连接和目录权限后重试。';
}

// The inbox is independent of the task cursor and task revision. Only the
// selected detail holds a patch, and it is released on close or source change.
export function mountWorktrees({ h, source, onTask, attentionIds, canWrite, request }) {
    const button = (text, onclick, attrs = {}) => h('button', { type: 'button', class: 'button', onclick, ...attrs }, text);
    const dialog = h('dialog', { class: 'tree-dialog', 'aria-labelledby': 'tree-title' });
    const inbox = button('', () => open(), { id: 'worktree-inbox', hidden: true });
    document.querySelector('.list-pane').prepend(inbox);
    document.body.append(dialog);
    let rows = [], listError = '', listRequest, detailRequest, selected, history = false, loaded = false, taskLink;
    const pending = () => rows.filter(row => row.stage !== 'closed');
    const uncertain = new Set(), uncertainGroups = new Set();
    const unresolved = row => uncertain.has(row.taskId) || uncertainGroups.has(groupOf(row)?.groupId);
    let writing = null;
    function update() {
        const items = pending();
        const badge = document.getElementById('attention-count');
        if (source().kind === 'live') {
            const count = new Set([...attentionIds(), ...items.map(row => row.taskId)]).size;
            badge.textContent = listError ? count + ' ?' : String(count);
        }
        inbox.replaceChildren(h('strong', {}, '隔离修改'), h('span', {}, listError ? '读取失败 · 重试' : loaded ? items.length + ' 项待处理' : '读取中…'));
        if (taskLink?.isConnected) {
            const row = rows.find(item => item.taskId === taskLink.dataset.id);
            taskLink.hidden = !row;
            if (row) taskLink.textContent = '隔离修改 · ' + (row.comparison ? '候选 ' + row.comparison.slot + ' · ' : '') +
                (listError ? '快照已过期' : treeLabel(row)) + (row.stage === 'closed' ? ' · 查看回执' : '');
        }
    }
    function attachTask(parent, taskId) {
        taskLink = button('', () => open(taskId), { class: 'text-button tree-task', 'data-id': taskId, hidden: true });
        parent.append(taskLink);
        update();
    }
    async function refresh() {
        const api = source();
        if (api.kind !== 'live') return;
        listRequest?.abort();
        const request = listRequest = new AbortController();
        const before = JSON.stringify([rows, listError, loaded]);
        try {
            const body = await api.read(route, request.signal);
            if (request.signal.aborted || api !== source()) return;
            const items = body.value?.items;
            if (!body.ok || !Array.isArray(items) || items.some(row => !row?.taskId || !row.source || !row.workspace || !row.stage)) throw body.error;
            rows = items;
            loaded = true;
            listError = '';
        } catch (error) {
            if (request.signal.aborted || api !== source()) return;
            listError = readError(error);
        }
        update();
        if (dialog.open && !selected && before !== JSON.stringify([rows, listError, loaded])) list();
    }
    function frame(...children) {
        const bar = h('header', { class: 'tree-bar' },
            selected && button('返回列表', () => { selected = null; detailRequest?.abort(); list(); void refresh(); }),
            h('h2', { id: 'tree-title' }, '隔离修改'),
            button(selected ? '刷新预览' : '刷新', () => selected ? detail(selected) : refresh(), { id: 'tree-refresh' }),
            button('关闭', () => dialog.close(), { id: 'tree-close' }));
        dialog.replaceChildren(bar, h('div', { class: 'tree-content' }, children));
    }
    function list() {
        const items = rows.filter(row => history === (row.stage === 'closed'));
        frame(h('div', { class: 'tree-tabs' },
            button('待处理', () => { history = false; list(); }, { 'aria-pressed': String(!history) }),
            button('已处理', () => { history = true; list(); }, { id: 'tree-history', 'aria-pressed': String(history) })),
            listError && h('p', { class: 'notice error', role: 'alert' }, listError, loaded && ' 以下保留上次快照。'),
            items.map(row => button([
                h('strong', {}, row.source), h('span', { class: 'tree-label' }, treeLabel(row)),
                h('small', {}, row.comparison && '候选 ' + row.comparison.slot + ' · 比较组 ' + row.comparison.groupId + ' · ', row.taskId),
            ], () => detail(row.taskId), { class: 'tree-row', 'data-tree-id': row.taskId })),
            !listError && !items.length && h('p', { role: 'status' }, !loaded ? '正在读取…' : history ? '尚无处理回执。' : '没有待处理的隔离修改。'));
    }
    function reviewDetail(row, state) {
        const status = row.reviewStatus;
        return h('section', {class:'tree-review-status', 'aria-label':'交叉审查进度'},
            h('h3', {}, '交叉审查'),
            state !== 'invalid' && state !== 'stale' && h('p', {}, '审查 ', String(status.reviews), ' 次 · 采信 ', String(status.confirmed),
                ' 项（其中阻断 ', String(status.confirmedBlocking), ' 项） · 驳回 ', String(status.dismissed),
                ' 项 · 待核实 ', String(status.unresolved), ' 项'),
            h('p', {class:'notice'}, reviewSteps[state][1],
                (state !== 'ready' || row.canAdopt !== true || adoptionBlocker(row)) && ' 当前不能采纳。关闭窗口可保留隔离修改。'),
            state !== 'invalid' && status.proofDigest &&
                h('details', {}, h('summary', {}, '查看核验摘要'), h('code', {}, status.proofDigest)));
    }
    function changes(row) {
        const patches = filePatches(row);
        const code = adoptionBlocker(row);
        const review = reviewState(row);
        const conflicts = row.conflictFiles ?? row.conflicts.filter(item => !Object.hasOwn(blockers, item) && item !== 'INCOMPLETE_TEXT_DIFF');
        const incomplete = row.diffIssue || (!row.conflictFiles && row.conflicts.includes('INCOMPLETE_TEXT_DIFF')) || (row.changes.length > 0 && !row.diff);
        return [
            incomplete && h('p', { class: 'notice error' }, '差异无法完整显示。', issues[row.diffIssue] ?? issues.incomplete, ' 暂不能采纳。'),
            conflicts.map(file => h('p', { class: 'notice error' }, '冲突文件 · ', file)),
            row.conflicts.filter(item => Object.hasOwn(blockers, item) && !conflicts.includes(item))
                .map(item => h('p', { class: 'notice error' }, blockers[item])),
            !row.groupPreview && !row.groupDecision && (row.comparison || Object.hasOwn(comparisonMessages, code)) &&
                h('p', { class: 'notice' }, comparisonMessages.WORKTREE_COMPARISON_REQUIRED),
            row.draftIssue && h('p', { class: 'notice error' }, '建立候选时基线或检查输入不一致。已保留目录，不能派工，请核对后决定是否放弃。'),
            code === 'COMPARISON_PEER' && !row.groupPreview && !row.groupDecision &&
                h('p', { class: 'notice' }, comparisonMessages.COMPARISON_PEER),
            review && reviewDetail(row, review),
            Object.hasOwn(crossReviewLabels, code)
                ? !review && h('p', { class: 'notice' }, blockers[code], ' 当前不能采纳。关闭窗口可保留隔离修改，待审查后再处理。')
                : code && !row.draftIssue && !Object.hasOwn(comparisonMessages, code) && !['WORKTREE_EMPTY', 'WORKTREE_CONFLICT'].includes(code)
                    && h('p', { class: 'notice' }, blockers[code] ?? '审查或范围检查已失效，请核对原任务。', ' ', code),
            h('h3', {}, row.changes.length ? '文件变化 · ' + row.changes.length : incomplete ? '清单不完整' : '没有文件变化'),
            h('div', { class: 'tree-files' }, row.changes.map(({ file, kind }) => {
                const label = [h('span', { class: 'tree-kind', 'data-kind': kind }, kinds[kind] ?? '变化'), file];
                return patches.has(file) ? h('details', {}, h('summary', {}, label), h('pre', { tabindex: '0' }, patches.get(file))) : h('p', {}, label);
            }), row.diff && !patches.size ? h('pre', { tabindex: '0' }, row.diff) : null),
        ];
    }
    function groupControls(row, decide) {
        const candidates = groupOptions(row);
        if (!candidates) return h('p', { class:'notice error', role:'alert' }, '组预览与当前候选不匹配。请刷新并核对比较组与两份任务编号。');
        return h('section', {class:'tree-choices','aria-label':'比较组决定'},
            h('h3', {}, '比较组决定'),
            h('p', {}, '最多采纳一份补丁。未选中的隔离目录会保留，放弃时需另行确认。关闭窗口可稍后处理。'),
            h('div', {class:'tree-options'}, candidates.map(c => {
                const eligible = c.canAdopt && c.blocker == null;
                return h('div', {}, h('strong', {}, '候选 ' + c.slot), h('code', {}, c.taskId),
                    eligible && decide ? decide('choose' + c.slot, '核对并采纳 ' + c.slot)
                        : h('p', {}, eligible ? '可供选择' : blockers[c.blocker] ?? '暂不能采纳，请核对差异和验收记录。'));
            })),
            decide && row.groupPreview.canDiscardAll && h('div', {class:'tree-actions'},
                decide('discardBoth','全部放弃'), h('span', {}, '移除两份隔离目录，保留原项目。')),
            !decide && h('p', {}, '当前窗口只读。'));
    }
    function actions(row) {
        if (unresolved(row) || (row.receipt && !decided(row)) || !['open', 'cleanup'].includes(row.stage)) return null;
        // A failed group read is not permission to fall back to the old
        // single-tree action. Keep explicit failed checkouts discardable.
        if (row.comparisonUnavailable && groupOf(row) && !row.groupDecision && !row.draftIssue)
            return h('p', { class:'notice error', role:'alert' }, '组预览无法核对，已暂停处理。请保留两个目录并刷新预览。');
        const writable = source().kind === 'live' && canWrite();
        if (writable && writing) return h('p', { role: 'status' }, '请在桌面窗口核对并确认，随后将查询处理回执。');
        const current = detailRequest;
        const decide = (action, label) => button(label, () => {
            if (dialog.open && current === detailRequest && !current.signal.aborted) void submit(row, action);
        }, { id: 'tree-' + action });
        if (row.groupPreview && !row.groupDecision) return groupControls(row, writable ? decide : null);
        if (!writable) return null;
        if (row.stage === 'cleanup') return decided(row) ? decide('cleanup', '重试清理') : null;
        if (row.groupDecision) return confirmedChoice(row) && row.canDiscard === true
            ? h('div', {class:'tree-actions'}, decide('discard','放弃未选中的候选 ' + row.comparison.slot),
                h('span', {}, '只移除此隔离目录，已采纳的补丁保持不变。')) : null;
        if (row.adoptionBlocker === 'COMPARISON_PEER' || (!row.canDiscard && !row.canAdopt)) return null;
        const review = reviewState(row);
        return h('div', { class: 'tree-actions' },
            row.canAdopt === true && (!row.crossReview || review === 'ready') && !adoptionBlocker(row) &&
                row.diff && !row.diffIssue && !row.conflicts.length ? decide('adopt', '核对并采纳') : null,
            row.canDiscard && decide('discard', '放弃隔离修改'),
            h('span', {}, '关闭可保留现场。放弃会移除隔离目录及其中的临时和忽略文件。'));
    }
    async function submit(row, action) {
        const api = source(), { taskId } = row;
        if (writing || unresolved(row) || api.kind !== 'live' || !canWrite() || selected !== taskId) return;
        const choice = groupActions[action];
        const groupId = groupOf(row)?.groupId;
        const previewId = choice ? row.groupPreview.choiceId : action === 'cleanup' ? row.receipt.previewId : row.previewId;
        writing = taskId;
        renderDetail(row);
        let message = '';
        try {
            const result = await request('worktree', { taskId, action, previewId });
            if (result?.taskId !== taskId || (choice ? result.stage !== 'decided' || result.choice !== choice
                : !['closed', 'cleanup'].includes(result.stage))) throw Error();
            // Even a successful reply must not re-enable a stale preview from
            // the other candidate before the durable group decision is read.
            if (choice) uncertainGroups.add(groupId);
        } catch (error) {
            if (choice && ['COMPARISON_PENDING','COMPARISON_DECIDED','COMPARISON_CORRUPT'].includes(error.code))
                uncertainGroups.add(groupId);
            if (error.code === 'CONFIRMATION_CANCELLED') message = '已取消本次确认，未提交操作。';
            else if (Object.hasOwn(comparisonMessages, error.code)) message = comparisonMessages[error.code];
            else if (Object.hasOwn(crossReviewLabels, error.code)) message = crossReviewLabels[error.code] + '，本次未采纳。';
            else if (/^(WORKTREE_|CONFIRMATION_|GATEWAY_UPGRADE_REQUIRED|DISPATCH_NOT_ENABLED)/.test(error.code)) {
                message = error.code === 'WORKTREE_STALE' ? '文件或审查状态已变化，旧确认已失效。请重新核对。'
                    : '操作未完成，请核对最新回执。' + (error.message || error.code);
            } else {
                if (choice) uncertainGroups.add(groupId);
                else uncertain.add(taskId);
                message = '未收到确认结果，已重新查询回执。';
            }
        } finally {
            writing = null;
            if (source() === api && dialog.open && selected) await detail(selected, { message: selected === taskId ? message : '' });
            else if (source() === api) await refresh();
        }
    }
    function compare(row) {
        const report = row.comparisonEvidence;
        if (!report && !row.comparisonUnavailable) return null;
        const group = row.comparison ?? row.receipt?.comparison;
        if (!report || !group || report.groupDigest !== group.groupDigest || report.groupId !== group.groupId ||
            report.candidates?.length !== 2 || !report.candidates.some(c => c.taskId === row.taskId && c.slot === group.slot))
            return h('p', { class: 'notice' }, '无法核对两份候选的记录。请刷新后查看原任务。');
        const [a,b] = report.candidates;
        const states = { accepted:'已验收', cancelled:'已取消', failed:'执行失败', needs_review:'待验收',
            blocked:'受阻', working:'执行中', queued:'排队中' };
        const status = c => c.state ? (states[c.state] ?? '待核对') + (c.closed ? ' · 已关闭' : ' · 未关闭')
            : c.stage === 'reserved' ? '尚未建树' : c.stage === 'closed' ? '已清理' : '未派工';
        const checks = {passed:'通过',failed:'失败',checker_error:'检查证据异常',not_applicable:'不适用',not_run:'未执行'};
        const result = c => h('span', { class: c?.status === 'failed' ? 'candidate-failed' : '' },
            checks[c?.status] ?? '未核实', c?.total != null ? ' · ' + c.passed + '/' + c.total + ' 项通过' : '');
        const changes = c => !c.changes ? '待核对' : [
            (c.changes.fromReceipt ? '回执中 ' : '') + c.changes.count + ' 个文件',
            c.changes.files.map(file => h('div', {}, h('code', {}, file)))];
        const time = c => c.seconds == null ? '未知' : c.seconds + ' 秒';
        const rework = c => c.rework == null ? '未知' : c.rework + ' 次';
        const cost = c => c.cost == null ? '未知' : c.cost.amount + ' ' + (c.cost.unit === 'credits' ? '积分' : c.cost.unit);
        const link = c => c.state
            ? button('查看候选 ' + c.slot + ' 的任务', () => { dialog.close(); onTask(c.taskId); }, {class:'text-button'})
            : '暂无任务';
        const line = (name,first,second) => h('tr', {}, h('th', {scope:'row'}, name), h('td', {}, first), h('td', {}, second));
        const pair = (name,display) => line(name,display(a),display(b));
        const notices = [...new Set([
            ...report.checks.filter(c => !c.comparable).map(c => c.checkId + ' 无法比较。' + c.reason),
            ...(!report.costComparable && a.cost && b.cost ? ['费用单位不同，不能直接比较。'] : []),
            ...a.limitations, ...b.limitations,
        ])];
        return h('section', {class:'candidate-report','aria-label':'两份候选对照'},
            h('h3', {}, '两份候选对照'),
            h('p', {}, '按原轮次展示检查结果。文件变化取自本次预览或已保存的清理回执。'),
            h('table', {}, h('thead', {}, h('tr', {}, ['核对项','候选 A','候选 B'].map(s => h('th', {scope:'col'}, s)))),
                h('tbody', {}, pair('任务状态',status),
                    a.requirements.map(r => line('独立审查 · ' + r.checkId, result(r), result(b.requirements.find(x => x.checkId === r.checkId)))),
                    report.checks.map(c => line('命令 · ' + c.checkId,result(c.a),result(c.b))),
                    pair('文件变化',changes),pair('任务耗时',time),pair('返工',rework),pair('实测费用',cost),pair('原始记录',link))),
            notices.length > 0 && h('ul', {}, notices.map(s => h('li', {}, s))));
    }
    function renderDetail(row, message = '') {
        const { receipt, stage, taskId } = row;
        const diagnosis = worktreeRecovery(row, unresolved(row));
        const unknown = diagnosis?.code === 'worktree_unknown';
        if (!receipt && !unknown && message === comparisonMessages[adoptionBlocker(row)]) message = '';
        const fields = [['原项目', row.source], ['隔离目录', row.workspace], ['任务编号', taskId]];
        const comparison = groupOf(row);
        if (comparison) fields.push(['比较组', comparison.groupId], ['方案', '候选 ' + comparison.slot], ['组摘要', comparison.groupDigest]);
        const choice = confirmedChoice(row);
        if (choice) fields.push(['组决定', choice === 'discard' ? '全部放弃' : '已采纳候选 ' + choice]);
        if (row.base) fields.push(['基线', row.base]);
        if (decided(row)) fields.push(['决定时间', formatTime(receipt.resolvedAt)]);
        frame(h('h3', { class: 'tree-label' }, unknown ? '处理结果待核对' : treeLabel(row)),
            message && h('p', { role: 'status', class: 'notice' }, message),
            h('dl', {}, fields.map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
            row.taskState && button('查看原任务与停止、审查记录', () => { dialog.close(); onTask(taskId); }, { class: 'text-button' }),
            diagnosis && recoveryGuide(diagnosis),
            !unknown && compare(row),
            unknown ? null : receipt ? [
                !receipt.cleanupPending && h('p', {}, receipt.decision === 'adopt' ? '已写回原项目，不会再次应用补丁。' : '已放弃，未写回原项目。'),
                receipt.cleanupPending && receipt.cleanupCode && h('p', {}, '清理状态码 ', receipt.cleanupCode),
                h('h3', {}, '处理回执 · ' + receipt.files.length + ' 个文件'),
                h('ul', {}, receipt.files.map(file => h('li', {}, file))),
            ] : [
                h('p', {}, choice ? '这份候选未写回原项目。保留目录可继续核对文件。' : '隔离修改尚未写回原项目。'), changes(row),
            ],
            !unknown && actions(row));
    }
    async function detail(id, { message = '' } = {}) {
        selected = id;
        detailRequest?.abort();
        const api = source(), request = detailRequest = new AbortController();
        frame(h('p', { role: 'status' }, '正在核对隔离目录与处理回执…'));
        try {
            const body = await api.read(worktreeDetailPath(id), request.signal, 90000);
            if (request.signal.aborted || api !== source() || !dialog.open) return;
            if (!body.ok || body.value?.taskId !== id) throw body.error;
            // A manual refresh can still read an open tree while the first
            // request is in flight. Only a matching saved decision clears it.
            if (decided(body.value)) uncertain.delete(id);
            if (confirmedChoice(body.value)) uncertainGroups.delete(groupOf(body.value).groupId);
            else if (body.value.groupDecision?.state === 'pending' && groupOf(body.value))
                uncertainGroups.add(groupOf(body.value).groupId);
            renderDetail(body.value, message);
        } catch (error) {
            if (request.signal.aborted || api !== source() || !dialog.open) return;
            const row = rows.find(item => item.taskId === id);
            frame(h('p', { class: 'notice error', role: 'alert' }, message, readError(error)), row && h('p', {}, row.source, ' · ', row.workspace));
        }
        void refresh();
    }
    function open(id) {
        history = false;
        selected = null;
        dialog.showModal();
        if (id) void detail(id);
        else { list(); void refresh(); }
    }
    function clearDetail() {
        selected = null;
        detailRequest?.abort();
        dialog.replaceChildren();
    }
    dialog.addEventListener('close', () => { if (!dialog.open) clearDetail(); });
    return {
        attachTask, refresh, isOpen: () => dialog.open,
        showInbox(visible) { inbox.hidden = !visible; update(); },
        reset() {
            listRequest?.abort();
            if (dialog.open) dialog.close();
            clearDetail();
            rows = []; loaded = false; listError = ''; taskLink = null;
        },
    };
}
