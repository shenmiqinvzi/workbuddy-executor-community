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
        waiting.set(id, reply => { clearTimeout(timer); waiting.delete(id); if (reply.ok === true) resolve(reply.value); else reject(Object.assign(Error(reply.error?.message ?? 'command failed'), {code: reply.error?.code})); });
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
    const draft = await command('preview', {...terms(first), workspace: project});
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
    const again = await command('preview', {...terms(latest), workspace: project});
    const againShown = await command('review', {draftId: again.draftId, digest: again.digest});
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

for (const executor of ['workbuddy', 'dsh']) {
    test(executor + ' isolated desktop dispatch keeps the original reservation through a host restart', {skip: !built, timeout: 120_000}, async t => {
        const {directory, command, panel, restart} = await host(t);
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
        const base = git('rev-parse', 'HEAD').trim();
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
        const receipt = await command('commit', {...reference, confirmationId: shown.confirmationId});
        await submitted(command, receipt);
        const reopened = await restart();
        assert.equal((await reopened.command('status', {requestId: receipt.requestId})).taskId, taskId);
        const task = await reopened.panel('tasks/' + taskId);
        assert.equal(task.view.workspace.storedPath, workspace);
        assert.equal(task.view.binding.sessionId, sessionId ?? 'synthetic-workbuddy-session');
        assert.equal(task.presentation.model, model.execution.modelId);
        const summary = (await reopened.panel('worktrees')).value.items;
        assert.deepEqual(summary, [{taskId, workspace, source, stage: 'open', decision: null, taskState: task.view.businessState}]);
        assert.deepEqual(stats(directory), executor === 'dsh' ? {dshCreated: 1, dshSelections: 1, dshPrompts: 1}
            : {workbuddyPreparations: 1, workbuddyPrompts: 1});
        assert.equal(fs.readFileSync(input, 'utf8'), 'uncommitted\n');
    });
}
