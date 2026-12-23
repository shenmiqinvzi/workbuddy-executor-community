import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkText, formDefinition, formValues, readChecks } from '../check-editor.mjs';
import { draftTemplate, templateValues } from '../draft-templates.mjs';
import { parseCommandSpec } from '../../dist/command-spec.js';
import { panelChecks } from '../../dist/desktop-dispatch.js';
import { validateProjectTemplate } from '../../dist/project-template.js';

const program = process.execPath;
const cwd = path.resolve('example project');
const args = ['--test', 'case with spaces.js', '  keep spaces  ', '--value="&|<>"'];
const inputs = ['case with spaces.js', 'lib/one.js'];
const definition = JSON.stringify({ executable:program, args, cwd, timeoutSeconds:30, inputs });
const text = [definition,'手动核对错误提示',definition].join('\n');

test('the desktop form, JSON editor and real admission preserve argument boundaries and order', () => {
    const record = { executable:program, args:args.join('\n'), cwd, timeoutSeconds:'30', inputs:inputs.join('\n') };
    assert.equal(formDefinition(record),definition);
    const checks = readChecks(text);
    assert.deepEqual(checks,panelChecks(text.split('\n')));
    assert.equal(checks.map(formValues).map(formDefinition).join('\n'),text);
    assert.equal(checkText(checks), text);
    assert.equal(parseCommandSpec(definition,{workspaceRoot:cwd}).ok,true);
    const blank = JSON.parse(formDefinition({...record,args:''}));
    assert.deepEqual(blank.args,[]);
    for (const args of [['a\nb'],['']]) {
        const value = JSON.stringify({...blank,args});
        assert.throws(()=>formValues(readChecks(value)[0]), /高级 JSON/);
        assert.equal(checkText(readChecks(value)),value);
    }
});

test('invalid JSON, incomplete specs and unsafe template conversions are never downgraded', () => {
    for (const bad of ['','  ', '{"executable":', '{}', '{"executble": "typo"}'])
        assert.throws(() => readChecks(bad));
    for (const patch of [{cwd:'.'}, {env:{}}, {executable:'node'}, {args:[null]}, {inputs:[]}, {inputs:['']}, {timeoutSeconds:0}, {timeoutSeconds:86401}, {timeoutSeconds:1.2}])
        assert.throws(() => readChecks('first\n'+JSON.stringify({...JSON.parse(definition),...patch})), /第 2 项/);
    assert.throws(() => checkText([{kind:'semantic',definition}]));
    assert.throws(() => checkText([{kind:'semantic',definition:'first\n'+definition}]));
    assert.throws(() => checkText([{kind:'command',definition:'executable'}]));
});

test('saving a draft uses the original workspace without preserving execution, agreement or session identity', () => {
    const terms = {title:'Tests',objective:'Run checks',maxAttempts:'1',timeoutSeconds:'60',allowedChanges:'src/**',permittedMetadata:'',checks:text};
    const values = {...terms,workspace:cwd,session:'old-session',mode:'isolated',source:'old-provider',model:'old-model',
        isolationId:'old-id',taskId:'old-task',draftId:'old-draft',confirmationId:'old-ticket',effort:'old-effort'};
    const template = draftTemplate('UI tests',values,readChecks(text));
    assert.doesNotMatch(JSON.stringify(template),/old-|isolated/);
    assert.equal(template.project.workspaceRoot,cwd);
    const saved = validateProjectTemplate(template);
    assert.equal(saved.ok,true, JSON.stringify(saved.rejection));
    assert.deepEqual(templateValues(saved.template.project),terms);
    assert.throws(()=>templateValues({...template.project,scope:{allowedChanges:['a\nb'],permittedMetadata:[]}}));
    assert.throws(()=>draftTemplate('',values,readChecks(text)));
    assert.throws(()=>draftTemplate('name',{...values,workspace:''},readChecks(text)));
});
