using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal static class DesktopMemoryConfirmation
{
    private static DesktopCommandError Changed() => new("DRAFT_CHANGED", "无法核对项目记忆，请刷新项目后重新确认。");

    private static string Label(string action) => action switch
    {
        "enable" => "启用项目记忆",
        "disable" => "停用项目记忆",
        "approve" => "批准记忆条目",
        "edit" => "修改记忆条目",
        "revoke" => "撤回记忆条目",
        "clear" => "清除项目记忆",
        "export" => "导出项目记忆",
        _ => throw Changed(),
    };

    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current, IWin32Window owner,
        ConfirmationController controller, Func<string, string, DateTimeOffset, DialogAnswer> show, TimeProvider? clock = null)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("CONTROL_NOT_ENABLED", "当前连接无法执行此项目记忆操作，请重新核对桌面连接。");
        }
        CheckConnection();
        if (request.Action is "memory_list" or "memory_preview")
        {
            var response = await call(request.Action, request.Parameters);
            CheckConnection();
            // A preview cannot return a private ticket to the page.
            if (request.Action == "memory_preview" && !DesktopControlPolicy.IsDraftReference(response)) throw Changed();
            return response;
        }
        if (request.Action != "memory" || !DesktopControlPolicy.IsDraftReference(request.Parameters)) throw Changed();
        var requestId = request.Parameters.GetProperty("requestId").GetString();
        var digest = request.Parameters.GetProperty("digest").GetString();
        var review = await call("memory_review", request.Parameters);
        CheckConnection();
        if (!DesktopControlPolicy.HasExactFields(review, "requestId", "digest", "confirmationId", "workspace", "action", "description", "expiresAt")
            || !JsonElement.DeepEquals(request.Parameters.GetProperty("requestId"), review.GetProperty("requestId"))
            || !JsonElement.DeepEquals(request.Parameters.GetProperty("digest"), review.GetProperty("digest"))
            || !DesktopControlPolicy.IsUuid(review.GetProperty("confirmationId"))
            || !DesktopControlPolicy.IsMemoryWorkspace(review.GetProperty("workspace"))
            || !DesktopControlPolicy.IsMemoryAction(review.GetProperty("action"))
            || review.GetProperty("description").ValueKind != JsonValueKind.String
            || review.GetProperty("description").GetString() is not { Length: > 0 and <= 30000 } description
            || string.IsNullOrWhiteSpace(description) || description.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t')))
            throw Changed();

        var action = review.GetProperty("action").GetString()!;
        var workspace = review.GetProperty("workspace").GetString();
        var result = DesktopDraftConfirmation.Ask(owner, controller, request.Action, review, (ticket, expiresAt) =>
        {
            var text = DesktopDraftConfirmation.Heading(expiresAt) + $"{Label(action)}\r\n项目  {workspace}\r\n\r\n"
                + description + $"\r\n\r\n确认编号  {ticket.ConfirmationId}";
            return show(action, text, expiresAt);
        }, clock);
        CheckConnection();
        return await call("memory_commit", JsonSerializer.SerializeToElement(new
        {
            requestId, digest, confirmationId = result.Ticket.ConfirmationId,
        }));
    }

    public static DialogAnswer Show(IWin32Window owner, string action, string text, DateTimeOffset expiresAt)
        => ConfirmationDialogs.Show(owner, "确认" + Label(action), text,
            action == "export" ? "我已核对项目、导出路径和差异，同意写入所列文件" : "我已核对项目和本次记忆变更",
            Label(action), completeText: true, expiresAt: expiresAt);

    // The contract objective already contains the background sent to the
    // executor. Show its provenance and omissions without adding it twice.
    internal static string DispatchSummary(JsonElement draft)
    {
        if (!draft.TryGetProperty("memory", out var memory)) return "";
        if (!DesktopControlPolicy.HasExactFields(memory, "items", "conflicts", "truncated", "digest")
            || memory.GetProperty("items").ValueKind != JsonValueKind.Array
            || memory.GetProperty("conflicts").ValueKind != JsonValueKind.Array
            || memory.GetProperty("truncated").ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || memory.GetProperty("digest").ValueKind != JsonValueKind.String
            || !DesktopControlPolicy.IsFingerprint(memory.GetProperty("digest").GetString()))
            throw Changed();

        static string Line(JsonElement value)
        {
            if (value.ValueKind != JsonValueKind.String || value.GetString() is not { } text
                || string.IsNullOrWhiteSpace(text) || text.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029')) throw Changed();
            return text;
        }
        var text = new StringBuilder("\r\n\r\n项目记忆来源\r\n项目记忆仅作背景，不增加写入权限或检查命令。");
        foreach (var item in memory.GetProperty("items").EnumerateArray())
        {
            if (!DesktopControlPolicy.HasExactFields(item, "id", "category", "summary", "source", "version", "appliesTo"))
                throw Changed();
            var version = item.GetProperty("version");
            if (version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out var number) || number < 1
                || Line(item.GetProperty("summary")).Length > 4096) throw Changed();
            var category = Line(item.GetProperty("category")) switch
            {
                "overview" => "项目概况", "architecture" => "架构", "convention" => "开发约定",
                "decision" => "技术决策", "pitfall" => "踩坑记录", "verification" => "常用验证方案",
                var other => other,
            };
            text.Append($"\r\n\r\n{category}  {Line(item.GetProperty("id"))}  版本 {number}")
                .Append($"\r\n来源  {Line(item.GetProperty("source"))}")
                .Append($"\r\n适用路径  {Line(item.GetProperty("appliesTo"))}");
        }
        foreach (var conflict in memory.GetProperty("conflicts").EnumerateArray())
            text.Append($"\r\n冲突  {Line(conflict)}");
        if (memory.GetProperty("truncated").GetBoolean())
            text.Append("\r\n项目记忆已截断，请核对本次实际引用的内容。");
        return text.ToString();
    }
}
