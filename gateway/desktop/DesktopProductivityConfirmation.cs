using System.Text.Json;

namespace WorkBuddy.Workbench;

/// <summary>
/// Native confirmations for the two local writes this build owns: saving a project template and
/// writing a redacted delivery export. Both dialogs show what will be written and require an
/// explicit checkbox; closing the dialog cancels without touching the task record.
/// </summary>
internal static class DesktopProductivityConfirmation
{
    public static DialogAnswer Show(IWin32Window owner, string title, string summary, string consentText, string confirmText)
    {
        using var dialog = new Form
        {
            Text = title,
            Width = 720,
            Height = 560,
            MinimumSize = new Size(560, 420),
            StartPosition = FormStartPosition.CenterParent,
            MinimizeBox = false,
            MaximizeBox = false,
            BackColor = Color.FromArgb(243, 246, 248),
            Font = new Font("Microsoft YaHei UI", 10),
        };
        var text = new TextBox { Text = summary, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill, BorderStyle = BorderStyle.None, BackColor = Color.White };
        var consent = new CheckBox { Text = consentText, AutoSize = true, Margin = new Padding(8) };
        var confirm = new Button { Text = confirmText, AutoSize = true, Enabled = false, DialogResult = DialogResult.OK, Padding = new Padding(8) };
        var cancel = new Button { Text = "返回", AutoSize = true, DialogResult = DialogResult.Cancel, Padding = new Padding(8) };
        consent.CheckedChanged += (_, _) => confirm.Enabled = consent.Checked;
        var footer = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FlowDirection = FlowDirection.LeftToRight, Padding = new Padding(12), WrapContents = true };
        footer.Controls.Add(consent);
        footer.SetFlowBreak(consent, true);
        footer.Controls.Add(confirm);
        footer.Controls.Add(cancel);
        var content = new Panel { Dock = DockStyle.Fill, Padding = new Padding(20) };
        content.Controls.Add(text);
        dialog.Controls.Add(content);
        dialog.Controls.Add(footer);
        dialog.CancelButton = cancel;
        // No default AcceptButton: Enter must not save anything by accident.
        dialog.Shown += (_, _) => { text.SelectionStart = 0; text.SelectionLength = 0; consent.Focus(); };
        return ConfirmationDialogs.Answer(dialog, owner, consent, confirm, cancel);
    }

    public static DialogAnswer ShowExportSave(IWin32Window owner, JsonElement parameters, string directory)
    {
        var taskId = parameters.GetProperty("taskId").GetString();
        var digest = parameters.GetProperty("digest").GetString();
        var summary = "将把当前任务的脱敏导出写入你选定的文件夹。\r\n\r\n"
            + $"文件夹\r\n{directory}\r\n\r\n"
            + $"任务编号：{taskId}\r\n预览指纹：{digest}\r\n\r\n"
            + "导出只包含字段白名单里的快照：任务结论、契约要点、证据类型、统计覆盖与已知限制。"
            + "不包含凭据、账号、聊天正文、原生日志或数据库，也不会按路径读取任何本机文件。\r\n\r\n"
            + "如果任务在预览之后发生变化，本次保存会取消，不会留下半份文件；同名文件不会被覆盖。";
        return Show(owner, "保存脱敏导出", summary, "我已核对文件夹与预览指纹", "保存导出");
    }

    public static DialogAnswer ShowTemplateArchive(IWin32Window owner, JsonElement parameters, JsonElement checkedTemplate)
    {
        var templateId = parameters.GetProperty("templateId").GetString();
        var summary = checkedTemplate.TryGetProperty("template", out var template) && template.ValueKind == JsonValueKind.Object
            ? template
            : default;
        string Text(string name) => summary.ValueKind == JsonValueKind.Object && summary.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "未提供" : "未提供";
        string Number(string name) => summary.ValueKind == JsonValueKind.Object && summary.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number ? value.GetRawText() : "未提供";
        var body = $"模板编号：{templateId}\r\n\r\n"
            + $"名称\r\n{Text("name")}\r\n\r\n"
            + $"当前版本：第 {Number("templateVersion")} 版\r\n"
            + $"检查定义：{Number("checks")} 项\r\n"
            + $"允许修改范围：{Number("scopeItems")} 项\r\n\r\n"
            + "归档只把模板标记为不再出现在默认列表里，并把版本推进一版；已归档的模板再归档不会改任何东西。"
            + "它不动任务、不动授权、不动证据，也不会删除文件。";
        return Show(owner, "归档项目模板", body, "我已核对要归档的模板", "归档模板");
    }

    internal static string TemplateSummary(JsonElement parameters)
    {
        var template = parameters.GetProperty("template");
        var project = template.GetProperty("project");
        var scope = project.GetProperty("scope");
        string Paths(string key) => scope.TryGetProperty(key, out var paths) && paths.GetArrayLength() > 0
            ? string.Join("\r\n", paths.EnumerateArray().Select(path => "  " + path.GetString())) : "  无";
        var checks = project.GetProperty("requiredChecks").EnumerateArray().Select(check =>
            (check.GetProperty("kind").GetString() == "command" ? "[命令·审查时将真实执行] " : "[语义·由你人工核对] ")
            + check.GetProperty("definition").GetString());
        var policy = template.TryGetProperty("kind", out var kind) && kind.GetString() == "policy-suggestion";
        var version = parameters.TryGetProperty("templateId", out var id) || template.TryGetProperty("templateId", out id)
            ? $"为 {id.GetString()} 保存新版本，历史任务保持原约定。" : "新建模板并分配编号。";
        var root = project.TryGetProperty("workspaceRoot", out var origin) ? origin.GetString() : "未指定";
        var note = template.TryGetProperty("description", out var description) ? description.GetString() : null;
        return $"{version}\r\n{template.GetProperty("name").GetString()}\r\n{note}\r\n\r\n"
            + $"原项目\r\n{root}\r\n\r\n任务标题\r\n{project.GetProperty("titleTemplate")}\r\n\r\n任务目标\r\n{project.GetProperty("objectiveTemplate")}\r\n\r\n"
            + $"时限 {project.GetProperty("timeoutSeconds")} 秒，最多 {project.GetProperty("maxAttempts")} 轮。\r\n\r\n"
            + $"允许修改范围\r\n{Paths("allowedChanges")}\r\n\r\n允许的元数据\r\n{Paths("permittedMetadata")}\r\n\r\n"
            + $"独立验收要求\r\n{string.Join("\r\n", checks)}\r\n\r\n"
            + "仅保存本地模板。保存时不会执行命令或派工。新任务需要重新核对路径、选择模型并确认费用。"
            + (policy ? "\r\n政策建议只用于保存参考，不能激活或直接载入。" : string.Empty);
    }

    public static DialogAnswer ShowTemplateSave(IWin32Window owner, JsonElement parameters)
        => ConfirmationDialogs.Show(owner, "保存项目模板", TemplateSummary(parameters), "我已核对模板内容与检查定义", "保存模板", completeText: true);
}
