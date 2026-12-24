using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal static class DesktopFeedbackConfirmation
{
    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current, IWin32Window owner,
        ConfirmationController controller, Func<string, DateTimeOffset, DialogAnswer> show, TimeProvider? clock = null)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("CONTROL_NOT_ENABLED", "当前连接已变化，请重新查看模板建议和版本。");
        }
        static DesktopCommandError Changed() => new("DRAFT_CHANGED", "建议内容或版本无法核对，请刷新建议。");
        CheckConnection();
        if (!DesktopControlPolicy.IsFeedbackRequest(request.Action, request.Parameters)) throw Changed();
        if (request.Action == "feedback_list")
        {
            var items = await call(request.Action, request.Parameters);
            CheckConnection();
            return items;
        }

        var preview = await call("feedback_preview", request.Parameters);
        CheckConnection();
        if (!DesktopControlPolicy.HasExactFields(preview, "description", "digest")
            || preview.GetProperty("digest").ValueKind != JsonValueKind.String
            || !DesktopControlPolicy.IsFingerprint(preview.GetProperty("digest").GetString())
            || preview.GetProperty("description").ValueKind != JsonValueKind.String
            || preview.GetProperty("description").GetString() is not { } description || string.IsNullOrWhiteSpace(description)
            || Encoding.UTF8.GetByteCount(description) > 128 * 1024
            || description.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t')))
            throw Changed();

        var action = request.Parameters.GetProperty("action").GetString() switch
        {
            "ignore" => "忽略", "defer" => "稍后处理", "adopt" => "采纳", "rollback" => "回退",
            _ => throw Changed(),
        };
        var summary = $"处理方式  {action}\r\n模板  {request.Parameters.GetProperty("templateId").GetString()}"
            + $"    源版本  v{request.Parameters.GetProperty("sourceVersion").GetInt64()}\r\n"
            + "仅处理本机模板建议。采纳和回退会创建新版本，不更改历史任务，不授权执行，不派工。\r\n\r\n"
            + description;
        // The preview digest stays on the private pipe. Pin the entire displayed
        // text in the local ticket without recording evidence in the audit log.
        var commit = JsonSerializer.SerializeToElement(new { request = request.Parameters, digest = preview.GetProperty("digest") });
        var ticket = ConfirmationTicket.Local(request.Action, JsonSerializer.SerializeToElement(new { commit, summary }), "feedback");
        clock ??= TimeProvider.System;
        var limit = TimeSpan.FromMinutes(5);
        var start = clock.GetTimestamp();
        var expiresAt = clock.GetUtcNow() + limit;
        var answer = controller.Ask(owner, ticket, _ => show(summary, expiresAt));
        CheckConnection();
        if (clock.GetUtcNow() >= expiresAt || clock.GetElapsedTime(start) >= limit)
            throw new DesktopCommandError("DRAFT_EXPIRED", "本次确认已超时，请刷新模板建议。");
        if (!answer.Confirmed || !answer.ConsentFinal || !answer.ConfirmEnabledFinal)
            throw new DesktopCommandError("CONFIRMATION_CANCELLED", "已取消处理模板建议。");

        var result = await call("feedback_commit", commit);
        CheckConnection();
        if (!DesktopControlPolicy.HasExactFields(result, "ok") || result.GetProperty("ok").ValueKind != JsonValueKind.True)
            throw new DesktopCommandError("FEEDBACK_RECEIPT_INVALID", "未收到有效回执，请先核对模板版本和建议状态。");
        return result;
    }

    public static DialogAnswer Show(IWin32Window owner, string text, DateTimeOffset expiresAt)
        => ConfirmationDialogs.Show(owner, "处理模板改进建议", text,
            "我已核对证据、版本和处理方式，仅同意处理本条建议", "确认处理", completeText: true, expiresAt: expiresAt);
}
