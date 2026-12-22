#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readServiceRegistration } from '../dist/persistent-service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configFile = process.env.WORKBUDDY_SERVICE_CONFIG;
const database = process.env.WORKBUDDY_DB_FILE;
const stateFile = path.join(root, 'data', 'persistent-service-status.json');
const lockFile = path.join(root, 'data', 'manual-service-start.lock');
const action = process.argv[2];

if (!['start', 'status'].includes(action) || process.argv.length !== 3 || !configFile || !database) {
  throw Error('Usage through dual-executor: service <config> <start|status>');
}
const reg = readServiceRegistration(configFile);
if (!reg) throw Error('Service registration does not exist; prepare an authorized native task first.');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
if (!same(reg.dbFile, database) || !same(reg.projectDir, root)) {
  throw Error('Service registration does not match this database and runtime.');
}

function state() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}
function verifyProcess(s) {
  if (process.platform !== 'win32') throw Error('Service process identity verification is unavailable on this platform.');
  const command = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${s.pid}'; if ($null -eq $p) { exit 2 }; @{exe=$p.ExecutablePath; commandLine=$p.CommandLine; created=$p.CreationDate.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`;
  let proc;
  try {
    proc = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 10000, windowsHide: true }));
  } catch {
    throw Error('Cannot verify the live service process identity; refusing reuse or another start.');
  }
  const cmd = String(proc.commandLine ?? '').toLowerCase().replaceAll('/', '\\');
  const script = path.join(root, 'dist', 'service-cli.js').toLowerCase();
  const config = path.resolve(configFile).toLowerCase();
  const started = Date.parse(s.startedAt);
  const created = Date.parse(proc.created);
  if (!same(proc.exe, reg.nodeBin) || !cmd.includes(script) || !cmd.includes(config) ||
      !/\srun\s+--config\s/i.test(cmd) || s.sessionId !== reg.sessionId ||
      !Number.isFinite(started) || !Number.isFinite(created) || started < created || started - created > 30000) {
    throw Error('The live PID does not match this service registration and heartbeat; refusing reuse or another start.');
  }
}
function inspect() {
  const s = state();
  if (!s) return { running: false };
  const live = alive(s.pid);
  const updated = Date.parse(s.updatedAt);
  const started = Date.parse(s.startedAt);
  const age = Date.now() - updated;
  const fresh = Number.isFinite(updated) && Number.isFinite(started) && age >= 0 && age < 15000 && updated >= started;
  if (live && !same(s.dataRoot, path.dirname(database))) {
    throw Error('A live service heartbeat belongs to another database; refusing to start.');
  }
  if (live && !fresh) throw Error('A service PID is alive but its heartbeat is stale or invalid; refusing to start another.');
  if (live) verifyProcess(s);
  return { running: live && fresh, pid: s.pid, updatedAt: s.updatedAt, status: s.status, dataRoot: s.dataRoot };
}

if (action === 'status') {
  console.log(JSON.stringify(inspect()));
  process.exit();
}
fs.mkdirSync(path.dirname(lockFile), { recursive: true });
let lock;
try {
  lock = fs.openSync(lockFile, 'wx');
} catch (error) {
  if (error.code === 'EEXIST') throw Error('A service start is already in progress or its lock needs inspection; refusing another start.');
  throw error;
}
let preserveLock = false;
try {
  const prior = inspect();
  if (prior.running) {
    console.log(JSON.stringify({ ...prior, reused: true }));
  } else {
    const child = spawn(reg.nodeBin, [path.join(root, 'dist', 'service-cli.js'), 'run', '--config', configFile], {
      cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: process.env
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    preserveLock = true;
    let observed;
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const s = state();
      if (s?.pid === child.pid) {
        observed = inspect();
        break;
      }
      if (!alive(child.pid)) {
        preserveLock = false;
        throw Error('Service exited before writing its heartbeat.');
      }
    }
    if (!observed?.running) {
      preserveLock = true;
      throw Error(`Service started as PID ${child.pid}, but its heartbeat was not confirmed; inspect before retrying. Start lock preserved.`);
    }
    preserveLock = false;
    console.log(JSON.stringify({ ...observed, reused: false }));
  }
} finally {
  fs.closeSync(lock);
  if (!preserveLock) fs.unlinkSync(lockFile);
}
