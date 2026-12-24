import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { listMasters, masterFile } from '../src/master-tasks.js';
import { buildIsolatedEnv } from './support/isolated-env.js';
import { DatabaseSync } from 'node:sqlite';
import { stagePlanFile } from '../src/stage-plans.js';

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
    const workspace = fs.mkdtempSync(path.join(dir,"station-"));
    const plan = {
      id:"case", workspace, expectedRevision:null, title:"驿站提醒", objective:"检查重复提醒",
      stages:[{id:"survey",role:"只读调查",objective:"确认现有测试",dependencies:[],inputRefs:[],
        scope:{allowedChanges:[],permittedMetadata:[]},deliverables:["测试清单"],deliveryConditions:["来源可定位"],
        requiredChecks:[{id:"review",kind:"semantic",definition:"验证文件清单"}],timeoutSeconds:180,maxAttempts:1}],
    };
    const preview = await call("workbuddy_preview_stage_plan",{plan});
    assert.equal(preview.plan.revision,1);
    assert(!fs.existsSync(stagePlanFile(dbFile)));
    const saved = await call("workbuddy_save_stage_plan",{plan});
    const detail = await call("workbuddy_get_stage_plan",{id:"case",revision:1});
    assert.deepEqual(detail.plan,saved.plan);
    assert.equal((await call("workbuddy_list_stage_plans",{})).plans[0].stageCount,1);
    const current = await call("workbuddy_get_stage_draft",{id:"case",revision:1,stageId:"survey"});
    assert.deepEqual(current.draft.scope.allowedChanges,[]);
    assert.equal(current.draft.draftId,detail.plan.bindings[0].draftId);
    for (const [bad,code] of [[plan,"STAGE_REVISION_CONFLICT"],[{...plan,expectedRevision:1,taskId:"injected"},"UNKNOWN_FIELD"]]) {
      const reply = await client.callTool({name:"workbuddy_save_stage_plan",arguments:{plan:bad}});
      const refusal = JSON.parse(reply.content[0].text);
      assert.equal(refusal.ok,false);
      assert.equal(refusal.issues[0].code,code);
    }
    assert.deepEqual(listMasters(masterFile(dbFile)),result.masterTasks);
    assert.deepEqual(fs.readdirSync(workspace),[]);
    const db = new DatabaseSync(dbFile,{readOnly:true});
    try {
      for (const table of ["tasks","task_attempts","task_operations"])
        assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n,0);
    } finally { db.close(); }
  } finally {
    await client.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
