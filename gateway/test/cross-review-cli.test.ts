import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {pathToFileURL} from "node:url";

test("U10 local decision entry rejects unsafe input without opening or creating a task store",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"decision-input-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,"absent.sqlite");
  const invalid="CROSS_REVIEW_DECISION_INVALID", missing="CROSS_REVIEW_DATABASE_REQUIRED";
  const run=(input:Buffer|string,code:string,db=target,args:string[]=[])=>{
    const result=spawnSync(process.execPath,["--no-warnings","--import",
      pathToFileURL(path.resolve("test/support/typescript-loader.mjs")).href,
      path.resolve("src/cross-review-decision-cli.ts"),...args],{
        input,encoding:"utf8",windowsHide:true,timeout:60000,
        env:{...process.env,WORKBUDDY_DB_FILE:db,WORKBUDDY_RUNS_DIR:root},
      });
    assert.equal(result.status,1,result.stderr?.slice(-200));
    assert.equal(result.stdout,"");
    assert.deepEqual(JSON.parse(result.stderr),{ok:false,code});
    assert.deepEqual(fs.readdirSync(root),[]);
  };
  run('{"request":{"a":true,"\\u0061":false}}',invalid);
  run(Buffer.from([123,34,255,34,58,49,125]),invalid);
  run(" ".repeat(128*1024+1),"CROSS_REVIEW_DECISION_TOO_LARGE");
  run("{}",invalid,target,["--confirm"]);
  run("{}",missing,"");
  run("{}",missing,"relative.sqlite");
  run("{}",missing);
});
