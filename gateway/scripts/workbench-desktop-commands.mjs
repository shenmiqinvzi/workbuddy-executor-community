import {desktopExact} from '../dist/desktop-dispatch.js';
import {recommendTask} from '../dist/recommendation.js';
import {instantiateTemplate} from '../dist/project-template.js';
import {loadDesktopTemplate} from '../dist/desktop-template.js';
import {runProductivityCommand} from '../dist/desktop-productivity.js';
import path from 'node:path';

// Saving, listing and loading must all see the same versioned store.
export function desktopProductivityCommands(runtime, feedback = null) {
    return Object.freeze({
        sources: runtime.sources,
        feedback,
        run: (method, parameters) => runProductivityCommand(runtime.commands, method, parameters),
    });
}

// Private parent/child transport only. Nothing is registered on the HTTP server.
export function desktopCommandHandler(session, controls = null, recovery = null, attention = null, declarations = null, productivity = null, worktrees = null, isolation = null, readHistory = null) {
    return async (method, parameters) => {
        if (method === 'catalog') { desktopExact(parameters, []); return session.catalog(); }
        if (method === 'catalog_refresh') { desktopExact(parameters, []); return session.catalog('refresh'); }
        if (method === 'recommend') {
            // An explanation of the catalog the page can already read: no model
            // call, no attempt, and no write to the task store.
            const catalog = await session.catalog(), now = Date.now();
            let history;
            if (readHistory) {
                try { history = readHistory(now) ?? null; }
                catch { history = null; }
            }
            return recommendTask(parameters, catalog, now, history);
        }
        // Only the native shell can request a confirmation or redeem it.
        // The public web action "worktree" is deliberately not a pipe method.
        if (isolation && method === 'isolate_review') return isolation.review(parameters);
        if (isolation && method === 'isolate_commit') return isolation.commit(parameters);
        if (worktrees && method === 'worktree_review') return worktrees.review(parameters);
        if (worktrees && method === 'worktree_commit') return worktrees.commit(parameters);
        if (method === 'latest') { desktopExact(parameters, []); return session.latest(); }
        if (method === 'memory_list' && session?.memory) return session.memory.list(parameters);
        if (method === 'memory_preview' && session?.memory) return session.memory.preview(parameters);
        if (method === 'memory_review' && session?.memory) return session.memory.review(parameters);
        if (method === 'memory_commit' && session?.memory) return session.memory.commit(parameters);
        if (method === 'feedback_list' && productivity?.feedback) return productivity.feedback.list(parameters);
        if (method === 'feedback_preview' && productivity?.feedback) return productivity.feedback.preview(parameters);
        if (method === 'feedback_commit' && productivity?.feedback) return productivity.feedback.commit(parameters);
        if (productivity && session?.stagePlans && ['workflow_catalog','workflow_detail','workflow_check','workflow_save','workflow_preview'].includes(method))
            return session.stagePlans.workflow(method, parameters, productivity.sources.templates);
        if (method === 'stages_preview' && session?.stagePlans) return session.stagePlans.preview(parameters);
        if (method === 'stages_review' && session?.stagePlans) return session.stagePlans.review(parameters);
        if (method === 'stages_commit' && session?.stagePlans) return session.stagePlans.commit(parameters);
        if (method === 'preflight') return session.inspect(parameters);
        if (method === 'preview') return session.preview(parameters);
        if (method === 'review' || method === 'commit') {
            // The confirmation window echoes the identity of the agreement it showed.
            // Review issues it; commit must carry it, so an unseen agreement cannot
            // be dispatched even from the native channel. A missing one names itself
            // as CONFIRMATION_REQUIRED rather than as a generic field problem.
            const allowed = method === 'commit' ? ['draftId', 'digest', 'confirmationId'] : ['draftId', 'digest'];
            if (method === 'review') desktopExact(parameters, allowed);
            else if (!parameters || typeof parameters !== 'object' || Object.keys(parameters).some(key => !allowed.includes(key))) throw Error('请求字段不完整或包含未支持的操作。');
            if (typeof parameters.draftId !== 'string' || typeof parameters.digest !== 'string') throw Error('Invalid draft identity.');
            if (method === 'review') return session.review(parameters.draftId, parameters.digest);
            if (typeof parameters.confirmationId !== 'string' || !/^[0-9a-f-]{36}$/.test(parameters.confirmationId)) throw Object.assign(new Error('缺少原生确认：请在确认窗口勾选同意后再提交。'), { name: 'AdmissionError', code: 'CONFIRMATION_REQUIRED' });
            return session.commit(parameters.draftId, parameters.digest, parameters.confirmationId);
        }
        if (method === 'status' || method === 'observe') { desktopExact(parameters, ['requestId']); if (typeof parameters.requestId !== 'string') throw Error('Invalid receipt identity.'); return method === 'status' ? session.receipt(parameters.requestId) : session.observe(parameters.requestId); }
        if (controls?.permissions && method === 'rework_permission_preview') return controls.permissions.preview(parameters);
        if (controls?.permissions && method === 'rework_permission_review') return controls.permissions.review(parameters);
        if (controls?.permissions && method === 'rework_permission_commit') return controls.permissions.commit(parameters);
        if (controls && method === 'control_preview') return controls.preview(parameters);
        if (controls && method === 'control_requirements') return controls.requirements(parameters);
        if (controls && (method === 'control_review' || method === 'control_commit')) {
            const allowed=method==='control_commit'?['requestId','digest','confirmationId']:['requestId','digest'];
            if(method==='control_review')desktopExact(parameters,allowed);
            else if(!parameters||typeof parameters!=='object'||Object.keys(parameters).some(key=>!allowed.includes(key)))throw Error('请求字段不完整或包含未支持的操作。');
            if(typeof parameters.requestId!=='string'||typeof parameters.digest!=='string')throw Error('Invalid control identity.');
            if(method==='control_review')return controls.review(parameters.requestId,parameters.digest);
            if(typeof parameters.confirmationId!=='string'||!/^[0-9a-f-]{36}$/.test(parameters.confirmationId))throw Object.assign(new Error('缺少原生确认：请在确认窗口勾选同意后再提交。'),{name:'AdmissionError',code:'CONFIRMATION_REQUIRED'});
            return controls.commit(parameters.requestId,parameters.digest,parameters.confirmationId);
        }
        if (controls && method === 'control_status') { desktopExact(parameters,['requestId']);if(typeof parameters.requestId!=='string')throw Error('Invalid control identity.');return controls.receipt(parameters.requestId); }
        if (controls && (method === 'control_list' || method === 'control_observe')) { desktopExact(parameters,['taskId','attemptId']);if(typeof parameters.taskId!=='string'||typeof parameters.attemptId!=='string'||parameters.taskId.length>200||parameters.attemptId.length>200)throw Error('Invalid task identity.');return method==='control_list'?controls.forAttempt(parameters.taskId,parameters.attemptId):controls.observe(parameters.taskId,parameters.attemptId); }
        if (recovery && method === 'recovery_show') { desktopExact(parameters,['identity']);if(typeof parameters.identity!=='string'||parameters.identity.length<1||parameters.identity.length>200)throw Error('Invalid operation identity.');return recovery.show(parameters.identity); }
        if (attention && method === 'attention_verify') { desktopExact(parameters,['taskId']);if(typeof parameters.taskId!=='string'||parameters.taskId.length<1||parameters.taskId.length>200||/[\u0000-\u001f]/.test(parameters.taskId))throw Error('Invalid task identity.');return attention.verify(parameters.taskId); }
        if (declarations && method === 'declare_native_stop') {
            desktopExact(parameters,['taskId','attemptId','revision','statement','confirmation']);
            const {taskId,attemptId,revision,statement,confirmation}=parameters;
            for(const value of [taskId,attemptId,revision]) if(typeof value!=='string'||value.length<1||value.length>200||/[\u0000-\u001f]/.test(value))throw Error('Invalid task identity.');
            if(typeof statement!=='string'||statement.trim().length<10||statement.length>2000)throw Error('Write 10-2000 characters describing the check.');
            // The exact sentence is built from the identity the page showed; a
            // casual click cannot become a stop declaration.
            if(confirmation!==`declare native stop ${taskId} ${attemptId} ${revision}`)throw Object.assign(new Error('Type the shown sentence exactly to declare a stop.'),{name:'AdmissionError',code:'CONFIRMATION_REQUIRED'});
            return declarations.declare({taskId,attemptId,revision,statement,actor:'local-interactive-user'});
        }
        if (productivity && method === 'productivity_template_load') {
            desktopExact(parameters, ['templateId', 'workspace']);
            const {templateId, workspace} = parameters;
            if (typeof templateId !== 'string' || !/^tmpl-[A-Za-z0-9-]{8,64}$/.test(templateId)
                || typeof workspace !== 'string' || /[\u0000-\u001f\u007f]/.test(workspace) || !path.isAbsolute(workspace))
                throw Object.assign(new Error('请选择已保存的模板和原项目目录。'), {name:'AdmissionError', code:'INVALID_REQUEST'});
            const {policy} = await session.catalog();
            return loadDesktopTemplate(productivity.sources.templates, parameters, policy);
        }
        if (productivity && method === 'productivity_template_instantiate') {
            // Legacy workspaceId clients receive a draft with the same policy
            // ceilings. Neither route accepts a caller-supplied budget.
            desktopExact(parameters,['templateId','workspaceId']);
            const {templateId,workspaceId}=parameters;
            if(typeof templateId!=='string'||!/^tmpl-[A-Za-z0-9-]{8,64}$/.test(templateId))throw Error('Invalid template identity.');
            if(typeof workspaceId!=='string'||workspaceId.length<1||workspaceId.length>200)throw Error('Invalid workspace identity.');
            const versions=productivity.sources.templates.versions(templateId);
            if(!versions.length)throw Object.assign(new Error('No saved template with that identity exists.'),{name:'AdmissionError',code:'TEMPLATE_NOT_FOUND'});
            const {policy}=await session.catalog();
            return instantiateTemplate(versions[0],{workspaceId,policyMaxAttempts:policy.maxAttempts,policyMaxTimeoutSeconds:policy.maxTimeoutSeconds});
        }
        if (productivity) {
            // Templates, notification configuration and the controlled export are
            // structured commands; the page never sends document bytes or a shell
            // string, and the export directory comes from the native dialog.
            const outcome = await productivity.run(method, parameters);
            if (outcome.handled) {
                if (outcome.failure) throw Object.assign(new Error(outcome.failure.message), {name:'AdmissionError', code: outcome.failure.code});
                return outcome.value;
            }
        }
        throw Error('Unsupported desktop command.');
    };
}
export function installDesktopCommands(session, input = process.stdin, output = process.stdout, controls = null, recovery = null, attention = null, declarations = null, productivity = null, worktrees = null, isolation = null, readHistory = null) {
    const handle = desktopCommandHandler(session, controls, recovery, attention, declarations, productivity, worktrees, isolation, readHistory);
    let pending = 0, buffer = '', dropping = false;
    input.setEncoding('utf8');
    async function receive(line) {
        let id;
        try {
            if (Buffer.byteLength(line) > 70_000) throw Error('Desktop input exceeded its bound.');
            const message = JSON.parse(line); desktopExact(message, ['id', 'method', 'parameters']);
            if (typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id)) throw Error('Invalid command identity.');
            id = message.id;
            if(pending>=8)throw Object.assign(new Error('请等待原请求完成后再查询。'),{name:'AdmissionError',code:'DESKTOP_BUSY'});
            pending++;
            try {
                const value = await handle(message.method, message.parameters);
                const reply = JSON.stringify({event:'desktop_command_result',id,ok:true,value});
                if (Buffer.byteLength(reply)>1_000_000) {
                    if (message.method === 'worktree_review') throw Object.assign(new Error('确认内容超出桌面显示上限，已保留隔离目录。'), {name:'AdmissionError',code:'WORKTREE_LIMIT'});
                    throw Error('Desktop result exceeded its bound.');
                }
                output.write(reply+'\n');
            } finally {pending--;}
        } catch (error) {
            output.write(JSON.stringify({event:'desktop_command_result',id:id??null,ok:false,error:{code:typeof error.code==='string'?error.code:'DESKTOP_COMMAND_FAILED',message:error.name==='AdmissionError'?error.message:'无法完成本次操作。请保留原任务编号，检查连接后再查询。'}})+'\n');
        }
    }
    input.on('data', chunk => {
        for (const part of chunk.split(/(?<=\n)/)) {
            if (!dropping) buffer += part;
            if (Buffer.byteLength(buffer)>70_000) {buffer='';dropping=true;}
            if (part.endsWith('\n')) {if(!dropping)void receive(buffer.trimEnd());buffer='';dropping=false;}
        }
    });
}
