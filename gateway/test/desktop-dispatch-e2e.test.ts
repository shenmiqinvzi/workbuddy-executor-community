// Synthetic end-to-end check of the desktop preparation surface: the real
// parent/child command transport, the real dispatch session, a marked synthetic
// database and a fake native boundary. Nothing here opens a model, a native
// session or a real host.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildIsolatedEnv} from './support/isolated-env.js';
import {formDefinition,readChecks} from '../workbench/check-editor.mjs';
import {draftTemplate,templateValues} from '../workbench/draft-templates.mjs';

const gateway = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixture = path.join(gateway, 'test', 'support', 'desktop-dispatch-fixture.mjs');
const built = fs.existsSync(path.join(gateway, 'dist', 'desktop-dispatch.js'));

function root() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-l01-e2e-'));
    fs.writeFileSync(path.join(directory, '.synthetic-workbench'), 'synthetic\n');
    fs.mkdirSync(path.join(directory, 'project'));
    fs.mkdirSync(path.join(directory, 'runs'));
    fs.mkdirSync(path.join(directory, 'state'));
    fs.mkdirSync(path.join(directory, 'env', 'config'), {recursive: true});
    fs.writeFileSync(path.join(directory, 'env', 'WorkBuddy.exe'), 'synthetic\n');
    fs.writeFileSync(path.join(directory, 'env', 'config', 'workbuddy.db'), '');
    return directory;
}
function childEnv(directory: string) {
    const env = buildIsolatedEnv(directory, {WORKBENCH_SYNTHETIC_ROOT: directory, WORKBUDDY_CLI_ELECTRON: path.join(directory, 'env', 'WorkBuddy.exe'), WORKBUDDY_CONFIG_DIR: path.join(directory, 'env', 'config'),
        WORKBUDDY_DB_FILE: path.join(directory, 'tasks.sqlite'), WORKBUDDY_RUNS_DIR: path.join(directory, 'runs'), WORKBUDDY_TOKEN_FILE: path.join(directory, 'unused-credentials.json'),
        WORKBUDDY_DESKTOP_STATE_DIR: path.join(directory, 'state'), WORKBUDDY_DESKTOP_DISPATCH_ENABLED: '1'});
    // A developer's GIT_DIR or GIT_INDEX_FILE must not redirect fixture writes.
    for (const key of Object.keys(env)) if (/^(GIT|DSH)_/i.test(key)) delete env[key];
    return env;
}
function stats(directory: string): Record<string, number> { try { return JSON.parse(fs.readFileSync(path.join(directory, 'actor-stats.json'), 'utf8')); } catch { return {}; } }
async function host(t: test.TestContext) {
    const directory = root();
    let running = await start(directory);
    t.after(async () => {
        await running.close();
        fs.rmSync(directory, {recursive: true, force: true, maxRetries: 5});
    });
    return {directory, ...running, async restart() {
        await running.close();
        running = await start(directory);
        return running;
    }};
}
async function start(directory: string) {
    const child = spawn(process.execPath, [fixture], {cwd: directory, env: childEnv(directory), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const waiting = new Map<string, (reply: any) => void>();
    let buffer = '', address = '', diagnostics = '';
    const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('synthetic host did not start: ' + buffer)), 20000);
        child.once('exit', code => { clearTimeout(timer); reject(Error('synthetic host exited early: ' + code + ' ' + diagnostics)); });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            buffer += chunk;
            for (let index = buffer.indexOf('\n'); index !== -1; index = buffer.indexOf('\n')) {
                const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
                if (!line) continue;
                const message = JSON.parse(line);
                if (message.event === 'desktop_host_ready') {
                    clearTimeout(timer);
                    address = 'http://127.0.0.1:' + message.port + '/workbench/v1/panel/';
                    resolve(); continue;
                }
                if (message.event === 'desktop_command_result') waiting.get(message.id)?.(message);
            }
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-2000); });
    });
    try { await ready; } catch (error) { await close(); throw error; }
    let command: (method: string, parameters?: Record<string, unknown>) => Promise<any>;
    command = (method: string, parameters: Record<string, unknown> = {}) => new Promise((resolve, reject) => {
        const id = randomUUID();
        const timer = setTimeout(() => { waiting.delete(id); reject(Error('no reply for ' + method)); }, 30000);
        waiting.set(id, reply => { clearTimeout(timer); waiting.delete(id); if (reply.ok === true) resolve(reply.value); else reject(Object.assign(Error(method + ' ' + (reply.error?.message ?? 'command failed')), {code: reply.error?.code})); });
        child.stdin.write(JSON.stringify({id, method, parameters}) + '\n');
    });
    async function panel(route: string) {
        const response = await fetch(address + route, {signal: AbortSignal.timeout(30_000)});
        const body = await response.json() as any;
        assert.equal(response.status, 200, JSON.stringify(body.error));
        assert.equal(body.readOnly, true);
        return body;
    }
    async function close() {
        child.stdin.end();
        const stop = setTimeout(() => child.kill(), 5000);
        try { await exited; } finally { clearTimeout(stop); }
    }
    return {command, panel, close};
}
const terms = (catalog: any) => ({catalogId: catalog.catalogId, modelKey: catalog.models[0].key, workspace: null, projectId: null, title: 'Synthetic scoped task', objective: 'Update only the allowed files',
    allowedChanges: ['src/**'], permittedMetadata: [], checks: ['Independent check of the requested behavior'], maxAttempts: 1, timeoutSeconds: 600, sessionId: null});

test('a previewed agreement reaches the fake native boundary exactly once', {skip: !built, timeout: 90000}, async t => {
    try {
        await previewToBoundary(t);
    } catch (error) {
        // The CI runner only exposes annotations to anonymous readers, so the
        // failure has to name itself here instead of relying on a job log.
        const message = String((error as Error)?.message ?? error).replace(/\r?\n/g, ' ');
        try { fs.writeFileSync(path.join(gateway, 'ci-failure.txt'), message); } catch {}
        console.log(`::error::desktop-dispatch-e2e ${message.slice(0, 600)}`);
        throw error;
    }
});

async function previewToBoundary(t: test.TestContext): Promise<void> {
    const {directory, command} = await host(t);
    const first = await command('catalog');
    assert.deepEqual(first.projects, [], 'a fresh registry offers no remembered project');
    const project = path.join(fs.realpathSync.native(directory), 'project');
    assert.equal(first.supportsPreflight, true);
    const request = { catalogId: first.catalogId, modelKey: first.models[0].key, workspace: project,
        sessionId: null, predictIsolation: false, checks: terms(first).checks, allowedChanges: ['src/**'], permittedMetadata: [] };
    const inspection = await command('preflight', request);
    assert.equal(inspection.ready, true, JSON.stringify(inspection.checks));
    assert.equal((await command('catalog')).projects.length, 0, 'inspecting never remembers a project');
    assert.deepEqual(stats(directory), {}, 'inspecting never prepares either executor');
    const draft = await command('preview', {...terms(first), workspace: project});
    assert.equal(draft.preflight.binding.directoryFingerprint, inspection.binding.directoryFingerprint);
    assert.equal(draft.revision, 1);
    assert.deepEqual(stats(directory), {}, 'preview prepares no model and no native attempt');
    assert.equal(await command('status', {requestId: draft.draftId}), null, 'preview leaves no dispatch record');

    const remembered = await command('catalog');
    assert.equal(remembered.projects.length, 1, 'the verified identity is remembered for the next visit');
    assert.equal(remembered.projects[0].realPath, project);
    assert.equal(remembered.projects[0].state, 'unverified');
    assert.equal(JSON.stringify(remembered.projects).includes('inode'), false);
    const byIdentity = await command('preview', {...terms(remembered), projectId: remembered.projects[0].projectId});
    assert.notEqual(byIdentity.taskId, draft.taskId);
    const {workspace: _path, ...byProject} = request;
    assert.equal((await command('preflight', {...byProject, catalogId: remembered.catalogId,
        projectId: remembered.projects[0].projectId})).ready, true);
    // Two windows may both hold confirmation tickets before the first send.
    const again = await command('preview', {...terms(remembered), workspace: project});
    const againShown = await command('review', {draftId: again.draftId, digest: again.digest});

    // The native window is the only place an agreement becomes a dispatch: the
    // transport refuses a commit that carries no confirmation identity.
    await assert.rejects(command('commit', {draftId: byIdentity.draftId, digest: byIdentity.digest}), (error: any) => error.code === 'CONFIRMATION_REQUIRED');
    assert.equal(stats(directory).workbuddyPreparations ?? 0, 0, 'an unconfirmed commit prepares nothing');
    const shown = await command('review', {draftId: byIdentity.draftId, digest: byIdentity.digest});
    assert.equal(typeof shown.confirmationId, 'string');
    const receipt = await command('commit', {draftId: byIdentity.draftId, digest: byIdentity.digest, confirmationId: shown.confirmationId});
    assert.ok(['launch_requested', 'dispatching', 'submitted'].includes(receipt.state), JSON.stringify(receipt));
    await submitted(command, receipt);
    const counts = stats(directory);
    assert.equal(counts.workbuddyPreparations, 1, 'one native preparation for one agreement');
    assert.equal(counts.workbuddyPrompts, 1, 'one native attempt for one agreement');
    assert.equal(counts.dshSelections ?? 0, 0, 'a desktop queue task never selects a DSH model');
    assert.equal(counts.dshPrompts ?? 0, 0);

    const latest = await command('catalog');
    const whileBusy = await command('preview', {...terms(latest), workspace: project});
    assert.equal(whileBusy.preflight.ready, false);
    assert.ok(whileBusy.preflight.checks.some((c: {code: string}) => c.code === 'CAPACITY_OCCUPIED'));
    await assert.rejects(command('review', {draftId: whileBusy.draftId, digest: whileBusy.digest}), {code: 'PREFLIGHT_BLOCKED'});
    await assert.rejects(command('commit', {draftId: again.draftId, digest: again.digest, confirmationId: againShown.confirmationId}), (error: any) => error.code === 'PLAN_ALREADY_CONSUMED');
    const revised = await command('preview', {...terms(latest), workspace: project, draftId: again.draftId, digest: again.digest, objective: 'Update only the allowed files, with the narrower check'});
    assert.equal(revised.revision, 2);
    assert.equal(revised.taskId, again.taskId, 'a revision keeps the task identity');
    assert.notEqual(revised.digest, again.digest);
    assert.equal(stats(directory).workbuddyPreparations, 1, 'revising still prepares nothing');
}

async function submitted(command: Awaited<ReturnType<typeof start>>['command'], receipt: any) {
    let settled = receipt;
    for (let attempt = 0; attempt < 60 && ['launch_requested', 'dispatching'].includes(settled.state); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        settled = (await command('status', {requestId: receipt.requestId})) ?? settled;
    }
    assert.equal(settled.state, 'submitted', JSON.stringify(settled));
}

async function reviewAndAccept({command, panel}: Pick<Awaited<ReturnType<typeof start>>, 'command' | 'panel'>, taskId: string) {
    let task = await panel('tasks/' + taskId);
    assert.equal(task.view.businessState, 'needs_review');
    assert.equal(task.view.remoteStopped, true);
    for (const kind of ['review', 'accept']) {
        const review = kind === 'review';
        const preview = await command('control_preview', {kind, taskId, attemptId: task.view.attempt.id, revision: task.view.revision,
            feedback: review ? 'Verified the synthetic input with the agreed Node syntax check.' : null,
            reviewId: review ? null : task.reviews.at(-1).reviewId, inspectionFiles: review ? [] : null, semanticChecks: review ? [] : null});
        const ref = {requestId: preview.draft.requestId, digest: preview.digest};
        const shown = await command('control_review', ref);
        assert.equal(shown.snapshot.workspace, task.view.workspace.storedPath);
        await assert.rejects(command('control_commit', ref), {code: 'CONFIRMATION_REQUIRED'});
        const receipt = await command('control_commit', {...ref, confirmationId: shown.confirmationId});
        assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt));
        task = await panel('tasks/' + taskId);
        assert.equal(task.reviews.length, 1);
        assert.ok(task.reviews[0].checks.length > 0 && task.reviews[0].checks.every((row: any) => row.status === 'passed' && row.actor !== 'worker'));
    }
    assert.equal(task.view.businessState, 'accepted');
    return task;
}

function seedProject(directory: string) {
    const source = path.join(fs.realpathSync.native(directory), 'project');
    const input = path.join(source, 'src', 'input.js');
    fs.mkdirSync(path.dirname(input));
    fs.writeFileSync(input, 'const committed = true;\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=Synthetic',
        '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
        ...args], {encoding: 'utf8', env: childEnv(directory), windowsHide: true, stdio: 'pipe'});
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', '.');
    git('commit', '-qm', 'baseline');
    return {source, input, base: git('rev-parse', 'HEAD').trim()};
}

for (const executor of ['workbuddy', 'dsh']) {
    test(executor + ' isolated desktop dispatch keeps the original reservation through a host restart', {skip: !built, timeout: 120_000}, async t => {
        const {directory, command, panel, restart} = await host(t);
        const {source, input, base} = seedProject(directory);
        fs.writeFileSync(input, 'uncommitted\n');
        const catalog = await command('catalog');
        const model = catalog.models.find((entry: any) => entry.execution.executorId === executor);
        const create = await command('isolate_review', {catalogId: catalog.catalogId, modelKey: model.key, workspace: source});
        assert.ok(create.text.includes(base) && create.text.includes(model.execution.modelId));
        assert.deepEqual((await panel('worktrees')).value.items, []);
        assert.deepEqual(stats(directory), {});
        const tree = await command('isolate_commit', {confirmationId: create.confirmation.confirmationId});
        const {taskId, workspace, sessionId} = tree;
        assert.equal(taskId, create.confirmation.taskId);
        assert.equal(tree.source, source);
        assert.equal(tree.base, base);
        assert.notEqual(workspace, source);
        assert.equal(sessionId, executor === 'dsh' ? 'synthetic-isolated-dsh' : null);
        assert.equal(fs.readFileSync(path.join(workspace, 'src', 'input.js'), 'utf8'), 'const committed = true;\n');
        assert.equal((await panel('worktrees')).value.items[0].taskState, null);
        const current = await command('catalog');
        const check = {executable: process.execPath, args: ['--check', 'input.js'], cwd: path.dirname(input), timeoutSeconds: 30, inputs: [input]};
        const draft = await command('preview', {...terms(current), modelKey: model.key, workspace: source,
            isolationId: taskId, sessionId, checks: [JSON.stringify(check)]});
        const reference = {draftId: draft.draftId, digest: draft.digest};
        const shown = await command('review', reference);
        assert.equal(shown.taskId, taskId);
        assert.equal(shown.workspace.realPath, workspace);
        assert.deepEqual(shown.isolation, {source, base});
        assert.equal(shown.sessionId, sessionId);
        assert.equal(shown.quote.credits, executor === 'dsh' ? null : 'x0.00');
        assert.deepEqual(JSON.parse(shown.contract.requiredChecks[0].definition),
            {...check, cwd: path.join(workspace, 'src'), inputs: [path.join(workspace, 'src', 'input.js')]});
        await assert.rejects(command('commit', {...reference, confirmationId: create.confirmation.confirmationId}), {code: 'CONFIRMATION_REQUIRED'});
        assert.deepEqual(stats(directory), executor === 'dsh' ? {dshCreated: 1} : {}, 'creation does not prepare a model or dispatch');
        // U5.1. Drop the caller's reply. The driver waits for hand-off by
        // the original, pre-commit request id so the fault is after send.
        await command('commit', {...reference, confirmationId: shown.confirmationId});
        const requestId = draft.draftId;
        await submitted(command, {requestId, state: 'launch_requested'});
        const reopened = await restart();
        const receipt = await reopened.command('status', {requestId});
        assert.equal(receipt.taskId, taskId);
        assert.equal(receipt.requestId, requestId);
        const task = await reopened.panel('tasks/' + taskId);
        assert.equal(task.view.workspace.storedPath, workspace);
        assert.equal(task.view.binding.sessionId, sessionId ?? 'synthetic-workbuddy-session');
        assert.equal(task.presentation.model, model.execution.modelId);
        const summary = (await reopened.panel('worktrees')).value.items;
        assert.deepEqual(summary, [{taskId, workspace, source, stage: 'open', decision: null, taskState: task.view.businessState}]);
        assert.deepEqual(stats(directory), executor === 'dsh' ? {dshCreated: 1, dshSelections: 1, dshPrompts: 1}
            : {workbuddyPreparations: 1, workbuddyPrompts: 1});
        assert.equal(fs.readFileSync(input, 'utf8'), 'uncommitted\n');
        const index = fs.readFileSync(path.join(source, '.git', 'index'));
        const output = path.join(source, 'src', 'answer.cjs');
        execFileSync(process.execPath, [fixture, '--fixture-complete', receipt.requestId],
            {cwd: directory, env: childEnv(directory), windowsHide: true, stdio: 'pipe'});
        const second = await start(directory);
        try {
            await Promise.all([reopened, second].map(window => window.command('observe', {requestId})));
            for (const window of [reopened, second]) {
                const recovered = await window.panel('tasks/' + taskId);
                assert.equal(recovered.view.attempt.id, task.view.attempt.id);
                assert.equal(recovered.view.binding.sessionId, task.view.binding.sessionId);
                assert.equal(recovered.view.businessState, 'needs_review');
                assert.equal(recovered.view.remoteStopped, true);
                assert.equal((await window.command('status', {requestId})).taskId, taskId);
            }
            assert.equal(stats(directory)[executor + 'Prompts'], 1);
        } finally { await second.close(); }
        await reviewAndAccept(reopened, taskId);
        const route = 'worktrees/' + taskId;
        const before = (await reopened.panel(route)).value;
        assert.equal(before.canAdopt, true);
        assert.deepEqual(before.changes.map((change: any) => change.file), ['src/answer.cjs']);
        if (executor === 'dsh') fs.writeFileSync(output, 'existing local file\n', {flag: 'wx'});
        const view = (await reopened.panel(route)).value;
        const action = executor === 'dsh' ? 'discard' : 'adopt';
        const request = {taskId, action, previewId: view.previewId};
        if (action === 'discard') {
            assert.equal(view.canAdopt, false);
            await assert.rejects(reopened.command('worktree_review', {...request, action: 'adopt'}), {code: 'WORKTREE_CONFLICT'});
        }
        const decision = await reopened.command('worktree_review', request);
        if (action === 'adopt') assert.ok(decision.text.includes(view.diff));
        else assert.match(decision.text, /临时文件和忽略文件/);
        const commit = {...request, confirmationId: decision.confirmation.confirmationId};
        assert.deepEqual(await reopened.command('worktree_commit', commit), {taskId, stage: 'closed', decision: action, cleanupPending: false});
        await assert.rejects(reopened.command('worktree_commit', commit), {code: 'CONFIRMATION_ALREADY_USED'});
        const final = await restart();
        const closed = (await final.panel(route)).value;
        assert.equal(closed.stage, 'closed');
        assert.equal(closed.receipt.decision, action);
        assert.deepEqual(closed.receipt.files, ['src/answer.cjs']);
        assert.equal((await final.panel('tasks/' + taskId)).view.businessState, 'accepted');
        assert.equal(fs.existsSync(workspace), false);
        assert.deepEqual(fs.readFileSync(path.join(source, '.git', 'index')), index);
        assert.equal(fs.readFileSync(input, 'utf8'), 'uncommitted\n');
        assert.equal(fs.readFileSync(output, 'utf8'), action === 'adopt' ? 'module.exports = 42;\n' : 'existing local file\n');
        if (action === 'adopt') execFileSync(process.execPath, ['--check', output], {env: childEnv(directory), windowsHide: true});
    });
}

test('one saved template starts separate direct and isolated tasks without reusing authorization or rewriting history', {skip: !built, timeout: 150_000}, async t => {
    const {directory, command, panel, restart} = await host(t);
    const {source, input} = seedProject(directory);
    const check = {executable: process.execPath, args: ['--check', 'input.js'], cwd: path.dirname(input), timeoutSeconds: 30, inputs: [input]};
    const fields = {workspace: source, title: '执行检查', objective: '检查输入文件',
        allowedChanges: 'src/**', permittedMetadata: '', maxAttempts: '1', timeoutSeconds: '600'};
    const fromForm = readChecks(formDefinition({executable: process.execPath, args: '--check\ninput.js',
        cwd: path.dirname(input), timeoutSeconds: '30', inputs: input}));
    assert.deepEqual(fromForm, readChecks(JSON.stringify(check)));
    const template = draftTemplate('共享的检查模板', fields, fromForm);
    await command('productivity_template_check', {template});
    assert.equal((await command('productivity_catalog')).count, 0);
    const saved = await command('productivity_template_save', {template});
    const {templateId} = saved.template;
    assert.equal(saved.created, true);
    assert.equal((await command('productivity_catalog')).templates[0].templateId, templateId);
    const legacy = await command('productivity_template_instantiate', {templateId, workspaceId: 'legacy-project'});
    assert.equal(legacy.draft.contract.title, template.project.titleTemplate);
    const load = {templateId, workspace: source};
    const first = await command('productivity_template_load', load);
    assert.deepEqual(Object.keys(first).sort(), ['name', 'project', 'warnings']);
    assert.deepEqual(Object.keys(first.project).sort(), ['maxAttempts', 'objectiveTemplate', 'requiredChecks', 'scope', 'timeoutSeconds', 'titleTemplate']);
    assert.deepEqual(stats(directory), {});

    function previewTerms(project: typeof template.project) {
        const values = templateValues(project);
        const lines = (text: string) => text.split('\n').filter(Boolean);
        return {...load, title: values.title, objective: values.objective, checks: lines(values.checks),
            allowedChanges: lines(values.allowedChanges), permittedMetadata: lines(values.permittedMetadata),
            maxAttempts: Number(values.maxAttempts), timeoutSeconds: Number(values.timeoutSeconds)};
    }
    const catalog = await command('catalog');
    const dsh = catalog.models.find((m: any) => m.execution.executorId === 'dsh');
    const directTerms = {...previewTerms(first.project), catalogId: catalog.catalogId, sessionId: 'synthetic-dsh-session'};
    await assert.rejects(command('preview', {...directTerms, modelKey: ''}), {code: 'MODEL_SELECTION_REQUIRED'});
    const direct = await command('preview', {...directTerms, modelKey: dsh.key});
    const directRef = {draftId: direct.draftId, digest: direct.digest};
    const reviewed = await command('review', directRef);
    assert.equal(reviewed.quote.credits, null);
    assert.deepEqual(JSON.parse(reviewed.contract.requiredChecks[0].definition), check);
    const sent = await command('commit', {...directRef, confirmationId: reviewed.confirmationId});
    await submitted(command, sent);
    await command('observe', {requestId: sent.requestId});
    // Native completion alone leaves the single task slot occupied.
    const historical = await reviewAndAccept({command, panel}, direct.taskId);
    assert.equal(historical.presentation.report.status, 'completed');
    assert.equal(historical.view.binding.sessionId, directTerms.sessionId);

    const second = await command('productivity_template_load', load);
    assert.deepEqual(second, first, 'the second load carries no previous session, selection or consent');
    const current = await command('catalog');
    const wb = current.models.find((m: any) => m.execution.executorId === 'workbuddy');
    const prepared = await command('isolate_review', {workspace: source, catalogId: current.catalogId, modelKey: wb.key});
    const tree = await command('isolate_commit', {confirmationId: prepared.confirmation.confirmationId});
    const isolated = await command('preview', {...previewTerms(second.project), objective: '检查隔离文件', catalogId: current.catalogId,
        modelKey: wb.key, isolationId: tree.taskId, sessionId: null});
    assert.notEqual(isolated.taskId, direct.taskId);
    assert.notEqual(isolated.operationId, direct.operationId);
    const isolatedRef = {draftId: isolated.draftId, digest: isolated.digest};
    const shown = await command('review', isolatedRef);
    assert.equal(shown.sessionId, null);
    assert.equal(shown.quote.credits, 'x0.00');
    assert.deepEqual(JSON.parse(shown.contract.requiredChecks[0].definition), {...check,
        cwd: path.join(tree.workspace, 'src'), inputs: [path.join(tree.workspace, 'src', 'input.js')]});
    await assert.rejects(command('commit', {...isolatedRef, confirmationId: reviewed.confirmationId}), {code: 'CONFIRMATION_REQUIRED'});
    const receipt = await command('commit', {...isolatedRef, confirmationId: shown.confirmationId});
    await submitted(command, receipt);
    const newer = {templateId, template: draftTemplate(template.name, {...fields, objective: '新的目标', allowedChanges: ''}, fromForm)};
    await command('productivity_template_check', newer);
    const updated = await command('productivity_template_save', newer);
    assert.equal(updated.created, false);
    assert.equal(updated.template.templateVersion, 2);
    const reopened = await restart();
    const changed = await reopened.command('productivity_template_load', load);
    assert.equal(changed.project.objectiveTemplate, '新的目标');
    assert.equal((await reopened.command('productivity_catalog')).templates[0].templateVersion, 2);
    const previous = await reopened.panel('tasks/' + direct.taskId);
    const next = await reopened.panel('tasks/' + isolated.taskId);
    assert.deepEqual(previous.presentation, historical.presentation);
    assert.equal(previous.presentation.objective, '检查输入文件');
    assert.equal(next.presentation.objective, '检查隔离文件');
    assert.deepEqual(next.presentation.allowedChanges, ['src/**']);
    assert.equal(previous.view.workspace.storedPath, source);
    assert.equal(next.view.workspace.storedPath, tree.workspace);
    assert.deepEqual(stats(directory), {dshSelections: 1, dshPrompts: 1, workbuddyPreparations: 1, workbuddyPrompts: 1});
});
