/**
 * node workbench/test/check-editor-probe.mjs [--out DIR]
 * Real workbench assets and Chromium, synthetic desktop and template storage.
 * Nothing in a check definition or a submitted draft is executed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sourceKey } from '../dispatch.mjs';
import { runProbe } from './isolation-probe.mjs';

const source = 'C:/synthetic/sample project';
const projectId = 'project-' + 'a'.repeat(32);
const tree = { source, workspace: 'C:/synthetic/wb-tree-12345', taskId: 'desktop-isolated', base: 'a1'.repeat(20), sessionId: null };
const templateId = 'tmpl-00000000-0000-4000-8000-000000000001';
const commands = [
  { executable: 'C:/synthetic/node.exe', args: ['--test', 'checks/hello world.mjs'], cwd: source,
    timeoutSeconds: 45, inputs: ['checks/hello world.mjs', 'src/欢迎.mjs'] },
  { executable: 'C:/synthetic/node.exe', args: ['check.mjs', '--lang=zh'], cwd: source + '/tools',
    timeoutSeconds: 90, inputs: ['check.mjs'] }
];
const semantic = '核对欢迎语与用户输入一致';
const models = [
  { key: 'dsh', execution: { executorId: 'dsh', connectionId: 'host', providerId: 'provider', modelId: 'fixture-dsh', reasoningEffort: 'high' }, credits: null, pricingVerified: false },
  { key: 'wb', execution: { executorId: 'workbuddy', connectionId: 'local', providerId: 'native', modelId: 'fixture-wb', reasoningEffort: null }, credits: 'x1.25', pricingVerified: true }
];

function fixture(mode) {
  const success = value => ({ ok: true, value });
  const failure = (code, message) => ({ ok: false, error: { code, message } });
  const data = {
    desktop: mode === 'mock desktop', rows: new Map(), reads: [], writes: [], tasks: [],
    inputs(action) { return data.writes.filter(item => item.action === action).map(item => item.parameters); },
    async command({ action, parameters: input }) {
      switch (action) {
        case 'latest':
        case 'recommend':
          return success(null);
        case 'catalog':
          return success({ catalogId: 'catalog-1', models, dispatchEnabled: true, errors: [],
            projects: [{ projectId, displayName: '示例项目', realPath: source, state: 'verified' }],
            sessions: [{ hostId: 'host', sessionId: 'synthetic-session', workspace: source, busy: false, attached: true }],
            policy: { version: 'policy', maxAttempts: 3, maxTimeoutSeconds: 3600 } });
        case 'productivity_catalog':
          return success({ templates: data.summary ? [data.summary] : [], issues: [], count: data.summary ? 1 : 0 });
        case 'productivity_template_save':
          if (data.cancelSave) return failure('CONFIRMATION_CANCELLED', '已取消保存。');
          data.project = structuredClone(input.template.project);
          data.summary = { templateId, kind: 'manual', name: input.template.name,
            templateVersion: (data.summary?.templateVersion ?? 0) + 1, archivedAt: null };
          return success({ template: data.summary, created: !input.templateId });
        case 'productivity_template_load':
          if (data.failLoad) return failure('TEMPLATE_INPUT_MISSING', '目标目录缺少文件 tools/check.mjs');
          if (data.holdLoad) await data.holdLoad.promise;
          return success({ name: data.summary.name, project: data.project, warnings: [] });
        case 'isolate':
          return success(data.inputs('isolate').length === 1 ?
            { ...tree, taskId: 'previous-draft', workspace: 'C:/synthetic/previous-draft' } : tree);
        case 'preview': {
          if (data.holdPreview) await data.holdPreview.promise;
          const model = models.find(item => item.key === input.modelKey);
          const taskId = input.isolationId ?? 'desktop-direct';
          data.draft = { draftId: 'draft-' + taskId, digest: 'digest-' + taskId, taskId, operationId: 'send-' + taskId,
            revision: 1, expiresAt: new Date(Date.now() + 300_000).toISOString(),
            quote: model, workspace: { realPath: input.isolationId ? tree.workspace : source }, sessionId: input.sessionId,
            ...(input.isolationId ? { isolation: { source, base: tree.base } } : {}),
            contract: { ...input, execution: model.execution,
              scope: { allowedChanges: input.allowedChanges, permittedMetadata: input.permittedMetadata },
              requiredChecks: input.checks.map(definition => ({ kind: definition.startsWith('{') ? 'command' : 'semantic', definition })) } };
          return success(data.draft);
        }
        case 'dispatch':
          data.tasks.push(structuredClone(data.draft));
          data.receipt = { requestId: data.draft.draftId, taskId: data.draft.taskId, operationId: data.draft.operationId, state: 'submitted' };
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

function matchChecks(lines) {
  const specs = lines.filter(line => line.startsWith('{'));
  assert.deepEqual(specs.map(line => JSON.parse(line)), commands);
  assert.deepEqual(lines.filter(line => !line.startsWith('{')), [semantic]);
}

async function exercise({ click, send, evaluate, wait, errors }, url, data, out, width) {
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const value = selector => evaluate(node(selector) + '.value');
  const set = async (selector, text) => {
    await wait(`${node(selector)}?.disabled === false`);
    const actual = await evaluate(`(() => {
      const control = ${node(selector)};
      control.value = ${JSON.stringify(String(text))};
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
      return control.value;
    })()`);
    assert.equal(actual, String(text), selector);
  };
  const screenshot = async (name, selector) => {
    const layout = await evaluate(`(() => {
      ${node(selector)}.scrollIntoView({ block: 'center', behavior: 'instant' });
      const controls = [...document.querySelectorAll('#task-compose :is(input,textarea,select,button,summary)')];
      return { page: document.documentElement.scrollWidth, clipped: controls.filter(control => {
        const r = control.getBoundingClientRect();
        return r.width && (r.left < -1 || r.right > innerWidth + 1);
      }).map(control => control.id || control.dataset.checkField || control.className) };
    })()`);
    assert.ok(layout.page <= width + 1, `${width}px ${name} 横向溢出`);
    assert.deepEqual(layout.clipped, []);
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(out, `${name}-${width}.png`), Buffer.from(shot.data, 'base64'));
  };
  const choose = async model => {
    await set('#compose-source', sourceKey(model.execution));
    await set('#compose-model', model.execution.modelId);
    await set('#compose-effort', model.execution.reasoningEffort ?? '__none__');
    if (model.key === 'dsh') await set('#compose-session', 'synthetic-session');
  };
  const openTemplates = async () => {
    if (!await evaluate(node('#draft-templates') + '.open')) {
      await click('#draft-templates > summary');
      await wait(`${node('#draft-template-select')}.options.length > 0 && !${node('#draft-template-select')}.disabled`);
    }
  };
  const load = async replace => {
    await openTemplates();
    await wait(`!!${node('#draft-template-select option[value="' + templateId + '"]')}`);
    await set('#draft-template-select', templateId);
    const loaded = data.inputs('productivity_template_load').length;
    await click('#draft-template-load');
    if (replace) {
      await wait(`${node('#draft-template-apply')}?.offsetWidth > 0`);
      assert.equal(data.inputs('productivity_template_load').length, loaded, '替换非空草稿必须先确认');
      await click('#draft-template-apply');
    }
  };
  const unselected = async () => {
    for (const name of ['source', 'model', 'effort', 'session']) assert.equal(await value('#compose-' + name), '');
    assert.ok(await evaluate(node('#preview-task') + '.disabled'));
  };
  await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await wait('!!document.querySelector(".task-row")');
  if (!data.desktop) {
    assert.ok(await evaluate(node('#new-task') + '.disabled'));
    assert.ok(await evaluate('!document.querySelector("#draft-template-save:enabled, #draft-template-load:enabled")'));
    assert.deepEqual(data.writes, []);
    return;
  }
  await click('#new-task');
  await wait(`${node('#compose-source')}?.disabled === false`);
  await unselected();
  // A registered identity must survive a load, and typing the same path must
  // not silently opt into that identity. Exercise both in each dispatch mode.
  const registered = width !== 390;
  const chooseProject = () => registered ? set('#compose-project', projectId) : set('#compose-workspace', source);
  await chooseProject();
  await set('#compose-title', '检查欢迎语');
  await set('#compose-objective', '修改欢迎语并核对实际输出');
  await set('#compose-allowedChanges', 'src/**');
  await set('#compose-maxAttempts', 2);
  await set('#compose-timeoutSeconds', 720);
  const semanticField = '[data-check-field="semantic"]';
  if (!await evaluate(`!!${node(semanticField)}`)) await click('#check-add-semantic');
  await set(semanticField, semantic);
  for (const command of commands) {
    await click('#check-add-command');
    for (const [field, input] of Object.entries(command))
      await set(`.check-row:last-child [data-check-field="${field}"]`, Array.isArray(input) ? input.join('\n') : input);
  }
  await choose(models[0]);
  await screenshot('fields', '[data-check-field="cwd"]');
  await click('#check-add-semantic');
  await click('#preview-task');
  await wait('/第 4 项检查/.test(document.querySelector(".check-editor [role=alert]").innerText)');
  assert.deepEqual(data.inputs('preview'), []);
  await click('.check-row:last-child button');
  await set('[data-check-field="timeoutSeconds"]', 0);
  await click('#checks-advanced');
  await wait('/超时/.test(document.querySelector(".check-editor [role=alert]").innerText)');
  assert.equal(await value('[data-check-field="timeoutSeconds"]'), '0');
  await set('[data-check-field="timeoutSeconds"]', commands[0].timeoutSeconds);
  await click('#checks-advanced');
  const original = await value('#compose-checks');
  matchChecks(original.split(/\r?\n/));
  await set('#compose-checks', '{"executable":');
  await click('#checks-advanced');
  assert.ok(await evaluate(node('#compose-checks') + '.offsetWidth > 0'));
  assert.equal(await value('#compose-checks'), '{"executable":');
  await click('#preview-task');
  await wait('/JSON 无效/.test(document.querySelector(".check-editor [role=alert]").innerText)');
  assert.deepEqual(data.inputs('preview'), []);
  await screenshot('invalid-json', '#compose-checks');
  await set('#compose-checks', original);
  await click('#checks-advanced');
  assert.equal(await value(semanticField), semantic);
  assert.equal(await value('[data-check-field="args"]'), commands[0].args.join('\n'));
  await openTemplates();
  await set('#draft-template-name', '欢迎语检查');
  data.cancelSave = true;
  await click('#draft-template-save');
  await wait('/已取消保存/.test(document.querySelector("#draft-template-status").innerText)');
  assert.equal(await value('#compose-objective'), '修改欢迎语并核对实际输出');
  assert.equal(await value('#compose-session'), 'synthetic-session');
  assert.equal(data.project, undefined);
  data.cancelSave = false;
  await click('#draft-template-save');
  await wait(`!!${node('#draft-template-select option[value="' + templateId + '"]')}`);
  const saved = data.inputs('productivity_template_save').at(-1);
  assert.deepEqual(Object.keys(saved), ['template']);
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-session|fixture-dsh|modelKey|authorization|confirmationId|draftId|taskId|projectId/);
  assert.equal(saved.template.name, '欢迎语检查');
  assert.deepEqual(data.project.scope.allowedChanges, ['src/**']);
  assert.equal(data.project.maxAttempts, 2);
  assert.equal(data.project.timeoutSeconds, 720);
  matchChecks(data.project.requiredChecks.map(item => item.definition));
  await set('#compose-title', '保留当前草稿');
  data.failLoad = true;
  await load(true);
  await wait('document.querySelector("#task-compose").innerText.includes("tools/check.mjs")');
  assert.equal(await value('#compose-title'), '保留当前草稿');
  assert.equal(await value('#compose-session'), 'synthetic-session');
  await screenshot('load-error', '#draft-template-load');
  data.failLoad = false;
  data.holdLoad = Promise.withResolvers();
  try {
    await load(true);
    await wait('document.querySelector("#draft-template-load").disabled');
    await set('#compose-objective', '等待载入时新增的内容');
  } finally { data.holdLoad.resolve(); }
  await wait('/已变化/.test(document.querySelector("#draft-template-status").innerText)');
  data.holdLoad = null;
  assert.equal(await value('#compose-objective'), '等待载入时新增的内容');
  assert.equal(await value('#compose-title'), '保留当前草稿');
  assert.equal(await value('#compose-session'), 'synthetic-session');
  assert.deepEqual(data.inputs('preview'), []);

  for (const isolated of [false, true]) {
    if (isolated) {
      await click('.dispatch-receipt button.text-button');
      await wait(`${node('#compose-source')}?.disabled === false`);
      await unselected();
      await chooseProject();
    }
    await load(!isolated);
    await wait(`${node('#compose-title')}?.value === '检查欢迎语'`);
    await unselected();
    assert.deepEqual(data.inputs('productivity_template_load').at(-1), { templateId, workspace: source });
    assert.equal(await value('#compose-project'), registered ? projectId : '');
    assert.equal(await value('#compose-workspace'), source);
    assert.equal(await value('#compose-allowedChanges'), 'src/**');
    assert.equal(await value('#compose-timeoutSeconds'), '720');
    assert.equal(await value('#compose-maxAttempts'), '2');
    assert.equal(await value(semanticField), semantic);
    assert.equal(await value('[data-check-field="args"]'), commands[0].args.join('\n'));
    if (isolated) {
      await set('#compose-mode', 'isolated');
      await choose(models[1]);
      await click('#prepare-isolation');
      await wait('/previous-draft/.test(document.querySelector("#isolation-status").innerText)');
      await load(true);
      await wait(`${node('#compose-source')}?.value === ''`);
      await unselected();
      assert.equal(await value('#compose-mode'), 'isolated');
      assert.doesNotMatch(await evaluate(node('#isolation-status') + '.innerText'), /previous-draft/);
    }
    await set('#compose-objective', isolated ? '第二份任务的目标' : '第一份任务的目标');
    if (isolated) {
      await openTemplates();
      await click('#draft-template-update');
      await wait('/已保存.*第 2 版/.test(document.querySelector("#draft-template-status").innerText) && document.querySelector("#draft-template-update")?.disabled === false');
      assert.equal(data.inputs('productivity_template_save').at(-1).templateId, templateId);
      assert.equal(data.project.objectiveTemplate, '第二份任务的目标');
      assert.equal(data.tasks[0].contract.objective, '第一份任务的目标');
    }
    await choose(models[1]);
    if (isolated) {
      assert.ok(await evaluate(node('#preview-task') + '.disabled'), '重新载入后不能使用旧隔离目录');
      await click('#prepare-isolation');
    } else {
      data.holdPreview = Promise.withResolvers();
      const objective = await value('#compose-objective');
      try {
        await click('#preview-task');
        await wait('document.querySelector("#preview-task").closest("form").inert');
        // User focus is blocked. A late programmatic edit still must invalidate the response.
        assert.ok(await evaluate(`(${node('#compose-objective')}.focus(), document.activeElement !== ${node('#compose-objective')})`));
        await set('#compose-objective', '待核对期间发生变化');
      } finally { data.holdPreview.resolve(); }
      await wait('/草稿有变化/.test(document.querySelector(".dispatch-notice").innerText)');
      data.holdPreview = null;
      assert.equal(await value('#compose-objective'), '待核对期间发生变化');
      assert.ok(await evaluate('!document.querySelector("#confirm-task")'));
      assert.deepEqual(data.inputs('dispatch'), []);
      await set('#compose-objective', objective);
    }
    await click('#preview-task');
    await wait(`${node('#confirm-task')}?.disabled === false`);
    const input = data.inputs('preview').at(-1);
    matchChecks(input.checks);
    assert.equal(input.sessionId, null);
    assert.equal(input.modelKey, 'wb');
    assert.equal(input.templateId, templateId);
    assert.equal(input.projectId, registered ? projectId : null);
    assert.equal(input.workspace, registered ? null : source);
    assert.equal(input.isolationId ?? null, isolated ? tree.taskId : null);
    assert.equal(input.draftId, undefined);
    assert.equal(data.inputs('dispatch').length, Number(isolated));
    await click('#confirm-task');
    await wait('!!document.querySelector(".dispatch-receipt")');
  }
  assert.deepEqual(data.tasks.map(task => task.taskId), ['desktop-direct', 'desktop-isolated']);
  assert.deepEqual(data.tasks.map(task => task.workspace.realPath), [source, tree.workspace]);
  assert.equal(data.inputs('isolate').length, 2);
  for (const input of data.inputs('isolate')) assert.equal(input.projectId, registered ? projectId : undefined);
  assert.deepEqual(errors, []);
}

await runProbe(['read-only', 'mock desktop'], fixture, exercise);
