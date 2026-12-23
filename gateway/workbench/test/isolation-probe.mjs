/**
 * Run with Node 24: node workbench/test/isolation-probe.mjs [--out DIR].
 * Exercise the shipped HTTP assets in Chromium against a synthetic task ledger.
 * First without a desktop bridge, then with a simulated confirmation response.
 * No real project, settings or model are consulted.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { serveWorkbenchAsset } from '../../src/workbench-assets.ts';
import { DemoSource } from '../demo-source.mjs';

const endpoint = '/workbench/v1/panel/worktrees';
const base = 'ab'.repeat(20);
const file = 'src/welcome.mjs';
const marker = '<strong>合成差异</strong>';
const diff = `diff --git a/${file} b/${file}
new file mode 100644
--- /dev/null
+++ b/${file}
@@ -0,0 +1 @@
+${marker}
`;

function ledger(desktop = false) {
  const rows = new Map();
  function add(taskId, stage = 'open', taskState = 'accepted', overrides = {}) {
    const workspace = 'C:/synthetic/wb-tree-' + taskId;
    const source = 'C:/synthetic/测试项目-' + taskId;
    const previewId = createHash('sha256').update(taskId).digest('hex');
    const preview = stage === 'open' && {
      previewId, changes: [{ file, kind: 'added' }], diff, diffFiles: [file], diffIssue: null, conflicts: [],
      canAdopt: true, canDiscard: true, adoptionBlocker: null
    };
    const receipt = stage === 'cleanup' || stage === 'closed' ? {
      taskId, decision: 'adopt', previewId, files: [file], filesDigest: 'da'.repeat(32),
      resolvedAt: '2026-12-23T08:00:00.000Z', cleanupPending: stage === 'cleanup',
      cleanupCode: stage === 'cleanup' ? 'EBUSY' : undefined
    } : null;
    rows.set(taskId, { taskId, stage, taskState, workspace, source, base: stage === 'closed' ? null : base,
      receipt, decision: receipt?.decision ?? null, ...preview, ...overrides });
  }
  add('demo-task-4');
  add('locked', 'cleanup');
  add('draft', 'open', null, { diff: '', changes: [], canAdopt: false, adoptionBlocker: 'WORKTREE_EMPTY' });
  add('conflict', 'open', 'accepted', { canAdopt: false, adoptionBlocker: 'WORKTREE_CONFLICT', conflicts: [file] });
  add('binary', 'open', 'accepted', { canAdopt: false, adoptionBlocker: 'WORKTREE_CONFLICT', conflicts: ['INCOMPLETE_TEXT_DIFF'], diff: '', diffIssue: 'binary' });
  add('interrupted', 'resolving');
  function finish(taskId = 'demo-task-4', decision = 'adopt') {
    add(taskId, 'closed', rows.get(taskId).taskState);
    const result = rows.get(taskId);
    result.decision = result.receipt.decision = decision;
    return { taskId, stage: 'closed', decision, cleanupPending: false };
  }
  return { rows, finish, reads: [], writes: [], unavailable: false, desktop };
}

async function simulateCommand(request, response, data, json) {
  let text = '';
  for await (const chunk of request) text += chunk;
  const body = JSON.parse(text);
  data.writes.push(body);
  if (data.command) return json(await data.command(body));
  const { taskId, action } = body.parameters ?? {};
  if (body.action !== 'worktree' || !data.rows.has(taskId)) return json({ ok: false }, 400);
  if (data.reply === 'cancel')
    return json({ ok: false, error: { code: 'CONFIRMATION_CANCELLED', message: '已取消本次操作。' } });
  if (data.reply === 'stale') {
    data.rows.get(taskId).previewId = 'cd'.repeat(32);
    return json({ ok: false, error: { code: 'WORKTREE_STALE', message: '请重新读取预览。' } });
  }
  // The WebView2 command is intercepted before the network. Start a response
  // before breaking our mock connection so Chromium cannot transparently
  // replay a request on a stale HTTP keep-alive connection.
  if (data.reply === 'lost' || data.reply === 'unknown') {
    if (data.reply === 'lost') data.finish(taskId, action);
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': 128 });
    response.write('{"ok":');
    await sleep(180);
    return response.destroy();
  }
  const decision = action === 'cleanup' ? data.rows.get(taskId).receipt.decision : action;
  const result = data.finish(taskId, decision);
  return json({ ok: true, value: result });
}

async function serve(data) {
  const demo = new DemoSource();
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    function json(body, status = 200) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    }
    if (data.desktop && request.method === 'POST' && pathname === '/workbench/desktop/command')
      return simulateCommand(request, response, data, json);
    if (request.method !== 'GET') {
      data.writes.push(pathname);
      return json({ ok: false }, 405);
    }
    if (serveWorkbenchAsset(pathname, response)) return;
    if (pathname === '/workbench/v1/health') return json(await demo.health());
    if (pathname === '/workbench/v1/resources/capacity') return json(await demo.capacity());
    if (pathname === '/workbench/v1/panel/tasks') return json(await demo.list());
    if (pathname.startsWith('/workbench/v1/panel/tasks/')) return json(await demo.task(pathname.split('/').at(-1)));
    if (pathname === '/workbench/desktop/capabilities')
      return json({ ok: true, value: { available: data.desktop, controls: false, worktrees: data.desktop, catalogRefresh: data.desktop } });
    if (pathname === '/workbench/v1/embed') return json({ ok: true, value: { panel: null } });
    if (pathname === endpoint) {
      if (data.unavailable) return json({ ok: false, error: { code: 'READ_FAILED', message: '隔离记录读取失败' } }, 503);
      const items = Array.from(data.rows.values(), ({ taskId, stage, taskState, source, workspace, decision }) =>
        ({ taskId, stage, taskState, source, workspace, decision }));
      return json({ ok: true, value: { items } });
    }
    if (pathname.startsWith(endpoint + '/')) {
      const id = pathname.slice(endpoint.length + 1);
      data.reads.push(id);
      if (data.rows.has(id)) return json({ ok: true, value: data.rows.get(id) });
    }
    return json({ ok: false }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function until(check, label) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await check();
    if (result) return result;
    await sleep(75);
  }
  throw new Error('等待超时 · ' + label);
}

// A disposable profile and an OS-assigned port keep this probe separate from
// any running browser. Use the same Node WebSocket CDP API as page-layout-probe.
async function connect(profile, child) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  const target = await until(async () => {
    if (child.exitCode !== null) throw new Error('Chromium 提前退出');
    if (!fs.existsSync(portFile)) return;
    const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    if (!port) return;
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
    return (await response.json()).find(item => item.type === 'page');
  }, '启动 Chromium');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');
  const errors = [];
  let next = 0;
  const requests = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    requests.get(message.id)?.(message);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => reject(new Error('CDP 超时 · ' + method)), 10000);
    requests.set(id, message => {
      clearTimeout(timer);
      requests.delete(id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  try { await send('Runtime.enable'); } catch (error) { socket.close(); throw error; }
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const click = async (selector, count = 1) => {
    const point = await until(() => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.width && r.height && el.contains(document.elementFromPoint(x, y))) return { x, y };
    })()`), selector);
    for (let clickCount = 1; clickCount <= count; clickCount++)
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount });
  };
  function close() {
    // Chromium may close the socket before it answers Browser.close. Wait for
    // the specific child process below, not a CDP response or a fixed delay.
    if (socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
    socket.close();
  }
  return { send, evaluate, click, errors, close };
}

async function exercise(browser, url, data, out, width) {
  const { send, evaluate, click } = browser;
  const wait = expression => until(() => evaluate(expression), expression);
  const row = id => `[data-tree-id="${id}"]`;
  const dialog = 'document.querySelector("dialog[open]")';
  const content = `${dialog}?.innerText`;
  const screenshot = async label => {
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth + 1 &&
      ${dialog}.scrollWidth <= ${dialog}.clientWidth + 1 &&
      [...${dialog}.querySelectorAll('button, summary')].every(el => {
        const box = el.getBoundingClientRect();
        return !box.width || box.left >= -1 && box.right <= innerWidth + 1;
      })`), true, label + ' 横向溢出');
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(out, `${label}-${width}.png`), Buffer.from(shot.data, 'base64'));
  };
  const open = async () => {
    if (await evaluate('document.querySelector("#menu")?.offsetWidth > 0')) await click('#menu');
    await click('[data-group=attention]');
    await click('#worktree-inbox');
  };
  await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await wait('document.querySelector(".task-row") !== null');
  const hiddenInbox = () => evaluate('document.querySelector("#worktree-inbox").getClientRects().length === 0');
  assert.ok(await hiddenInbox());
  await open();
  await wait('document.querySelectorAll("[data-tree-id]").length === 6');
  if (data.desktop) {
    await exerciseDecisions({ click, wait, evaluate, row, content, screenshot }, data);
    assert.deepEqual(browser.errors, []);
    return;
  }
  const before = await evaluate('Number(document.querySelector("#attention-count").textContent)');
  assert.deepEqual(data.reads, [], '摘要列表不能触发预览');
  const label = id => evaluate(`document.querySelector('${row(id)}').innerText`);
  assert.match(await label('demo-task-4'), /待采纳/);
  assert.match(await label('locked'), /清理/);
  assert.doesNotMatch(await label('locked'), /待采纳/);
  assert.match(await label('draft'), /未派工/);
  await screenshot('inbox');
  await click(row('demo-task-4'));
  await click('.tree-files details summary');
  await wait('document.querySelector(".tree-files details[open] pre")?.offsetWidth > 0');
  assert.deepEqual(data.reads, ['demo-task-4']);
  assert.ok(await evaluate(`document.querySelector('.tree-files pre').textContent.includes(${JSON.stringify(marker)})`));
  assert.equal(await evaluate('document.querySelector(".tree-files pre strong") !== null'), false);
  assert.doesNotMatch(await evaluate(content), /确认采纳|确认放弃|重试清理/);
  assert.ok(await evaluate('!document.querySelector("#tree-adopt, #tree-discard, #tree-cleanup")'));
  await screenshot('diff');

  data.finish();
  await click('#tree-refresh');
  await wait(`/已采纳/.test(${content}) && !document.querySelector('.tree-files pre')`);
  await click('#tree-close');
  await click('#worktree-inbox');
  await wait('document.querySelectorAll("[data-tree-id]").length === 5');
  assert.equal(await evaluate('Number(document.querySelector("#attention-count").textContent)'), before - 1);
  assert.equal(await evaluate(`Boolean(document.querySelector('${row('demo-task-4')}'))`), false);
  await click('#tree-history');
  await click(row('demo-task-4'));
  await wait(`/已采纳/.test(${content}) && ${content}.includes('${file}')`);
  await click('#tree-close');
  for (const [id, message] of [['locked', /已采纳/], ['conflict', /冲突/], ['binary', /二进制/], ['draft', /没有文件变化/], ['interrupted', /核对/]]) {
    await click('#worktree-inbox');
    await click(row(id));
    await wait(`${message}.test(${content}) && ${content}.includes('${data.rows.get(id).workspace}')`);
    assert.ok(await evaluate('!document.querySelector("#tree-adopt, #tree-discard, #tree-cleanup")'));
    if (id === 'conflict' || id === 'locked') assert.ok((await evaluate(content)).includes(file));
    if (id === 'binary') assert.doesNotMatch(await evaluate(content), /没有文件变化/);
    if (id === 'conflict') await screenshot('conflict');
    await click('#tree-close');
  }
  data.unavailable = true;
  await click('#worktree-inbox');
  await wait(`/失败|无法|错误/.test(${content})`);
  assert.doesNotMatch(await evaluate(content), /全部处理完毕/);
  await screenshot('error');
  data.unavailable = false;
  await click('#tree-refresh');
  await wait('document.querySelectorAll("[data-tree-id]").length === 5 && !document.querySelector("dialog [role=alert]")');
  await click('#tree-close');
  await evaluate('document.querySelector("#data-source").value = "demo"; document.querySelector("#data-source").dispatchEvent(new Event("change"))');
  await wait('document.querySelector("#source-badge").textContent === "演示数据"');
  assert.ok(await hiddenInbox());
  assert.deepEqual(data.writes, [], '普通浏览器不得发送写请求');
  assert.deepEqual(browser.errors, []);
}

async function exerciseDecisions({ click, wait, evaluate, row, content, screenshot }, data) {
  const expected = [];
  const expectCommand = (taskId, action) => {
    const tree = data.rows.get(taskId);
    const previewId = action === 'cleanup' ? tree.receipt.previewId : tree.previewId;
    expected.push({ action: 'worktree', parameters: { taskId, action, previewId } });
  };
  const next = async id => {
    await click('#tree-close');
    await click('#worktree-inbox');
    await click(row(id));
  };
  const noDecision = '!document.querySelector("#tree-adopt:enabled, #tree-discard:enabled, #tree-cleanup:enabled")';
  const receipt = decision => wait(`/${decision}/.test(${content}) && /已清理/.test(${content}) && ${noDecision}`);

  await click(row('demo-task-4'));
  expectCommand('demo-task-4', 'adopt');
  data.reply = 'stale';
  await click('#tree-adopt');
  await wait(`/旧确认已失效/.test(${content}) && !!document.querySelector('#tree-adopt:enabled')`);
  assert.deepEqual(data.writes, expected, '旧确认不能自动重放');
  await click('.tree-files details summary');
  await wait('document.querySelector(".tree-files details[open] pre")?.offsetWidth > 0');
  await screenshot('adopt');
  expectCommand('demo-task-4', 'adopt');
  data.reply = 'lost';
  const reads = data.reads.length;
  await click('#tree-adopt', 2);
  await receipt('已采纳');
  assert.ok(data.reads.slice(reads).includes('demo-task-4'), '断线后应先回读回执');
  assert.deepEqual(data.writes, expected, '双击与断线均不能重放采纳');

  await next('conflict');
  await wait(`/冲突文件/.test(${content})`);
  assert.ok(await evaluate('!document.querySelector("#tree-adopt:enabled")'));
  assert.match(await evaluate(content), /临时和忽略文件/);
  await screenshot('discard');
  data.reply = 'cancel';
  expectCommand('conflict', 'discard');
  await click('#tree-discard');
  await wait(`/取消/.test(${content}) && !!document.querySelector('#tree-discard:enabled')`);
  assert.equal(data.rows.get('conflict').stage, 'open');
  assert.deepEqual(data.writes, expected);
  data.reply = 'ok';
  expectCommand('conflict', 'discard');
  await click('#tree-discard');
  await receipt('已放弃');
  assert.deepEqual(data.writes, expected);

  await next('locked');
  await wait(`/待清理/.test(${content}) && !!document.querySelector('#tree-cleanup:enabled')`);
  assert.ok(await evaluate('!document.querySelector("#tree-adopt:enabled, #tree-discard:enabled")'));
  expectCommand('locked', 'cleanup');
  await click('#tree-cleanup');
  await receipt('已采纳');
  assert.deepEqual(data.writes, expected, '只允许重试原决定的清理');

  await next('draft');
  data.reply = 'unknown';
  expectCommand('draft', 'discard');
  const before = data.reads.length;
  await click('#tree-discard');
  await until(() => data.reads.slice(before).includes('draft'), '查询断线期间的决定');
  await wait(`/操作结果尚未确认/.test(${content}) && ${noDecision}`);
  await screenshot('uncertain');
  await next('draft');
  await wait(`/操作结果尚未确认/.test(${content}) && ${noDecision}`);
  assert.deepEqual(data.writes, expected);
  data.finish('draft', 'discard');
  await click('#tree-refresh');
  await receipt('已放弃');
  assert.deepEqual(data.writes, expected, '结果未知时刷新不得重放决定');
  await click('#tree-close');
}

export async function runProbe(modes, setup, exerciseScenario) {
  const executable = process.env.WORKBUDDY_PAGE_PROBE_BROWSER ||
    ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(file => fs.existsSync(file));
  if (!executable || !fs.existsSync(executable)) throw new Error('请用 WORKBUDDY_PAGE_PROBE_BROWSER 指定 Chromium 程序');
  const index = process.argv.indexOf('--out');
  const out = index > 0 ? path.resolve(process.argv[index + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'wb-isolation-shots-'));
  fs.mkdirSync(out, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-isolation-browser-'));
  const child = spawn(executable, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let browser;
  const widths = [1280, 390, 320];
  try {
    browser = await connect(profile, child);
    browser.wait = expression => until(() => browser.evaluate(expression), expression);
    for (const mode of modes) for (const width of widths) {
      const data = setup(mode);
      const server = await serve(data);
      try {
        await exerciseScenario(browser, `http://127.0.0.1:${server.address().port}/workbench/`, data, out, width);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    }
  } catch (error) {
    if (browser) console.error(out, await browser.evaluate('document.body.innerText.slice(-480)').catch(() => ''));
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      // Let the browser flush and release its disposable Windows profile.
      // On a failed startup or a stalled close, stop only our own child.
      const fallback = setTimeout(() => child.kill(), 5000);
      try {
        if (browser) browser.close();
        else child.kill();
        await exited;
      } finally { clearTimeout(fallback); }
    }
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
  console.log(JSON.stringify({ ok: true, widths, out, source: 'synthetic HTTP + Chromium', modes }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename)
  await runProbe(['read-only', 'mock desktop'], mode => ledger(mode === 'mock desktop'), exercise);
