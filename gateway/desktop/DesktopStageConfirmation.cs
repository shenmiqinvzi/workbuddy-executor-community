using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal static class DesktopStageConfirmation
{
    private static DesktopCommandError Changed() => new("DRAFT_CHANGED", "无法核对本次阶段计划，请重新预览。");

    private static JsonElement PublicResult(JsonElement reply, bool preview)
    {
        if (reply.ValueKind != JsonValueKind.Object || !reply.TryGetProperty("ok", out var ok)) throw Changed();
        if (ok.ValueKind == JsonValueKind.False && DesktopControlPolicy.HasExactFields(reply, "ok", "issues")
            && reply.GetProperty("issues").ValueKind == JsonValueKind.Array) return reply;
        if (ok.ValueKind != JsonValueKind.True || !reply.TryGetProperty("plan", out var plan) || plan.ValueKind != JsonValueKind.Object)
            throw Changed();
        if (preview
            ? !DesktopControlPolicy.HasExactFields(reply, "ok", "plan", "requestId", "digest")
                || !DesktopControlPolicy.IsUuid(reply.GetProperty("requestId"))
                || reply.GetProperty("digest").ValueKind != JsonValueKind.String
                || !DesktopControlPolicy.IsFingerprint(reply.GetProperty("digest").GetString())
            : !DesktopControlPolicy.HasExactFields(reply, "ok", "plan"))
            throw Changed();
        return reply;
    }

    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current, IWin32Window owner,
        ConfirmationController controller, Func<string, DateTimeOffset, DialogAnswer> show, TimeProvider? clock = null)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("CONTROL_NOT_ENABLED", "当前连接不能预览或保存阶段计划，请核对桌面设置。");
        }
        CheckConnection();
        if (request.Action is "stages_preview" or "workflow_preview")
        {
            var preview = await call(request.Action, request.Parameters);
            CheckConnection();
            return PublicResult(preview, true);
        }
        if (request.Action != "stages_save" || !DesktopControlPolicy.IsDraftReference(request.Parameters)) throw Changed();
        var requestId = request.Parameters.GetProperty("requestId").GetString();
        var digest = request.Parameters.GetProperty("digest").GetString();
        var review = await call("stages_review", request.Parameters);
        CheckConnection();
        if (!DesktopControlPolicy.HasExactFields(review, "requestId", "digest", "workspace", "action", "description", "expiresAt", "confirmationId")
            || !JsonElement.DeepEquals(request.Parameters.GetProperty("requestId"), review.GetProperty("requestId"))
            || !JsonElement.DeepEquals(request.Parameters.GetProperty("digest"), review.GetProperty("digest"))
            || !DesktopControlPolicy.IsUuid(review.GetProperty("confirmationId"))
            || !DesktopControlPolicy.IsWorkspacePath(review.GetProperty("workspace"))
            || review.GetProperty("action").ValueKind != JsonValueKind.String || review.GetProperty("action").GetString() != "save"
            || review.GetProperty("description").ValueKind != JsonValueKind.String
            || review.GetProperty("description").GetString() is not { } description || string.IsNullOrWhiteSpace(description)
            || Encoding.UTF8.GetByteCount(description) > 128 * 1024
            || description.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t')))
            throw Changed();

        var answer = DesktopDraftConfirmation.Ask(owner, controller, request.Action, review, (ticket, expiresAt) =>
        {
            var text = DesktopDraftConfirmation.Heading(expiresAt)
                + "仅保存本机阶段计划。本次保存不授权执行，不修改项目文件，不准备模型，也不派工。\r\n"
                + $"项目  {review.GetProperty("workspace").GetString()}\r\n\r\n{description}\r\n\r\n确认编号  {ticket.ConfirmationId}";
            return show(text, expiresAt);
        }, clock);
        CheckConnection();
        var receipt = await call("stages_commit", JsonSerializer.SerializeToElement(new
        {
            requestId, digest, confirmationId = answer.Ticket.ConfirmationId,
        }));
        return PublicResult(receipt, false);
    }

    public static DialogAnswer Show(IWin32Window owner, string text, DateTimeOffset expiresAt)
        => ConfirmationDialogs.Show(owner, "保存本机阶段计划（不授权执行、不改项目文件、不派工）", text,
            "我已核对阶段计划，仅同意保存到本机", "保存计划", completeText: true, expiresAt: expiresAt);
}
