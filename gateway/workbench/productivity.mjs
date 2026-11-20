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
 *     The page never writes a file, never learns a directory and never
 *     instantiates a template by itself.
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

  async function loadTemplates() {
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

  async function loadDetail(templateId) {
    const request = ++detailRequest;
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
    section("项目模板", "模板只保存预设：名称、范围、检查定义和可选的选择建议。保存与归档交给受控桌面壳执行，页面不写文件；实例化会产生新的任务身份，旧模板不携带授权。"),
    h("div", { class: "productivity-toolbar" }, refreshTemplates, h("label", { class: "productivity-check", for: "productivity-archived" }, includeArchived, " 显示已归档")),
    templateIssues,
    templateList,
    h("div", { class: "productivity-toolbar" }, templateIdInput, saveTemplateButton),
    templateBodyInput,
    templateActionHost,
    detailHost,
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
    dispose() { disposed = true; },
    reload() {
      if (disposed) return;
      loadTemplates();
      loadNotifications();
    },
  };
}
