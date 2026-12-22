#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

export function resolveLaunch(configFile) {
  if (!path.isAbsolute(configFile)) throw new Error('Configuration path must be absolute');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const keys = ['database', 'runs', 'configDir', 'serviceConfig'];
  if (Object.keys(config).some(key => ![...keys, 'executable', 'requiredFreeModel'].includes(key)) || keys.some(key => typeof config[key] !== 'string' || !path.isAbsolute(config[key])) || (config.executable !== undefined && (typeof config.executable !== 'string' || !path.isAbsolute(config.executable) || !fs.existsSync(config.executable) || !fs.statSync(config.executable).isFile())) || (config.requiredFreeModel !== undefined && (typeof config.requiredFreeModel !== 'string' || !config.requiredFreeModel.trim()))) {
    throw new Error('Configuration requires absolute database, runs, configDir and serviceConfig paths; executable, when supplied, must be an existing absolute file');
  }
  if (!fs.existsSync(config.database)) throw new Error('Task database does not exist');
  if (!fs.statSync(config.database).isFile()) throw new Error('Task database must be a file');
  if (!fs.existsSync(config.configDir) || !fs.statSync(config.configDir).isDirectory()) throw new Error('Native config directory does not exist');
  if (fs.existsSync(config.serviceConfig)) {
    const registration = JSON.parse(fs.readFileSync(config.serviceConfig, 'utf8'));
    if (typeof registration.dbFile !== 'string' || !path.isAbsolute(registration.dbFile)) throw new Error('Invalid service registration database');
    if (path.resolve(registration.dbFile).toLowerCase() !== path.resolve(config.database).toLowerCase()) throw new Error('BRIDGE_DATABASE_MISMATCH: service registration database differs from selected task database');
  }
  return {
    WORKBUDDY_SERVICE_CONFIG: path.resolve(config.serviceConfig),
    WORKBUDDY_DB_FILE: path.resolve(config.database),
    WORKBUDDY_RUNS_DIR: path.resolve(config.runs),
    WORKBUDDY_CONFIG_DIR: path.resolve(config.configDir),
    WORKBUDDY_BACKEND: 'desktop-queue',
    WORKBUDDY_DSH_ENABLED: '1',
    WORKBUDDY_ISOLATED_SERVICE: '1',
    ...(config.executable ? { WORKBUDDY_CLI_ELECTRON: path.resolve(config.executable) } : {}),
    ...(config.requiredFreeModel ? { WORKBUDDY_REQUIRED_FREE_MODEL: config.requiredFreeModel.trim() } : {})
  };
}
async function main() {
  const [mode, configFile, ...args] = process.argv.slice(2);
  if (!['mcp', 'desktop', 'inspect', 'plan', 'call', 'service', 'recovery', 'master'].includes(mode) || !configFile || (['mcp', 'inspect'].includes(mode) && args.length)) throw new Error('Usage: node scripts/dual-executor.mjs <mcp|desktop|inspect|plan|call|service|recovery|master> <absolute-config.json> [arguments]');
  const settings = resolveLaunch(configFile);
  if (mode === 'inspect') { console.log(JSON.stringify(settings)); return; }
  Object.assign(process.env, settings);
  if (mode === 'mcp') { await import('../dist/server.js'); return; }
  if (mode === 'plan' || mode === 'call' || mode === 'service' || mode === 'recovery' || mode === 'master') {
    const script = mode === 'recovery' ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'recovery-cli.js') : path.join(path.dirname(fileURLToPath(import.meta.url)), mode === 'master' ? 'master-tasks.mjs' : mode === 'plan' ? 'plan.mjs' : mode === 'call' ? 'workbuddy-call.mjs' : 'service-control.mjs');
    const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit', env: process.env, cwd: path.dirname(path.dirname(script)), windowsHide: true });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (status, signal) => resolve(status ?? (signal ? 1 : 0))); });
    process.exitCode = code;
    return;
  }
  const { openWorkbench } = await import('./open-workbench.mjs');
  const result = await openWorkbench(args);
  console.log(JSON.stringify(result));
  if (result.opened === false) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
