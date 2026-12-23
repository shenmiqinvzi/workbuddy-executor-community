import { AdmissionError, type ModelPolicy } from "./collaboration.js";
import { desktopExact, panelChecks } from "./desktop-dispatch.js";
import { checkTemplateScope, mapTemplateChecks } from "./desktop-isolation-checks.js";
import { desktopProjectId, resolveDesktopProject } from "./desktop-projects.js";
import { instantiateTemplate, type ProjectTemplateStore } from "./project-template.js";
import { TASK_CONTRACT_LIMITS } from "./task-contract.js";

// Read the newest version from the same local store as the template catalog.
// Return editable terms only. Selection, session, identity, consent and the
// original project path must never be restored by loading a template.
export function loadDesktopTemplate(
  templates: Pick<ProjectTemplateStore, "versions">, input: unknown,
  policy: Pick<ModelPolicy, "maxAttempts" | "maxTimeoutSeconds">,
) {
  desktopExact(input, ["templateId", "workspace"]);
  if (typeof input.templateId !== "string" || !/^tmpl-[A-Za-z0-9-]{8,64}$/.test(input.templateId))
    throw new AdmissionError("INVALID_REQUEST", "模板编号格式不正确。");
  const template = templates.versions(input.templateId)[0];
  if (!template) throw new AdmissionError("TEMPLATE_NOT_FOUND", "未找到模板，请刷新模板列表。");
  const target = resolveDesktopProject(input.workspace);
  if (!target.ok) throw new AdmissionError(target.code, target.message);
  const result = instantiateTemplate(template, {
    workspaceId: desktopProjectId(target.identity), policyMaxAttempts: policy.maxAttempts,
    policyMaxTimeoutSeconds: policy.maxTimeoutSeconds,
  });
  if (!result.ok) {
    if (result.rejection.code === "template_archived") throw new AdmissionError("TEMPLATE_ARCHIVED", "该模板已归档，请重新选择。");
    if (result.rejection.code === "policy_activation_unsupported") throw new AdmissionError("TEMPLATE_UNSUPPORTED", "策略建议不能直接用作派工模板。");
    throw new AdmissionError("TEMPLATE_INVALID", `模板的 ${result.rejection.field} 未通过校验，请检查模板。`);
  }
  const { contract, notes } = result.draft;
  const { title, objective, scope, timeoutSeconds, maxAttempts } = contract;
  if (objective.length > 8000 || contract.requiredChecks.length > 20)
    throw new AdmissionError("TEMPLATE_INVALID", "桌面草稿最多支持 8000 字的目标和 20 项验收检查，请精简模板。");
  const workspace = target.identity.realPath;
  checkTemplateScope(workspace, scope);
  const requiredChecks = mapTemplateChecks(workspace, contract.requiredChecks, template.project.workspaceRoot);
  for (const [index, check] of requiredChecks.entries()) {
    // Each desktop row must round-trip without a change of kind. A semantic
    // note may contain a copied command, even a complete CommandSpec.
    if (/[\r\n\u2028\u2029]/.test(check.definition) || panelChecks([check.definition])[0]!.kind !== check.kind)
      throw new AdmissionError("TEMPLATE_INVALID", `第 ${index + 1} 项检查无法安全地载入为单行。请拆分多行说明，避免把程序 JSON 用作文字说明。`);
    if (check.definition.length > TASK_CONTRACT_LIMITS.checkDefinitionCharacters)
      throw new AdmissionError("TEMPLATE_INVALID", `第 ${index + 1} 项检查映射后的路径过长，请精简检查。`);
  }
  return { name: template.name, warnings: notes, project: { titleTemplate: title, objectiveTemplate: objective, scope, requiredChecks, timeoutSeconds, maxAttempts } };
}
