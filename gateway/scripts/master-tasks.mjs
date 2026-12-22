import fs from 'node:fs';
import { masterFile, saveMaster, listMasters } from '../dist/master-tasks.js';
const [action, input] = process.argv.slice(2);
if(!process.env.WORKBUDDY_DB_FILE) throw Error('WORKBUDDY_DB_FILE is required');
const file=masterFile(process.env.WORKBUDDY_DB_FILE);
if(action === 'save' && input && process.argv.length === 4) console.log(JSON.stringify(saveMaster(file, JSON.parse(fs.readFileSync(input,'utf8').replace(/^\uFEFF/,''))), null, 2));
else if(action === 'list' && process.argv.length === 3) console.log(JSON.stringify({masterTasks:listMasters(file)},null,2));
else throw Error('Usage: dual-executor.mjs master <config> save <input.json> | list');
