/**
 * L06 productivity view: saved project templates, the notification snapshot
 * and the delivery-export preview.
 *
 * Boundaries this file keeps:
 *   - GET only, except for explicit hand-offs: 保存导出 asks the controlled
 *     desktop shell to run productivity_export_save, which picks the directory
 *     in a native dialog and asks for confirmation. Saving and archiving a
 *     template and flipping the notification switch are handed off the same
 *     way (productivity_template_save/archive, productivity_notification_config).
 *     Reusable workflows are checked by the desktop service. Only the native
 *     stages_save confirmation can create the proposed plan, never a run.
 *   - textContent only. A task title, template name or check definition is
 *     user text and is never parsed as markup.
 *   - A preview is not a delivery: the pending list is a server snapshot, and
 *     "NA" is printed when a value was not measured instead of a zero.
 */

const NA = "NA";
const TEMPLATES = "/workbench/v1/templates";
const NOTIFICATIONS = "/workbench/v1/notifications";
const PREVIEW = "/workbench/v1/export-preview";
const READINESS = "/workbench/v1/readiness";

export const REASON_LABELS = Object.freeze({
  input_requested: "等待用户信息",
  needs_review: "停止待验收",
  failed: "执行失败",
  deadline: "超过时限",
});

const KIND_LABELS = Object.freeze({ manual: "手动模板", "policy-suggestion": "政策建议（未启用）" });

/** The five readiness layers, in the order the CLI prints them. */
export const LAYER_LABELS = Object.freeze({
  toolResponsive: "工具通道",
  nativeOnline: "原生在线",
  projectSessionDispatchable: "项目会话可派工",
  candidateDeployed: "候选已部署",
  desktopPageReady: "桌面页就绪",
});

const STATE_LABELS = Object.freeze({ ready: "就绪", unverified: "未验证", blocked: "受阻", absent: "不存在", unknown: "未知" });

/** One line per readiness layer; a reason or a missing fact is printed, never hidden. */
export function readinessLines(report) {
  if (!report || !Array.isArray(report.layers)) return [NA];
  return report.layers.map(layer => {
    const name = LAYER_LABELS[layer?.layer] ?? String(layer?.layer ?? NA);
    const state = STATE_LABELS[layer?.state] ?? String(layer?.state ?? NA);
    const why = typeof layer?.reason === "string" && layer.reason ? "：" + layer.reason : "";
    const missing = Array.isArray(layer?.missing) && layer.missing.length ? "；缺 " + layer.missing.join("、") : "";
    return `${name}：${state}${why}${missing}`;
  });
}

/** The single next action, or a sentence that says there is nothing to do. */
export function nextActionLine(report) {
  const next = report?.nextAction;
  if (!next || typeof next.action !== "string") return "没有需要先处理的层。";
  return `下一步（${LAYER_LABELS[next.layer] ?? next.layer}）：${next.action}`;
}


/** The label for a stored reason; an unknown code is shown as-is, never guessed. */
export function reasonLabel(reason) {
  return typeof reason === "string" && REASON_LABELS[reason] ? REASON_LABELS[reason] : typeof reason === "string" ? reason : NA;
}

export function templateKindLabel(kind) {
  return typeof kind === "string" && KIND_LABELS[kind] ? KIND_LABELS[kind] : NA;
}

/** Byte counts are printed with a unit; a missing count stays NA. */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return NA;
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  return `${(kib / 1024).toFixed(2)} MiB`;
}

/** One line per saved template; archived versions say so instead of hiding. */
export function templateLine(summary) {
  if (!summary || typeof summary !== "object") return NA;
  const version = typeof summary.templateVersion === "number" ? `v${summary.templateVersion}` : NA;
  const checks = typeof summary.checks === "number" ? `${summary.checks} 项检查` : `${NA} 项检查`;
  const archived = summary.archivedAt ? " · 已归档" : "";
  return `${summary.name ?? NA} · ${version} · ${templateKindLabel(summary.kind)} · ${checks}${archived}`;
}

/** The export preview's identity lines: digest, size and the whitelist size. */
export function exportSummaryLines(preview) {
  if (!preview || typeof preview !== "object") return [NA];
  const fields = Array.isArray(preview.whitelist) ? preview.whitelist.length : null;
  return [
    `任务：${preview.taskId ?? NA}`,
    `摘要：${typeof preview.digest === "string" && preview.digest ? preview.digest : NA}`,
    `大小：${formatBytes(preview.bytes)}（上限 ${formatBytes(preview.bytesLimit)}）`,
    `白名单字段：${fields === null ? NA : fields}`,
    `证据类型：${Array.isArray(preview.evidenceTypes) && preview.evidenceTypes.length ? preview.evidenceTypes.join("、") : NA}`,
    `脱敏命中：${typeof preview.redactionCount === "number" ? preview.redactionCount : NA}`,
  ];
}

/** Known limits, one per line; an empty list says so instead of implying none. */
export function limitationLines(preview) {
  if (!preview || !Array.isArray(preview.limitations) || !preview.limitations.length) return ["没有记录额外限制；这不等于没有限制，导出仍只含白名单字段。"];
  return preview.limitations.map(item => String(item));
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "onclick" || key === "onchange" || key === "oninput") node.addEventListener(key.slice(2), value);
    else if (key === "value") node.value = String(value);
    else if (key === "checked") node.checked = value === true;
    else if (key === "text") node.textContent = String(value);
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function section(title, note) {
  return h("section", { class: "productivity-section" },
    h("h2", { class: "productivity-heading", text: title }),
    note ? h("p", { class: "productivity-note", text: note }) : null);
}

const workflowNote = text => h("p", {class:"productivity-note", text});
const workflowBar = (...items) => h("div", {class:"productivity-toolbar"}, items);
const workflowField = (title, control) => h("label", {class:"workflow-field"}, title, control);
const workflowGrid = (...items) => h("div", {class:"workflow-grid"}, items);
const workflowKey = item => item.id + "@" + item.version;
const workflowVersion = item => (item.builtin ? "内置 · " : "") + item.title + " · v" + item.version;
const workflowDependencies = {accepted:"已验收", report:"已提交报告", adopted:"已采纳"};
const flowLines = values => values.length ? values.join("、") : "无";
const workflowChecks = checks => checks.map(check => h("li", {},
  h("strong", {text:check.id + " · " + ({semantic:"人工核对", node_test:"Node 测试", command:"独立命令"}[check.kind] ?? check.kind)}),
  h("pre", {text:check.kind === "node_test" ? check.file + "\n输入文件 " + flowLines(check.inputs) : check.definition})));

function parseWorkflowJson(source) {
  let parsed;
  try { parsed=JSON.parse(source); } catch { throw Error("JSON 格式错误。请检查引号、括号和逗号。"); }
  // JSON.parse validates the syntax but collapses duplicate names before the
  // desktop can see them. Scan complete string tokens in the original text.
  const objects = [];
  for (const token of source.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*(:)?/g)) {
    if (token[0]==="{") objects.push(new Set());
    else if (token[0]==="}") objects.pop();
    else if (token[2]) {
      const names=objects.at(-1), name=JSON.parse(token[1]);
      if (names.has(name)) {
        const lines=source.slice(0,token.index).split(/\r\n?|\n/);
        throw Error("JSON 第 "+lines.length+" 行第 "+(lines.at(-1).length+1)+" 列出现重复字段，请只保留一个同名字段。");
      }
      names.add(name);
    }
  }
  return parsed;
}

// A workflow definition is a reusable recipe. Never round-trip an instance,
// its task bindings or a host's approval metadata via the JSON editor.
function workflowShape(value) {
  const keys = (row, fields, field) => {
    if (!row || Array.isArray(row) || typeof row !== "object" || fields.some(k=>!Object.hasOwn(row,k))
      || Object.keys(row).some(k=>!fields.includes(k))) throw Error(field + " 的字段缺失或不受支持。");
    for (const key of fields) {
      const value = row[key];
      const valid = ["parameters","templates","stages","checks","dependencies"].includes(key) ? Array.isArray(value)
        : ["inputs","allowedChanges","deliverables","deliveryConditions"].includes(key)
          ? Array.isArray(value) && value.every(s=>typeof s==="string")
        : ["version","templateVersion","timeoutSeconds","maxAttempts"].includes(key)
          ? Number.isSafeInteger(value) : typeof value==="string";
      if (!valid) throw Error(field + " · " + key + " 的值类型不正确。");
    }
  };
  keys(value, ["schemaVersion","title","objective","parameters","templates","stages"], "工作流");
  if (value.schemaVersion !== "workflow/1") throw Error("请选择支持的工作流版本。");
  for (const param of value.parameters)
    keys(param, ["name","kind","label","defaultValue"], "参数");
  for (const template of value.templates) {
    keys(template, ["id","version","objective","allowedChanges","checks"], "模板");
    for (const check of template.checks) {
      const field = "模板 " + template.id + " 的检查 " + check.id;
      if (check.kind === "node_test") keys(check, ["id","kind","file","inputs"], field);
      else if (check.kind === "semantic") keys(check, ["id","kind","definition"], field);
      else throw Error(field + " 使用了不支持的命令类型。");
    }
  }
  for (const stage of value.stages) {
    keys(stage, ["id","role","templateId","templateVersion","dependencies","deliverables","deliveryConditions","timeoutSeconds","maxAttempts"], "阶段");
    for (const ref of stage.dependencies) keys(ref, ["stageId","requirement"], "阶段依赖");
  }
  return value;
}

function workflowStages(definition, origin = null) {
  return h("ol", {class:"workflow-stages"}, definition.stages.map(stage => {
    const pinned = origin ? origin.tasks.find(item => item.stageId === stage.id) : stage;
    const template = origin ? stage : definition.templates.find(item =>
      item.id === stage.templateId && item.version === stage.templateVersion);
    const dependencies = stage.dependencies.map(ref => ref.stageId + " " + (workflowDependencies[ref.requirement] ?? ref.requirement));
    return h("li", {}, h("details", {},
      h("summary", {}, h("strong", {text:stage.role + " · " + stage.id}),
        h("span", {class:"productivity-meta",text:stage.timeoutSeconds + " 秒 · 最多 " + stage.maxAttempts + " 轮"})),
      workflowNote("依赖 " + flowLines(dependencies)),
      workflowNote("模板 " + pinned.templateId + " v" + pinned.templateVersion +
        (origin ? " · 任务 " + pinned.taskId + " · 模板摘要 " + pinned.templateDigest : "")),
      h("p", {text:template?.objective ?? (stage.templateId.startsWith("tmpl-")
        ? "引用已保存的项目模板，请在预览中核对展开后的目标和检查。" : "未找到对应版本的模板。")}),
      template ? workflowNote("允许修改 " + flowLines(origin ? stage.scope.allowedChanges : template.allowedChanges)) : null,
      workflowNote("交付 " + flowLines(stage.deliverables)), workflowNote("验收条件 " + flowLines(stage.deliveryConditions)),
      template ? h("ul", {class:"workflow-checks"}, workflowChecks(origin ? stage.requiredChecks : template.checks)) : null));
  }));
}

function workflowDiff(before, after) {
  const changes = [];
  function visit(a,b,field) {
    if (a === b) return;
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const name of new Set([...Object.keys(a),...Object.keys(b)]))
        visit(a[name],b[name],Array.isArray(a) ? field+"["+name+"]" : field ? field+"."+name : name);
      return;
    }
    changes.push(h("li", {}, h("strong", {text:field}), workflowGrid(
      h("pre", {text:"原值  " + (JSON.stringify(a) ?? "无")}),
      h("pre", {text:"新值  " + (JSON.stringify(b) ?? "无")}))));
  }
  visit(before.definition,after.definition,"");
  return h("div", {id:"workflow-diff"},
    h("h3", {class:"productivity-subheading",text:"版本比较 · v"+before.version+" → v"+after.version+" · "+changes.length+" 处变化"}),
    changes.length ? h("ul", {class:"workflow-checks"}, changes) : workflowNote("两个版本的内容相同。"));
}

function workflowPanel(desktop, disposed) {
  const root = section("协作工作流", "先查看一个版本，或把它复制成自己的工作流。实例化只创建阶段计划草稿，每项任务仍需重新选择模型并确认。");
  root.setAttribute("id","workflows");
  const status = h("div", {id:"workflow-status",role:"status","aria-live":"polite"});
  const content = h("div", {class:"productivity-detail"});
  const available = () => !disposed() && desktop?.available && typeof desktop.request === "function";
  let busy = false, catalog = [];
  function button(id,text,run,primary=false) {
    const element = h("button", {
      type:"button",id,text,class:"productivity-button"+(primary?" workflow-primary":""),
      onclick: () => {
        if (!busy && !disposed() && !element.disabled && root.querySelector("#"+id)===element) run();
      },
    });
    return element;
  }
  const note = text => status.replaceChildren(workflowNote(text));
  const warn = text => {
    status.replaceChildren(h("p",{class:"productivity-issue",text}));
    status.scrollIntoView?.({block:"nearest"});
  };
  const check = result => {
    if (result?.ok === true) return true;
    if (!result?.issues?.length) throw Error("未收到有效的工作流校验结果。");
    status.replaceChildren(h("ul", {class:"productivity-list"},result.issues.map(issue =>
      h("li", {class:"productivity-issue",text:[issue.stageId,issue.field,issue.code,issue.message].filter(Boolean).join(" · ")}))));
    status.scrollIntoView?.({block:"nearest"});
    return false;
  };
  async function request(method, parameters) {
    if (!available()) throw Error("当前连接只读，请在受控桌面端打开已保存的任务。");
    const response = await desktop.request(method,parameters);
    if (!available()) throw Error("连接状态已变化。请重新打开工作流核对记录。");
    return response;
  }
  async function action(message, handler) {
    if (busy || disposed()) return;
    busy = true;
    content.inert = true;
    open.disabled = true;
    note(message);
    try { await handler(); }
    catch (error) {
      if (!disposed()) warn(/unsupported desktop|unknown action|不支持的操作/i.test(error?.message)
        ? "当前桌面端暂不支持工作流。单任务模板仍可使用。" : error?.message ?? "工作流操作未完成，请核对版本记录。");
    }
    finally { busy = false; content.inert = false; open.disabled = false; }
  }
  const currentVersion = record => Math.max(...catalog.filter(item=>item.id===record.id).map(item=>item.version));
  async function detail(item) {
    const record = await request("workflow_detail",{id:item.id,version:item.version});
    if (record?.id !== item.id || record.version !== item.version || record.digest !== item.digest ||
        record.builtin !== item.builtin) throw Error("工作流版本已变化。请重新读取版本。");
    workflowShape(record.definition);
    return record;
  }
  async function browse(item) {
    const record = await detail(item);
    show(record);
    note("正在查看 " + workflowVersion(item) + "。");
  }
  const open = button("workflow-open","打开工作流",()=>action("正在读取可用工作流…",async()=>{
    const { items } = await request("workflow_catalog",{});
    if (!Array.isArray(items) || !items.length) throw Error("没有可用的工作流版本。");
    catalog = items;
    await browse(catalog[0]);
    open.textContent = "刷新工作流";
  }));
  root.append(workflowBar(open),status,content);

  function show(record) {
    open.hidden = false;
    const definition = record.definition;
    const versions = h("select",{id:"workflow-version",class:"productivity-input",onchange:()=>{
      const item = catalog.find(row => workflowKey(row) === versions.value);
      versions.value = workflowKey(record);
      if (item && !busy) void action("正在读取所选版本…",()=>browse(item));
    }},catalog.map(item => h("option",{value:workflowKey(item),text:workflowVersion(item)})));
    versions.value = workflowKey(record);
    const latest = currentVersion(record);
    const newer = record.version < latest;
    const otherVersions = catalog.filter(item=>item.id===record.id && item.version!==record.version)
      .sort((a,b)=>b.version-a.version);
    const diffHost = h("div");
    const target = h("select",{id:"workflow-compare-version",class:"productivity-input",onchange:()=>diffHost.replaceChildren()},
      otherVersions.map(item=>h("option",{value:item.version,text:workflowVersion(item)})));
    if (otherVersions.length) target.value = String(otherVersions[0].version);
    const compare = button("workflow-compare","比较版本",()=>action("正在核对版本…",async()=>{
      const other = await detail(otherVersions.find(item=>item.version===Number(target.value)));
      diffHost.replaceChildren(workflowDiff(...[other,record].sort((a,b)=>a.version-b.version)));
      note("版本比较不会改动已有计划。");
      if (!record.builtin && newer && other.version===latest)
        diffHost.append(workflowNote("回退会按 v"+record.version+" 的原始内容新增 v"+(latest+1)+"，历史计划保留。"),
          button("workflow-rollback","按 v"+record.version+" 回退为新版本",()=>persist(record,definition,false,true)));
    }));
    const preview = h("div",{id:"workflow-plan","aria-live":"polite"});
    let generation = 0;
    function invalidate() {
      generation++;
      if (preview.children.length) {
        preview.replaceChildren();
        note("目录或参数有变化，请重新预览。");
      }
    }
    const workspace = h("input",{id:"workflow-workspace",class:"productivity-input",type:"text",autocomplete:"off",value:"",
      spellcheck:"false",placeholder:"已有项目的绝对路径",oninput:invalidate});
    const choose = button("workflow-choose","选择目录",()=>action("请在桌面窗口选择目录…",async()=>{
      const before = workspace.value;
      const picked = await request("choose_workspace",{});
      if (picked?.directory && before===workspace.value) { invalidate();workspace.value=picked.directory; }
      note("请核对目标项目和本次参数。");
    }));
    const parameters = definition.parameters.map(param => ({...param,control:h("input",{
      class:"productivity-input",type:"text","data-parameter":param.name,value:param.defaultValue,autocomplete:"off",
      spellcheck:"false",oninput:invalidate,
    })}));
    const input = () => ({id:record.id,version:record.version,digest:record.digest,workspace:workspace.value.trim(),
      parameters:Object.fromEntries(parameters.map(param=>[param.name,param.control.value]))});
    const prepare = button("workflow-preview","预览新计划",()=>action("正在核对路径、检查和预算…",async()=>{
      invalidate();
      if (!workspace.value.trim()) throw Error("请先选择项目目录。");
      const args=input(), snapshot=JSON.stringify(args), ticket=generation;
      const fresh=()=>ticket===generation && snapshot===JSON.stringify(input());
      const result=await request("workflow_preview",args);
      if (!fresh()) throw Error("目录或参数已变化，请重新预览。");
      if (!check(result)) return;
      const {requestId,digest,plan}=result, origin=plan?.workflowOrigin;
      const matches = plan => plan?.id && plan.revision===1 && plan.workflowOrigin?.id===record.id &&
        plan.workflowOrigin.version===record.version && plan.workflowOrigin.digest===record.digest;
      if (!matches(plan) || !requestId || !digest || !plan.stages?.length || origin.tasks?.length!==plan.stages.length ||
          plan.stages.some(stage=>!origin.tasks.some(task=>task.stageId===stage.id && task.taskId)))
        throw Error("预览中的工作流来源、版本或任务编号缺失。请重新核对。");
      const save = button("workflow-instantiate","确认保存计划草稿…",()=>action("请在本机窗口确认保存草稿。",async()=>{
        if (!fresh()) { invalidate(); throw Error("目录或参数已变化，请重新预览。"); }
        generation++;
        save.disabled = true;
        const saved=await request("stages_save",{requestId,digest});
        if (!check(saved)) return;
        if (!matches(saved.plan) || saved.plan.id!==plan.id)
          throw Error("保存回执与预览不匹配。请先在阶段计划核对原记录。");
        note("已保存计划草稿 "+plan.id+"，未派工。请到「阶段计划」查看。");
      }),true);
      preview.replaceChildren(h("h3",{class:"productivity-subheading",text:plan.title+" · "+plan.id}),
        workflowNote("目标项目 "+plan.workspace+" · 来源 "+workflowKey(record)+" · "+origin.digest),
        h("p",{text:plan.objective}),
        h("ul",{id:"workflow-adjustments",class:"productivity-list"},origin.adjustments.map(text=>h("li",{text}))),
        workflowStages(plan,origin),workflowBar(save));
      note("请核对调整后的预算、任务编号和实际检查路径。确认保存不会启动任务。");
    }),true);
    content.replaceChildren(workflowField("工作流与版本",versions),
      workflowBar(button("workflow-edit",record.builtin||newer?"复制并编辑":"编辑工作流",()=>edit(record,structuredClone(definition))),
        ...(otherVersions.length?[workflowField("对照版本",target),compare]:[])),
      diffHost, h("h3",{class:"productivity-subheading",text:definition.title}),
      workflowNote(workflowKey(record)+" · "+record.digest), h("p",{text:definition.objective}),
      workflowStages(definition),
      h("h3",{class:"productivity-subheading",text:"从此版本创建计划草稿"}),
      workflowField("目标项目",workspace),workflowBar(choose),
      workflowGrid(...parameters.map(param=>workflowField(param.label+" · "+(param.kind==="path"?"项目相对路径":"文本"),param.control))),
      workflowBar(prepare),preview);
  }

  function saveInput(record,definition,copy,rollback=false) {
    return {id:copy?null:record.id,expectedVersion:copy?null:currentVersion(record),
      definition:structuredClone(workflowShape(definition)),rollbackVersion:rollback?record.version:null};
  }
  function persist(record,definition,copy,rollback=false) {
    return action("正在校验工作流定义…",async()=>{
      const input=saveInput(record,definition,copy,rollback);
      if (!check(await request("workflow_check",input))) return;
      if (JSON.stringify(input.definition)!==JSON.stringify(definition)) throw Error("编辑内容已变化，请重新检查。");
      note("请在本机窗口核对并确认保存工作流。");
      const saved=await request("workflow_save",input);
      if (!check(saved)) return;
      const next=saved.record;
      if (!next?.id || !next.digest || next.builtin!==false || next.version!==(input.expectedVersion??0)+1 ||
        (copy ? catalog.some(item=>item.id===next.id) : next.id!==record.id))
        throw Error("工作流版本回执不匹配，请先刷新列表。");
      workflowShape(next.definition);
      catalog = [{id:next.id,version:next.version,title:next.definition.title,digest:next.digest,builtin:false}, ...catalog];
      show(next);
      note((rollback?"已回退并新增版本 ":"已保存工作流 ")+workflowKey(next)+"。历史计划未变，未派工。");
      status.scrollIntoView?.({block:"nearest"});
    });
  }

  function edit(record,draft) {
    open.hidden = true;
    const copy = record.builtin || record.version!==currentVersion(record);
    const form = h("fieldset",{class:"workflow-editor"});
    const json = h("textarea",{id:"workflow-json",class:"productivity-input",rows:12,spellcheck:"false"});
    const writeJson = () => {
      json.value = JSON.stringify(draft,null,2);
      form.disabled = false;
    };
    json.addEventListener("input",()=>{
      form.disabled = true;
      note("请应用或放弃 JSON 修改，再继续编辑。");
    });
    const field = (label,row,key,id,mode="text") => {
      const lines = mode==="lines";
      const multiline = lines || mode==="textarea";
      const input = h(multiline?"textarea":"input", {id, "data-field":key,
        type:multiline?undefined:mode, class:"productivity-input",rows:multiline?2:undefined,
        value:lines?row[key].join("\n"):row[key], autocomplete:"off",oninput:()=>{
          if (busy || form.disabled) return;
          row[key]=lines ? input.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
            : mode==="number"?Number(input.value):input.value;
          writeJson();
          note("内容已修改。保存前会重新校验。");
        }});
      return workflowField(label,input);
    };
    const validate = button("workflow-check","校验定义",()=>action("正在检查各阶段…",async()=>{
      if (form.disabled) throw Error("请先应用 JSON 修改。");
      if (check(await request("workflow_check",saveInput(record,draft,copy)))) note("定义校验通过。尚未保存。");
    }));
    const apply = button("workflow-apply-json","校验并应用 JSON",()=>action("正在校验高级定义…",async()=>{
      const source=json.value;
      const parsed=parseWorkflowJson(source);
      if (!check(await request("workflow_check",saveInput(record,parsed,copy)))) return;
      if (source!==json.value) throw Error("JSON 已变化，请重新校验。");
      edit(record,parsed);
      note("定义已更新到表单，尚未保存。");
    }));
    writeJson();
    form.append(h("legend",{text:"编辑工作流 · 基于 "+workflowKey(record)}),
      field("工作流名称",draft,"title","workflow-title"),
      field("总体目标",draft,"objective","workflow-objective","textarea"),
      workflowGrid(...draft.parameters.map(param=>field(param.label+" · {{"+param.name+"}} 默认值",param,"defaultValue"))),
      h("h3",{class:"productivity-subheading",text:"阶段与交付"}),
      ...draft.stages.map(stage=>h("details",{},
        h("summary",{text:stage.id+" · "+stage.role}),
        workflowNote("模板 "+stage.templateId+" v"+stage.templateVersion+" · 依赖 "+flowLines(stage.dependencies.map(ref=>ref.stageId))),
        field("角色",stage,"role"),
        workflowGrid(field("超时秒数",stage,"timeoutSeconds",undefined,"number"),field("轮次上限",stage,"maxAttempts",undefined,"number")),
        workflowGrid(field("交付物（每行一项）",stage,"deliverables",undefined,"lines"),
          field("交付条件（每行一项）",stage,"deliveryConditions",undefined,"lines")))),
      h("h3",{class:"productivity-subheading",text:"模板与必需检查"}),
      ...draft.templates.map(template=>h("details",{},
        h("summary",{text:template.id+" v"+template.version+" · "+template.checks.length+" 项检查"}),
        field("阶段目标",template,"objective",undefined,"textarea"),
        field("允许修改的相对路径（每行一项）",template,"allowedChanges",undefined,"lines"),
        ...template.checks.map(item=>item.kind==="semantic"
          ? field("人工核对 "+item.id,item,"definition",undefined,"textarea")
          : workflowGrid(field("Node 测试文件 "+item.id,item,"file"), field("输入文件（每行一项）",item,"inputs",undefined,"lines"))))));
    content.replaceChildren(form,h("details",{},
      h("summary",{text:"高级编辑 · 工作流 JSON"}),
      workflowNote("可调整依赖、参数和模板引用。只支持人工核对与 Node 测试。不要填写会话、授权、模型或结果。"),
      workflowField("完整定义",json), workflowBar(apply,button("workflow-reset-json","放弃 JSON 修改",()=>{
        writeJson();note("已恢复表单中的定义。");
      }))),
      workflowBar(validate,
        button("workflow-save",copy?"保存为新工作流":"保存新版本",()=>{
          if (form.disabled) return warn("请先应用 JSON 修改。");
          void persist(record,draft,copy);
        },true),
        ...(copy?[]:[button("workflow-copy","另存为新工作流",()=>{
          if (form.disabled) return warn("请先应用 JSON 修改。");
          void persist(record,draft,true);
        })]),
        button("workflow-cancel","放弃编辑",()=>{ show(record);note("已返回原版本。"); })));
    note(copy?"编辑此副本不会修改原版本。":"保存将新增一个版本。已有计划继续引用原版本。");
  }
  return root;
}

const feedbackStates = {proposed:"待处理", deferred:"稍后处理", adopted:"已采纳", rolled_back:"已回退"};
const feedbackActions = {adopt:"采纳", defer:"稍后处理", ignore:"忽略", rollback:"回退"};
function feedbackCard(item, decide) {
  const {state,sourceVersion,resultVersion,recurrence} = item;
  const pending = state==="proposed" || state==="deferred";
  const actions = pending ? ["adopt", ...(state==="proposed"?["defer"]:[]), "ignore"]
    : state==="adopted" && item.canRollback===true ? ["rollback"] : [];
  const version = "源模板 v"+sourceVersion+(resultVersion ? " · 结果 v"+resultVersion : "");
  return h("li", {class:"feedback-item","data-feedback-id":item.id},
    h("div",{class:"productivity-toolbar"},h("strong",{text:"Node 测试 · "+item.checkId}),
      h("span",{class:"feedback-state",text:feedbackStates[state]}),
      h("span",{class:"productivity-meta",text:version})),
    h("p",{text:"命中 "+item.hits+" / "+item.samples+" 个任务 · 项目 "+item.projectId}),
    h("p",{class:"productivity-note",text:"只调整该项检查的工作目录（cwd），从原目录改到对应子模块。"}),
    h("dl",{class:"feedback-diff"},
      h("dt",{text:"原目录"}),h("dd",{class:"feedback-from",text:item.from}),
      h("dt",{text:"建议目录"}),h("dd",{class:"feedback-to",text:item.to})),
    h("div",{class:"feedback-evidence"},"证据引用",
      item.evidence.map(ref=>h("code",{text:ref}))),
    !pending ? h("p",{class:"feedback-recurrence",text:recurrence
      ? "采纳后复发 "+recurrence.hits+" / "+recurrence.samples+" 个任务"+(recurrence.samples<10?"，样本不足，继续观察。":"")
      : "采纳后复发情况尚无统计，继续观察。"}) : null,
    state==="adopted" ? h("p",{class:"productivity-note",text:item.canRollback
      ? "回退将按源版本恢复工作目录，并保存为新版本。" : "当前版本不支持直接回退，请核对版本历史。"}) : null,
    actions.length ? h("div",{class:"productivity-toolbar"},actions.map(action=>
      h("button",{type:"button",class:"productivity-button","data-feedback-action":action,
        text:feedbackActions[action]+"…",onclick:()=>decide(item,action)}))) : null);
}

// A panel belongs to a single detail request. Neither detached controls nor a
// late confirmation from a different template can replace the current view.
async function loadFeedback(host, templateId, desktop, current, refresh, message) {
  const status = h("p",{id:"feedback-status",class:"productivity-note",role:"status",text:message||"正在核对任务证据…"});
  const list = h("ul",{class:"productivity-list"});
  let busy = false;
  const reload = h("button",{type:"button",id:"feedback-refresh",class:"productivity-button",text:"刷新建议",
    onclick:()=>{ if (current() && !busy) refresh(); }});
  const observation = h("p",{id:"feedback-observation",class:"productivity-note"});
  host.replaceChildren(h("div",{class:"productivity-toolbar"},
    h("h3",{class:"productivity-subheading",text:"改进建议 · "+templateId}),reload),
    h("p",{class:"productivity-note",text:"请在桌面窗口核对并确认处理。采纳和回退只影响后续草稿，保留原任务、模型和写入范围，不派工。"}),
    status,observation,list);
  const available = () => desktop?.available && typeof desktop.request==="function";
  const error = text => {
    list.replaceChildren();
    observation.textContent="";
    status.className="productivity-issue";
    status.textContent=text;
  };
  const offline = "当前连接无法查看改进建议，请在受控桌面端重新打开已保存任务。";
  async function decide(item,action) {
    if (!current() || busy) return;
    if (!available()) return error(offline);
    busy = true;
    reload.disabled = true;
    for (const button of list.querySelectorAll("button")) button.disabled=true;
    status.textContent="请在桌面窗口确认"+feedbackActions[action]+"。";
    try {
      const {id,evidenceDigest,sourceVersion}=item;
      const result=await desktop.request("feedback_decide",{templateId,id,evidenceDigest,sourceVersion,action});
      if (!current()) return;
      if (!available()) return error(offline);
      if (result?.ok!==true) return error("未收到有效回执。请刷新建议核对结果。");
      refresh("已"+feedbackActions[action]+"。",true);
    } catch (e) {
      if (!current()) return;
      if (!available()) return error(offline);
      if (e?.code==="CONFIRMATION_CANCELLED") {
        status.textContent="已取消，未改动模板。";
        for (const button of list.querySelectorAll("button")) button.disabled=false;
      } else error((e?.message || "未能核对处理结果。")+" 请刷新建议后再处理。");
    } finally {
      busy=false;
      reload.disabled=false;
    }
  }
  try {
    if (!available()) return error(offline);
    const result=await desktop.request("feedback_list",{templateId});
    if (!current()) return;
    if (!available()) return error(offline);
    if (!Array.isArray(result?.items) || typeof result.observation!=="string" || result.items.some(item=>
      item?.templateId!==templateId || !item.id || !item.evidenceDigest || !Number.isSafeInteger(item.sourceVersion)
      || !Object.hasOwn(feedbackStates,item.state) || !Array.isArray(item.evidence)))
      return error("建议与当前模板不匹配，请刷新建议。");
    observation.textContent=result.observation;
    status.textContent=(message||"")+(result.items.length ? "" : "当前没有可显示的建议。");
    list.replaceChildren(...result.items.map(item=>feedbackCard(item,decide)));
  } catch (e) {
    if (current()) error((message||"")+"无法读取改进建议。"+(e?.message??"请核对桌面版本。"));
  }
}

/** Mount the productivity view into a host element owned by the shell. */
export function mountProductivity({ root, fetchJson, desktop = null }) {
  if (!root) throw new Error("mountProductivity needs a root element");
  if (typeof fetchJson !== "function") throw new Error("mountProductivity needs a fetchJson function");
  let disposed = false;
  let templatesRequest = 0;
  let detailRequest = 0;
  let notificationsRequest = 0;
  let previewRequest = 0;

  const templateList = h("ul", { class: "productivity-list", "aria-live": "polite" });
  const templateIssues = h("p", { class: "productivity-issue", role: "status" });
  const detailHost = h("div", { class: "productivity-detail" });
  const feedbackHost = h("div", { id:"template-feedback", class:"productivity-detail" });
  const includeArchived = h("input", { type: "checkbox", id: "productivity-archived" });
  const refreshTemplates = h("button", { type: "button", class: "productivity-button", text: "刷新模板" });

  const configHost = h("dl", { class: "productivity-config" });
  const pendingList = h("ul", { class: "productivity-list", "aria-live": "polite" });
  const notificationIssues = h("p", { class: "productivity-issue", role: "status" });
  const refreshNotifications = h("button", { type: "button", class: "productivity-button", text: "刷新待办" });
  const templateIdInput = h("input", { type: "text", id: "productivity-template-id", class: "productivity-input", placeholder: "模板编号（可选；填了就是新版本）", autocomplete: "off", spellcheck: "false" });
  const templateBodyInput = h("textarea", { id: "productivity-template-body", class: "productivity-input", rows: 4, spellcheck: "false", placeholder: "模板 JSON（名称、范围、检查定义）" });
  const saveTemplateButton = h("button", { type: "button", class: "productivity-button", text: "保存模板…" });
  const templateActionHost = h("div", { class: "productivity-detail", "aria-live": "polite" });
  const toggleNotifications = h("button", { type: "button", class: "productivity-button", text: "切换通知开关…" });
  const notificationActionHost = h("div", { class: "productivity-detail", "aria-live": "polite" });
  let archivedPending = null;
  let notificationConfig = null;

  const taskInput = h("input", { type: "text", id: "productivity-task-id", class: "productivity-input", placeholder: "任务编号", autocomplete: "off", spellcheck: "false" });
  const previewButton = h("button", { type: "button", class: "productivity-button", text: "预览导出" });
  const saveButton = h("button", { type: "button", class: "productivity-button", text: "保存导出…" });
  const previewHost = h("div", { class: "productivity-detail", "aria-live": "polite" });
  const saveHost = h("div", { class: "productivity-detail", "aria-live": "polite" });
  const diagnosisList = h("ul", { class: "productivity-list", "aria-live": "polite" });
  const diagnosisIssues = h("p", { class: "productivity-issue", role: "status" });
  const runDiagnosis = h("button", { type: "button", class: "productivity-button", text: "运行诊断" });
  let previewBody = null;
  saveButton.disabled = true;

  function clearDetail() {
    detailRequest++;
    detailHost.replaceChildren();
    feedbackHost.replaceChildren();
  }

  async function loadTemplates() {
    clearDetail();
    const request = ++templatesRequest;
    refreshTemplates.disabled = true;
    try {
      const suffix = includeArchived.checked ? "?includeArchived=1" : "";
      const body = await fetchJson(`${TEMPLATES}${suffix}`);
      if (disposed || request !== templatesRequest) return;
      templateList.replaceChildren(...(Array.isArray(body?.templates) && body.templates.length
        ? body.templates.map(summary => h("li", { class: "productivity-item" },
          h("span", { class: "productivity-item-text", text: templateLine(summary) }),
          h("button", {
            type: "button",
            class: "productivity-link",
            text: "版本历史",
            "aria-label": `查看 ${summary.name ?? summary.templateId} 的版本`,
            onclick: () => loadDetail(summary.templateId),
          }),
          ...(desktop?.available ? [h("button", {
            type:"button",class:"productivity-link feedback-open","data-template-id":summary.templateId,
            text:"改进建议","aria-label":"查看 "+(summary.name??summary.templateId)+" 的改进建议",
            onclick:()=>{ if (!disposed && request===templatesRequest) loadDetail(summary.templateId,true); },
          }),h("button", {
            type: "button",
            class: "productivity-link",
            text: "归档",
            "aria-label": `归档 ${summary.name ?? summary.templateId}`,
            onclick: event => archiveTemplate(summary.templateId, event.currentTarget),
          })] : [])))
        : [h("li", { class: "productivity-empty", text: "还没有保存的模板。" })]));
      templateIssues.textContent = Array.isArray(body?.issues) && body.issues.length ? body.issues.join(" ") : "";
    }
    catch (error) {
      if (disposed || request !== templatesRequest) return;
      templateList.replaceChildren(h("li", { class: "productivity-empty", text: `模板读取失败：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed && request === templatesRequest) refreshTemplates.disabled = false;
    }
  }

  async function loadDetail(templateId, feedback=false, message="") {
    clearDetail();
    const request = detailRequest;
    if (feedback) {
      const current=()=>!disposed && request===detailRequest;
      void loadFeedback(feedbackHost,templateId,desktop,current,(notice,changed)=>{
        if (changed) void loadTemplates();
        void loadDetail(templateId,true,notice);
      },message);
    }
    try {
      const body = await fetchJson(`${TEMPLATES}/${encodeURIComponent(templateId)}`);
      if (disposed || request !== detailRequest) return;
      const versions = Array.isArray(body?.versions) ? body.versions : [];
      detailHost.replaceChildren(
        h("h3", { class: "productivity-subheading", text: `版本历史：${templateId}` }),
        h("ul", { class: "productivity-list" }, ...versions.map(item => h("li", { class: "productivity-item" },
          h("span", { class: "productivity-item-text", text: `${templateLine(item)} · ${item.createdAt ?? NA}` })))),
        h("p", { class: "productivity-note", text: "版本历史在这里只读；保存新版本与归档都由受控桌面壳执行，页面不写文件、不建版本。" }));
    }
    catch (error) {
      if (disposed || request !== detailRequest) return;
      detailHost.replaceChildren(h("p", { class: "productivity-issue", text: `版本读取失败：${error?.message ?? "未知错误"}` }));
    }
  }

  async function saveTemplate() {
    if (!desktop?.available || typeof desktop.request !== "function") {
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "这个页面连不到受控桌面壳；保存模板只能在桌面窗口里做。" }));
      return;
    }
    const text = templateBodyInput.value.trim();
    if (!text) {
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "先粘贴模板 JSON；页面不会替你编一个模板。" }));
      return;
    }
    let body;
    try {
      body = JSON.parse(text);
    }
    catch (error) {
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: `模板 JSON 不合法：${error?.message ?? "未知错误"}` }));
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "模板必须是一个 JSON 对象。" }));
      return;
    }
    const templateId = templateIdInput.value.trim();
    saveTemplateButton.disabled = true;
    templateActionHost.replaceChildren(h("p", { class: "productivity-note", text: "正在交给受控桌面壳保存；页面自己不写文件、不建版本。" }));
    try {
      const saved = await desktop.request("productivity_template_save", templateId ? { template: body, templateId } : { template: body });
      if (disposed) return;
      const summary = saved?.template ?? {};
      templateActionHost.replaceChildren(
        h("p", { class: "productivity-item-text", text: `已${saved?.created ? "新建模板" : "保存新版本"}：${summary.templateId ?? templateId} 第 ${summary.templateVersion ?? NA} 版` }),
        h("p", { class: "productivity-note", text: "模板只保存预设；它本身不携带授权，实例化才会产生新的任务身份。" }));
      templateBodyInput.value = "";
      templateIdInput.value = "";
      archivedPending = null;
      await loadTemplates();
    }
    catch (error) {
      if (disposed) return;
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: `未保存：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed) saveTemplateButton.disabled = false;
    }
  }

  async function archiveTemplate(templateId, button) {
    if (!desktop?.available || typeof desktop.request !== "function") {
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "这个页面连不到受控桌面壳；归档只能在桌面窗口里做。" }));
      return;
    }
    if (archivedPending !== templateId) {
      archivedPending = templateId;
      button.textContent = "确认归档";
      setTimeout(() => {
        if (archivedPending !== templateId) return;
        archivedPending = null;
        button.textContent = "归档";
      }, 4000);
      templateActionHost.replaceChildren(h("p", { class: "productivity-note", text: `再点一次「确认归档」才会归档 ${templateId}；4 秒内不点就取消。` }));
      return;
    }
    archivedPending = null;
    button.disabled = true;
    templateActionHost.replaceChildren(h("p", { class: "productivity-note", text: "正在把归档请求交给受控桌面壳…" }));
    try {
      await desktop.request("productivity_template_archive", { templateId });
      if (disposed) return;
      templateActionHost.replaceChildren(
        h("p", { class: "productivity-item-text", text: `已归档：${templateId}` }),
        h("p", { class: "productivity-note", text: "归档只改模板状态；已派生的任务与它们的约定不受影响。" }));
      await loadTemplates();
    }
    catch (error) {
      if (disposed) return;
      templateActionHost.replaceChildren(h("p", { class: "productivity-issue", text: `未归档：${error?.message ?? "未知错误"}` }));
      button.textContent = "归档";
    }
    finally {
      if (!disposed) button.disabled = false;
    }
  }

  async function toggleNotificationConfig() {
    if (!desktop?.available || typeof desktop.request !== "function") {
      notificationActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "这个页面连不到受控桌面壳；通知开关只能在桌面窗口里改。" }));
      return;
    }
    if (!notificationConfig) {
      notificationActionHost.replaceChildren(h("p", { class: "productivity-issue", text: "先刷新待办，读到当前开关再切换。" }));
      return;
    }
    const next = { ...notificationConfig, enabled: notificationConfig.enabled !== true };
    toggleNotifications.disabled = true;
    notificationActionHost.replaceChildren(h("p", { class: "productivity-note", text: `正在请求把通知${next.enabled ? "打开" : "关掉"}…` }));
    try {
      const applied = await desktop.request("productivity_notification_config", { config: next });
      if (disposed) return;
      notificationConfig = applied?.config ?? next;
      notificationActionHost.replaceChildren(
        h("p", { class: "productivity-item-text", text: `通知现在${notificationConfig.enabled === true ? "已开启" : "已关闭"}。` }),
        h("p", { class: "productivity-note", text: "只改开关；类别与节流间隔保持你之前保存的值，通知也不会替你批准或重试。" }));
      await loadNotifications();
    }
    catch (error) {
      if (disposed) return;
      notificationActionHost.replaceChildren(h("p", { class: "productivity-issue", text: `未改动：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed) toggleNotifications.disabled = !desktop?.available || notificationConfig === null;
    }
  }

  async function loadNotifications() {
    const request = ++notificationsRequest;
    refreshNotifications.disabled = true;
    try {
      const body = await fetchJson(NOTIFICATIONS);
      if (disposed || request !== notificationsRequest) return;
      const config = body?.config ?? {};
      notificationConfig = config && typeof config === "object" && typeof config.enabled === "boolean" ? config : null;
      toggleNotifications.disabled = !desktop?.available || notificationConfig === null;
      const reasons = config.reasons ?? {};
      configHost.replaceChildren(
        h("dt", { text: "通知开关" }),
        h("dd", { text: config.enabled === true ? "已开启" : "已关闭" }),
        h("dt", { text: "节流间隔" }),
        h("dd", { text: typeof config.minIntervalMs === "number" ? `${Math.round(config.minIntervalMs / 1000)} 秒` : NA }),
        h("dt", { text: "类别" }),
        h("dd", { text: Object.keys(REASON_LABELS).map(reason => `${reasonLabel(reason)}${reasons[reason] === true ? "✓" : "✕"}`).join(" · ") }));
      const pending = Array.isArray(body?.pending) ? body.pending : [];
      pendingList.replaceChildren(...(pending.length
        ? pending.map(item => h("li", { class: "productivity-item" },
          h("span", { class: "productivity-item-text", text: `${reasonLabel(item.reason)} · ${item.taskTitle ?? item.taskId ?? NA}` }),
          h("span", { class: "productivity-meta", text: item.readyAt ? `节流至 ${item.readyAt}` : (item.occurredAt ?? NA) })))
        : [h("li", { class: "productivity-empty", text: "当前没有待发出的通知。" })]));
      notificationIssues.textContent = Array.isArray(body?.issues) && body.issues.length ? body.issues.join(" ") : "";
    }
    catch (error) {
      if (disposed || request !== notificationsRequest) return;
      pendingList.replaceChildren(h("li", { class: "productivity-empty", text: `通知读取失败：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed && request === notificationsRequest) refreshNotifications.disabled = false;
    }
  }

  async function loadPreview() {
    const request = ++previewRequest;
    const taskId = taskInput.value.trim();
    if (!taskId) {
      previewHost.replaceChildren(h("p", { class: "productivity-issue", text: "先填写任务编号。" }));
      return;
    }
    previewButton.disabled = true;
    saveButton.disabled = true;
    try {
      const body = await fetchJson(`${PREVIEW}/${encodeURIComponent(taskId)}`);
      if (disposed || request !== previewRequest) return;
      previewBody = body;
      previewHost.replaceChildren(
        h("ul", { class: "productivity-list" }, ...exportSummaryLines(body).map(line => h("li", { class: "productivity-item-text", text: line }))),
        h("h3", { class: "productivity-subheading", text: "已知限制" }),
        h("ul", { class: "productivity-list" }, ...limitationLines(body).map(line => h("li", { class: "productivity-item-text", text: line }))),
        h("p", { class: "productivity-note", text: desktop?.available
          ? "保存导出会交给受控桌面壳：目录在原生对话框里选，确认窗口会说明写哪个任务、多少字节；页面自己不写文件。"
          : "保存导出只能在受控桌面壳里完成（原生目录选择 + 确认）；这个页面不会自己写文件。" }));
      saveButton.disabled = !desktop?.available;
    }
    catch (error) {
      if (disposed || request !== previewRequest) return;
      previewHost.replaceChildren(h("p", { class: "productivity-issue", text: `预览失败：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed && request === previewRequest) previewButton.disabled = false;
    }
  }

  async function saveExport() {
    if (!desktop?.available || typeof desktop.request !== "function") {
      saveHost.replaceChildren(h("p", { class: "productivity-issue", text: "这个页面连不到受控桌面壳，保存导出只能在桌面窗口里做。" }));
      return;
    }
    if (!previewBody || typeof previewBody.taskId !== "string" || typeof previewBody.digest !== "string") {
      saveHost.replaceChildren(h("p", { class: "productivity-issue", text: "先预览一次导出；保存必须带同一份内容的摘要。" }));
      return;
    }
    saveButton.disabled = true;
    saveHost.replaceChildren(h("p", { class: "productivity-note", text: "正在等待桌面目录选择与确认；不会自动选目录。" }));
    try {
      const saved = await desktop.request("productivity_export_save", { taskId: previewBody.taskId, digest: previewBody.digest });
      if (disposed) return;
      saveHost.replaceChildren(
        h("p", { class: "productivity-item-text", text: `已保存：${saved?.file ?? NA}（${formatBytes(saved?.bytes)}）` }),
        h("p", { class: "productivity-note", text: "目录由你在原生对话框里选择；写盘内容与预览摘要一致才会成功。" }));
    }
    catch (error) {
      if (disposed) return;
      saveHost.replaceChildren(h("p", { class: "productivity-issue", text: `未保存：${error?.message ?? "未知错误"}` }));
    }
    finally {
      if (!disposed) saveButton.disabled = false;
    }
  }

  async function loadDiagnosis() {
    runDiagnosis.disabled = true;
    diagnosisIssues.textContent = "正在观察当前进程…";
    try {
      const report = await fetchJson(READINESS);
      if (disposed) return;
      diagnosisList.replaceChildren(...readinessLines(report).map(line => h("li", { class: "productivity-item-text", text: line })),
        h("li", { class: "productivity-item-text", text: nextActionLine(report) }));
      diagnosisIssues.textContent = `观察时间：${report?.observedAt ?? NA}`;
    }
    catch (error) {
      if (disposed) return;
      diagnosisList.replaceChildren();
      diagnosisIssues.textContent = `诊断读取失败：${error?.message ?? "未知错误"}`;
    }
    finally {
      if (!disposed) runDiagnosis.disabled = false;
    }
  }

  globalThis.window?.addEventListener?.("workbench-sourcechange",clearDetail);
  refreshTemplates.addEventListener("click", loadTemplates);
  includeArchived.addEventListener("change", loadTemplates);
  refreshNotifications.addEventListener("click", loadNotifications);
  saveTemplateButton.addEventListener("click", saveTemplate);
  toggleNotifications.addEventListener("click", toggleNotificationConfig);
  previewButton.addEventListener("click", loadPreview);
  saveButton.addEventListener("click", saveExport);
  runDiagnosis.addEventListener("click", loadDiagnosis);
  taskInput.addEventListener("keydown", event => { if (event.key === "Enter") loadPreview(); });

  root.replaceChildren(
    section("项目模板", "在桌面「新建任务 → 项目模板」可用表单保存和载入草稿。这里可以查看版本、归档或使用高级 JSON。每项新任务都需重新选择模型并单独确认。"),
    h("div", { class: "productivity-toolbar" }, refreshTemplates, h("label", { class: "productivity-check", for: "productivity-archived" }, includeArchived, " 显示已归档")),
    templateIssues,
    templateList,
    feedbackHost,
    h("div", { class: "productivity-toolbar" }, templateIdInput, saveTemplateButton),
    templateBodyInput,
    templateActionHost,
    detailHost,
    workflowPanel(desktop, () => disposed),
    section("桌面通知", "通知只在受控桌面壳中显示，按真实事件去重；它不是任务状态，也不会替你批准、重试或延时。"),
    h("div", { class: "productivity-toolbar" }, refreshNotifications, toggleNotifications),
    configHost,
    notificationIssues,
    notificationActionHost,
    pendingList,
    section("脱敏导出", "导出只包含白名单字段，目标是你在原生对话框中选择的目录；页面只做预览。"),
    h("div", { class: "productivity-toolbar" }, taskInput, previewButton, saveButton),
    previewHost,
    saveHost,
    section("安装诊断", "五层各自回答一个能不能用的问题；未知就是没有证据，不是通过。诊断只读当前进程，不派工、不准备模型。"),
    h("div", { class: "productivity-toolbar" }, runDiagnosis),
    diagnosisList,
    diagnosisIssues);

  loadTemplates();
  loadNotifications();
  return {
    dispose() {
      disposed = true;
      globalThis.window?.removeEventListener?.("workbench-sourcechange",clearDetail);
    },
    reload() {
      if (disposed) return;
      loadTemplates();
      loadNotifications();
    },
  };
}
