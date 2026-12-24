using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal static class DesktopWorkflowConfirmation
{
    // Render the complete checked definition as plain text, including unknown
    // future fields. Newlines inside a string must not look like a new field.
    private static readonly JsonSerializerOptions visible = new()
    {
        WriteIndented = true,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static string Summary(JsonElement parameters)
    {
        var id = parameters.GetProperty("id").GetString();
        var rollback = parameters.GetProperty("rollbackVersion");
        var definition = parameters.GetProperty("definition");
        var text = new StringBuilder();
        if (id is null) text.AppendLine("新建本机工作流，保存为第 1 版。");
        else
        {
            var current = parameters.GetProperty("expectedVersion").GetInt64();
            text.AppendLine($"工作流  {id}    当前第 {current} 版");
            text.AppendLine(rollback.ValueKind == JsonValueKind.Null
                ? $"将本次编辑保存为第 {current + 1} 版。"
                : $"回退到第 {rollback.GetInt64()} 版的定义，并保存为第 {current + 1} 版。");
        }
        text.AppendLine("仅保存到本机，不授权执行，不准备模型，不派工，不修改项目文件。")
            .AppendLine("已创建的计划和历史证据保持原版本。新任务须重新核对模型、费用和范围。");
        if (definition.TryGetProperty("title", out var title) && title.ValueKind == JsonValueKind.String)
            text.AppendLine().AppendLine("名称  " + JsonSerializer.Serialize(title, visible));
        if (definition.TryGetProperty("objective", out var objective) && objective.ValueKind == JsonValueKind.String)
            text.AppendLine("目标  " + JsonSerializer.Serialize(objective, visible));
        if (definition.TryGetProperty("stages", out var stages) && stages.ValueKind == JsonValueKind.Array)
        {
            text.AppendLine($"阶段概览  共 {stages.GetArrayLength()} 个阶段");
            var number = 0;
            foreach (var stage in stages.EnumerateArray())
            {
                string Value(string field) => stage.ValueKind == JsonValueKind.Object && stage.TryGetProperty(field, out var item)
                    ? JsonSerializer.Serialize(item, visible) : "未提供";
                text.AppendLine($"  {++number}. {Value("role")}  阶段编号 {Value("id")}")
                    .AppendLine($"     模板 {Value("templateId")} 第 {Value("templateVersion")} 版，时限 {Value("timeoutSeconds")} 秒，最多 {Value("maxAttempts")} 轮。");
            }
        }
        return text.AppendLine().AppendLine("完整定义（请核对模板版本、参数、依赖、检查及返工上限）")
            .Append(JsonSerializer.Serialize(definition, visible)).ToString();
    }

    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current, IWin32Window owner,
        ConfirmationController controller, Func<string, DialogAnswer> show)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("CONTROL_NOT_ENABLED", "当前连接无法核对工作流，请重新打开工作台。");
        }
        DesktopCommandError Changed() => new("DRAFT_CHANGED", "无法核对工作流版本，请重新加载。");

        CheckConnection();
        if (request.Action is "workflow_catalog" or "workflow_detail")
        {
            var result = await call(request.Action, request.Parameters);
            CheckConnection();
            return result;
        }
        if (request.Action is not ("workflow_check" or "workflow_save")) throw Changed();
        var validation = await call("workflow_check", request.Parameters);
        CheckConnection();
        static bool ValidIssue(JsonElement issue) => DesktopControlPolicy.HasExactFields(issue, "stageId", "field", "code", "message")
            && issue.GetProperty("stageId").ValueKind is JsonValueKind.String or JsonValueKind.Null
            && issue.GetProperty("field").ValueKind == JsonValueKind.String
            && issue.GetProperty("code").ValueKind == JsonValueKind.String
            && issue.GetProperty("message").ValueKind == JsonValueKind.String;
        if (DesktopControlPolicy.HasExactFields(validation, "ok", "issues")
            && validation.GetProperty("ok").ValueKind == JsonValueKind.False
            && validation.GetProperty("issues").ValueKind == JsonValueKind.Array
            && validation.GetProperty("issues").GetArrayLength() > 0
            && validation.GetProperty("issues").EnumerateArray().All(ValidIssue))
            return validation;
        if (!DesktopControlPolicy.HasExactFields(validation, "ok") || validation.GetProperty("ok").ValueKind != JsonValueKind.True)
            throw Changed();
        if (request.Action == "workflow_check") return validation;

        var summary = Summary(request.Parameters);
        var ticket = ConfirmationTicket.Local("workflow_save", request.Parameters, "workflow");
        var answer = controller.Ask(owner, ticket, _ => show(summary));
        if (!answer.Confirmed || !answer.ConsentFinal || !answer.ConfirmEnabledFinal)
            throw new DesktopCommandError("CONFIRMATION_CANCELLED", "工作流未保存，可以返回继续修改。");
        CheckConnection();
        return await call("workflow_save", request.Parameters);
    }

    public static DialogAnswer Show(IWin32Window owner, string text)
        => ConfirmationDialogs.Show(owner, "保存本机工作流（不授权执行）", text,
            "我已核对完整定义和版本，仅同意保存到本机", "保存工作流", completeText: true);
}
