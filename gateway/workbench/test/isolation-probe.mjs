/**
 * Run with Node 24: node workbench/test/isolation-probe.mjs [--out DIR].
 * Exercise the shipped HTTP assets in Chromium, with a synthetic task ledger
 * and no desktop bridge. No real project, settings or model are consulted.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

function ledger() {
  const rows = new Map();
  function add(taskId, stage = 'open', taskState = 'accepted', overrides = {}) {
    const workspace = 'C:/synthetic/wb-tree-' + taskId;
    const source = 'C:/synthetic/测试项目-' + taskId;
    const previewId = 'ba'.repeat(32);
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
  return { rows, finish: () => add('demo-task-4', 'closed'), reads: [], writes: [], unavailable: false };
}

async function serve(data) {
  const demo = new DemoSource();
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    function json(body, status = 200) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    }
    if (request.method !== 'GET') {
      data.writes.push(pathname);
      return json({ ok: false }, 405);
    }
    if (serveWorkbenchAsset(pathname, response)) return;
    if (pathname === '/workbench/v1/health') return json(await demo.health());
    if (pathname === '/workbench/v1/resources/capacity') return json(await demo.capacity());
    if (pathname === '/workbench/v1/panel/tasks') return json(await demo.list());
    if (pathname.startsWith('/workbench/v1/panel/tasks/')) return json(await demo.task(pathname.split('/').at(-1)));
    if (pathname === '/workbench/desktop/capabilities') return json({ ok: true, value: { available: false, controls: false } });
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
  const click = async selector => {
    const point = await until(() => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.width && r.height && el.contains(document.elementFromPoint(x, y))) return { x, y };
    })()`), selector);
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  };
  return { send, evaluate, click, errors, close: () => socket.close() };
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
  for (const width of widths) {
    const data = ledger();
    const server = await serve(data);
    try {
      await exercise(browser, `http://127.0.0.1:${server.address().port}/workbench/`, data, out, width);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
  console.log(JSON.stringify({ ok: true, widths, out, source: 'synthetic HTTP + Chromium' }));
} catch (error) {
  if (browser) console.error(out, await browser.evaluate('document.body.innerText.slice(-480)').catch(() => ''));
  throw error;
} finally {
  browser?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
