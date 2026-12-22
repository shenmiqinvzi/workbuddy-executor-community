import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { listMasters, masterFile } from '../src/master-tasks.js';
import { buildIsolatedEnv } from './support/isolated-env.js';

test('MCP saves and updates the same isolated store read by desktop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'master-mcp-'));
  const dbFile = path.join(dir, 'tasks.sqlite');
  const client = new Client({name:'master-test',version:'1'});
  const transport = new StdioClientTransport({command:process.execPath,args:[path.resolve('dist/server.js')],cwd:process.cwd(),env:buildIsolatedEnv(dir, { WORKBUDDY_DB_FILE: dbFile, WORKBUDDY_RUNS_DIR: path.join(dir, 'runs'), WORKBUDDY_CONFIG_DIR: dir, WORKBUDDY_CLI_ELECTRON: path.join(dir, 'absent.exe') }),stderr:'pipe'});
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === 'workbuddy_save_master_task'));
    const call = async (name, args) => {
      const response = await client.callTool({name,arguments:args});
      assert.notEqual(response.isError, true);
      const result = JSON.parse(response.content.find(block => block.type === 'text').text);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };
    await call('workbuddy_save_master_task', {id:'case',title:'Goal',objective:'Do work'});
    await call('workbuddy_save_master_task', {id:'case',subtasks:[{taskId:'task-1',role:'Inspect',resultExcerpt:'Checked'}],summary:'Done'});
    const result = await call('workbuddy_list_master_tasks', {});
    assert.equal(result.masterTasks[0].summary,'Done');
    assert.deepEqual(result.masterTasks,listMasters(masterFile(dbFile)));
  } finally {
    await client.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
