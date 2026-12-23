/**
 * node workbench/test/isolation-dispatch-probe.mjs [--out DIR]
 * Chromium drives the real composer against the in-memory desktop fixtures
 * below. No Git checkout, session creation, executable or model is involved.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sourceKey } from '../dispatch.mjs';
import { runProbe } from './isolation-probe.mjs';

const source = 'C:/synthetic/示例 项目';
const base = '0123456789'.repeat(4);
const models = [
  { key: 'wb', execution: { executorId: 'workbuddy', connectionId: 'local', providerId: 'native', modelId: 'fixture-wb', reasoningEffort: null }, credits: 'x1.25', pricingVerified: true },
  { key: 'dsh', execution: { executorId: 'dsh', connectionId: 'host', providerId: 'provider', modelId: 'fixture-dsh', reasoningEffort: 'high' }, credits: null, pricingVerified: false },
];

function scenario(mode) {
  const model = models[Number(mode === 'dsh')];
  const taskId = 'desktop-00000000-0000-4000-8000-000000000001';
  const workspace = 'C:/synthetic/wb-tree-00000000-0000-4000-8000-000000000002';
  const sessionId = mode === 'dsh' ? 'session-isolated' : null;
  const rows = new Map();
  const sessions = [{ hostId: 'host', sessionId: 'session-original', workspace: source, busy: false, attached: true }];
  const calls = [];
  const inputs = action => calls.filter(call => call.action === action).map(call => call.parameters);
  const success = value => ({ ok: true, value });
  const failure = (code, message) => ({ ok: false, error: { code, message } });
  const data = { desktop: true, mode, rows, model, taskId, workspace, sessionId, sessions, reads: [], writes: calls, inputs,
    command({ action, parameters: input }) {
      switch (action) {
        case 'latest':
          return success(null);
        case 'recommend': {
          if (mode !== 'dsh') return success(null);
          const reply = success({
            decision: 'direct', decisionReason: { message: '可直接处理', code: 'direct', codes: [] },
            attempt: null, nativeAttempt: 'none', candidates: [], excluded: [], missing: [], limitations: [],
            history: { status: 'unavailable', code: 'statistics_not_read' },
            catalog: { catalogId: data.catalogId, fresh: true }, policy: { version: 'policy' },
            digest: input.intent.timeoutSeconds === 180 ? 'revised-digest' : 'synthetic-digest'
          });
          if (input.previous && data.checking) return data.checking.promise.then(() => reply);
          return reply;
        }
        case 'catalog_refresh':
        case 'catalog':
          data.catalogId = 'catalog-' + (inputs('catalog').length + inputs('catalog_refresh').length);
          return success({ catalogId: data.catalogId, models, sessions, dispatchEnabled: true, errors: [],
            policy: { version: 'policy', maxAttempts: 3, maxTimeoutSeconds: 3600 } });
        case 'isolate':
          if (mode === 'workbuddy' && inputs('isolate').length === 1)
            return failure('WORKTREE_ROOT', '请选择已有提交的 Git 项目。');
          if (mode === 'cancel' && inputs('isolate').length === 1)
            return failure('CONFIRMATION_CANCELLED', '已取消本次确认。');
          rows.set(taskId, { taskId, source, workspace, base, stage: 'open', taskState: null, decision: null,
            receipt: null, diff: '', changes: [], conflicts: [], canAdopt: false, canDiscard: true });
          if (sessionId) sessions.push({ hostId: 'host', sessionId, workspace, busy: false, attached: true });
          return success({ taskId, source, workspace, base, sessionId });
        case 'preview': {
          const revision = inputs('preview').length;
          const selected = models.find(m => m.key === input.modelKey);
          const isolated = Boolean(input.isolationId);
          data.draft = {
            draftId: 'synthetic-draft', digest: 'synthetic-revision-' + revision, revision,
            taskId: isolated ? input.isolationId : 'desktop-direct', operationId: 'desktop-operation',
            workspace: { realPath: isolated ? workspace : input.workspace }, projectId: null,
            ...(isolated ? { isolation: { source, base } } : {}), sessionId: input.sessionId,
            quote: selected, expiresAt: new Date(Date.now() + 300_000).toISOString(),
            contract: { ...input, execution: selected.execution,
              scope: { allowedChanges: input.allowedChanges, permittedMetadata: input.permittedMetadata },
              requiredChecks: input.checks.map(definition => ({ kind: 'semantic', definition })) }
          };
          if (data.mismatch) return success({ ...data.draft, taskId: 'unrelated', workspace: { realPath: source } });
          if (data.pending) return data.pending.promise.then(() => success({ ...data.draft, isolation: { source, base } }));
          return success(data.draft);
        }
        case 'dispatch':
          if (inputs('dispatch').length === 1) return failure('CONFIRMATION_CANCELLED', '已取消派工。');
          data.receipt = { requestId: input.draftId, taskId: data.draft.taskId, operationId: data.draft.operationId, state: 'submitted' };
          return success(data.receipt);
        case 'status':
          return success(data.receipt);
        default:
          return failure('UNSUPPORTED', action);
      }
    }
  };
  return data;
}

async function exercise({ click, send, evaluate, wait, errors }, url, data, out, width) {
  const { mode, inputs, model, workspace, taskId, sessionId } = data;
  const control = name => `document.querySelector("#compose-${name}")`;
  const set = async (name, value) => {
    await wait(`${control(name)}?.disabled === false`);
    const actual = await evaluate(`(() => {
      const node = ${control(name)};
      node.value = ${JSON.stringify(value)};
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return node.value;
    })()`);
    assert.equal(actual, value, name);
  };
  const screenshot = async (stage, target) => {
    const layout = await evaluate(`(() => {
      const focus = document.querySelector('${target}');
      focus.scrollIntoView({ block: 'center', behavior: 'instant' });
      const nodes = [...document.querySelectorAll('#task-compose button, #task-compose input, #task-compose select, #task-compose textarea')];
      return { pageWidth: document.documentElement.scrollWidth,
        clipped: nodes.filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < -1 || r.right > innerWidth + 1); })
          .map(el => el.id || el.className) };
    })()`);
    assert.ok(layout.pageWidth <= width + 1, `${mode} ${stage} ${width}px 存在横向溢出`);
    assert.deepEqual(layout.clipped, []);
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(out, `${mode}-${stage}-${width}.png`), Buffer.from(shot.data, 'base64'));
  };
  const previewDisabled = () => evaluate('document.querySelector("#preview-task").disabled');
  const isolated = mode !== 'direct';
  await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await click('#new-task');
  await wait(`${control('source')}?.disabled === false`);
  assert.equal(await evaluate(control('mode') + '.value'), 'direct');
  for (const name of ['source', 'model', 'effort', 'session']) assert.equal(await evaluate(control(name) + '.value'), '');
  await set('workspace', source);
  await set('title', '核对隔离目录中的修改');
  await set('objective', '调整欢迎语并检查输出。');
  await set('allowedChanges', 'src/**');
  await set('checks', '检查欢迎语输出');
  if (isolated) {
    await set('mode', 'isolated');
    assert.match(await evaluate('document.querySelector("#isolation-guide").innerText'), /未提交.*依赖/);
    assert.ok(await previewDisabled());
    assert.ok(await evaluate('document.querySelector("#prepare-isolation").disabled'));
  }
  await set('source', sourceKey(model.execution));
  await set('model', model.execution.modelId);
  await set('effort', model.execution.reasoningEffort ?? '__none__');
  assert.match(await evaluate('document.querySelector("#choice-rate").innerText'), mode === 'dsh' ? /未知/ : /1\.25/);
  assert.deepEqual(inputs('isolate'), [], '只有明确点击准备后才可创建目录');
  if (!isolated) {
    // Lock the mode while awaiting the reply. A mismatched isolated response
    // to a direct preview must not enable the confirmation button.
    data.pending = Promise.withResolvers();
    try {
      await click('#preview-task');
      assert.ok(await evaluate(control('mode') + '.disabled'));
    } finally { data.pending.resolve(); }
    await wait('/模式.*变化/.test(document.querySelector(".dispatch-notice").innerText)');
    data.pending = null;
    assert.equal(await evaluate(control('mode') + '.value'), 'direct');
    assert.equal(await previewDisabled(), false);
    assert.equal(await evaluate('!!document.querySelector("#confirm-task")'), false);
    assert.deepEqual(inputs('dispatch'), []);
    await set('mode', 'direct');
  }
  if (isolated) {
    const identity = { workspace: source, catalogId: data.catalogId, modelKey: model.key };
    assert.ok(await previewDisabled());
    if (mode === 'workbuddy' || mode === 'cancel') {
      await click('#prepare-isolation');
      await wait('/Git|取消/.test(document.querySelector(".dispatch-notice").innerText)');
      assert.match(await evaluate('document.querySelector("#isolation-status").innerText'), mode === 'cancel' ? /取消/ : /Git/);
      assert.ok(await evaluate(`(() => {
        const r = document.querySelector('#isolation-status').getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && r.height > 0;
      })()`), '失败后创建按钮旁应能看见原因');
      assert.ok(await previewDisabled());
      assert.equal(await evaluate(control('mode') + '.value'), 'isolated');
      assert.equal(data.rows.size, 0);
      assert.deepEqual(inputs('preview'), []);
      assert.deepEqual(inputs('dispatch'), []);
      await screenshot('refused', '#prepare-isolation');
    }
    await click('#prepare-isolation');
    await wait('document.querySelector("#preview-task")?.disabled === false');
    for (const input of inputs('isolate')) assert.deepEqual(input, identity);
    assert.deepEqual(inputs('catalog_refresh'), [], '进入工作台和准备隔离目录都不会主动连接');
    if (sessionId) assert.ok(inputs('catalog').length >= 2, '创建 DSH 会话后应复读目录');
    const editor = await evaluate('document.querySelector("#task-compose").innerText');
    assert.ok(editor.includes(workspace) && editor.includes(base), '隔离准备应展示目标和基线');
    assert.equal(await evaluate(control('workspace') + '.value'), source);
    await screenshot('prepared', '#isolation-status');
    if (mode === 'cancel') {
      // Switching back does not silently reuse a temporary path or its ticket.
      await set('mode', 'direct');
      assert.equal(await evaluate(control('workspace') + '.value'), source);
      await set('mode', 'isolated');
      assert.ok(await previewDisabled());
      assert.equal(inputs('isolate').length, 2);
      await click('#task-compose .dispatch-back');
      if (await evaluate('document.querySelector("#menu")?.offsetWidth > 0')) await click('#menu');
      await click('[data-group=attention]');
      await click('#worktree-inbox');
      await click(`[data-tree-id="${taskId}"]`);
      await wait(`document.querySelector('dialog[open]')?.innerText.includes('${workspace}')`);
      assert.match(await evaluate('document.querySelector("dialog[open]").innerText'), /尚未派工/);
      assert.deepEqual(inputs('preview'), []);
      assert.deepEqual(inputs('dispatch'), []);
      assert.deepEqual(errors, []);
      return;
    }
    if (sessionId) {
      const session = data.sessions.find(item => item.sessionId === sessionId);
      for (const update of [{ workspace: source }, { workspace, running: true }, { running: false, busy: true }, { busy: false }]) {
        Object.assign(session, update);
        const previous = inputs('catalog_refresh').length;
        await click('#refresh-models');
        await wait('document.querySelector("#refresh-models")?.disabled === false');
        assert.equal(inputs('catalog_refresh').length, previous + 1);
        assert.deepEqual(inputs('catalog_refresh').at(-1), {});
        const invalid = session.workspace !== workspace || session.running === true || session.busy;
        assert.equal(await previewDisabled(), invalid, '专属会话跨目录或忙碌时应暂停核对');
        assert.equal(await evaluate(control('session') + '.value'), invalid ? '' : sessionId);
        assert.equal(await evaluate(control('mode') + '.value'), 'isolated');
        assert.deepEqual(inputs('preview'), []);
      }
    }
    if (mode === 'workbuddy') {
      data.mismatch = true;
      await click('#preview-task');
      await wait('/不符|不一致/.test(document.querySelector(".dispatch-notice").innerText)');
      assert.equal(await evaluate('!!document.querySelector("#confirm-task")'), false);
      assert.equal(await evaluate(control('mode') + '.value'), 'isolated');
      assert.deepEqual(inputs('dispatch'), []);
      data.mismatch = false;
    }
  }
  const review = async () => {
    await click('#preview-task');
    await wait('document.querySelector("#confirm-task")?.disabled === false');
    const input = inputs('preview').at(-1);
    assert.equal(input.workspace, source);
    assert.equal(input.isolationId ?? null, isolated ? taskId : null);
    assert.equal(input.catalogId, data.catalogId);
    assert.equal(input.modelKey, model.key);
    assert.equal(input.sessionId ?? null, sessionId);
    const facts = await evaluate('document.querySelector(".dispatch-review").innerText');
    assert.ok(facts.includes(source) && facts.includes(model.execution.modelId));
    if (isolated) assert.ok(facts.includes(workspace) && facts.includes(base));
    assert.deepEqual(inputs('dispatch'), []);
  };
  await review();
  await screenshot('review', '.dispatch-facts');
  const { draftId, digest } = data.draft;
  await click('#task-compose .dispatch-actions button:not(#confirm-task)');
  await wait('document.querySelector("#preview-task")?.disabled === false');
  assert.equal(await evaluate(control('workspace') + '.value'), source);
  assert.equal(await evaluate(control('mode') + '.value'), isolated ? 'isolated' : 'direct');
  await set('objective', '改为检查两种语言的欢迎语。');
  if (mode === 'dsh') {
    await click('#recommendation-refresh');
    await wait('!!document.querySelector("#recommendation-decision")');
    await set('timeoutSeconds', '180');
  }
  await review();
  if (mode === 'dsh') assert.equal(inputs('recommend').at(-1).intent.timeoutSeconds, 180);
  assert.equal(inputs('preview').at(-1).draftId, draftId);
  assert.equal(inputs('preview').at(-1).digest, digest);
  assert.equal(inputs('isolate').length, isolated ? (mode === 'workbuddy' ? 2 : 1) : 0);
  if (mode === 'dsh') {
    data.checking = Promise.withResolvers();
    try {
      await click('#confirm-task');
      await wait('/正在重新核对/.test(document.querySelector(".dispatch-notice").innerText)');
      assert.ok(await evaluate(`['#confirm-task', '#revise-task', '.dispatch-back', '#new-task']
        .every(selector => document.querySelector(selector)?.disabled)`));
      await evaluate(`for (const id of ['confirm-task', 'revise-task']) document.getElementById(id).click()`);
      assert.deepEqual(inputs('dispatch'), []);
    } finally { data.checking.resolve(); }
  } else await click('#confirm-task');
  await wait('/取消/.test(document.querySelector(".dispatch-notice").innerText)');
  if (mode === 'dsh') {
    const proof = inputs('recommend').filter(input => input.previous);
    assert.equal(proof.length, 1);
    assert.equal(proof[0].previous.digest, 'revised-digest');
  }
  assert.equal(inputs('dispatch').length, 1);
  assert.equal(await evaluate('!!document.querySelector(".dispatch-receipt")'), false);
  await click('#confirm-task');
  await wait('!!document.querySelector(".dispatch-receipt")');
  const expected = { draftId: data.draft.draftId, digest: data.draft.digest };
  assert.deepEqual(inputs('dispatch'), [expected, expected]);
  assert.ok((await evaluate('document.querySelector(".dispatch-receipt").innerText')).includes(isolated ? taskId : 'desktop-direct'));
  assert.deepEqual(errors, []);
}

await runProbe(['workbuddy', 'dsh', 'direct', 'cancel'], scenario, exercise);
