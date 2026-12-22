import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { masterFile, listMasters, saveMaster } from '../src/master-tasks.js';
test('explicit links and summaries persist across reads and partial updates', () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'master-tasks-')); const file=masterFile(path.join(dir,'tasks.db'));
 try {
  assert.deepEqual(listMasters(file),[]); assert.equal(fs.existsSync(file),false);
  saveMaster(file,{id:'one',title:'First',objective:'Goal'});
  const linked=saveMaster(file,{id:'one',subtasks:[{taskId:'real-1',role:'Investigate'},{taskId:'real-2',role:'Implement'}],summary:'Verified result'});
  saveMaster(file,{id:'two',title:'Second',objective:'Other'});
  assert.deepEqual(listMasters(masterFile(path.join(dir,'other.db'))),[]);
  const saved=listMasters(file); assert.equal(saved.length,2); assert.deepEqual(saved.find(x=>x.id==='one'),linked); assert.equal(saved.find(x=>x.id==='two').summary,null);
  assert.throws(()=>saveMaster(file,{id:'one',subtasks:[{taskId:'same',role:'a'},{taskId:'same',role:'b'}]}),/Duplicate/);
  assert.equal(listMasters(file).find(x=>x.id==='one').summary,'Verified result');
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
