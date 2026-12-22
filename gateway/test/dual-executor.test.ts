import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveLaunch } from '../scripts/dual-executor.mjs';

test('shared configuration and failures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dual-executor-'));
  try {
    const database = path.join(dir, 'tasks.sqlite');
    const runs = path.join(dir, 'runs');
    const configDir = path.join(dir, 'native');
    const config = path.join(dir, 'config.json');
    const serviceConfig = path.join(dir, 'service.json');
    fs.writeFileSync(database, '');
    fs.mkdirSync(configDir);
    fs.writeFileSync(config, JSON.stringify({ database, runs, configDir, serviceConfig }));
    const expected = {
      WORKBUDDY_SERVICE_CONFIG: serviceConfig,
      WORKBUDDY_DB_FILE: database,
      WORKBUDDY_RUNS_DIR: runs,
      WORKBUDDY_CONFIG_DIR: configDir,
      WORKBUDDY_BACKEND: 'desktop-queue',
      WORKBUDDY_DSH_ENABLED: '1',
      WORKBUDDY_ISOLATED_SERVICE: '1'
    };
    assert.deepEqual(resolveLaunch(config), expected);
    fs.writeFileSync(config, JSON.stringify({ database, runs, configDir, serviceConfig, executable: process.execPath, requiredFreeModel: 'hy4flash-free' }));
    assert.deepEqual(resolveLaunch(config), { ...expected, WORKBUDDY_CLI_ELECTRON: process.execPath, WORKBUDDY_REQUIRED_FREE_MODEL: 'hy4flash-free' });
    fs.writeFileSync(config, JSON.stringify({ database, runs, configDir, serviceConfig }));
    const run = (...args) => spawnSync(process.execPath, [path.resolve('scripts/dual-executor.mjs'), ...args], { encoding: 'utf8' });
    const inspected = run('inspect', config);
    assert.equal(inspected.status, 0);
    assert.deepEqual(JSON.parse(inspected.stdout), expected);
    assert.notEqual(run('desktop', config, '--invalid').status, 0);
    assert.notEqual(run('call', config, 'invalid').status, 0);
    assert.notEqual(run('plan', config, '--invalid').status, 0);
    assert.notEqual(run('invalid', config).status, 0);
    fs.writeFileSync(serviceConfig, JSON.stringify({ dbFile: path.join(dir, 'other.sqlite') }));
    assert.throws(() => resolveLaunch(config), /BRIDGE_DATABASE_MISMATCH/);
    assert.notEqual(run('inspect', config).status, 0);
    fs.writeFileSync(serviceConfig, JSON.stringify({ dbFile: database }));
    assert.deepEqual(resolveLaunch(config), expected);
    fs.unlinkSync(database);
    assert.throws(() => resolveLaunch(config), /does not exist/);
    assert.notEqual(run('inspect', config).status, 0);
    fs.writeFileSync(config, JSON.stringify({ database: 'relative', runs, configDir, serviceConfig }));
    assert.throws(() => resolveLaunch(config), /absolute/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
