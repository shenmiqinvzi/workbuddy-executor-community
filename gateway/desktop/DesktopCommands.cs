using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal sealed class DesktopCommandError(string code, string message) : Exception(message) { public string Code { get; } = code; }
internal sealed class DesktopCommandChannel : IDisposable
{
    private readonly Process host;
    private readonly CancellationTokenSource lifetime = new();
    private readonly SemaphoreSlim write = new(1, 1);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> pending = new();
    /// <summary>
    /// Frames that are not command results are handed to this callback. This channel is the single
    /// reader of the host's stdout: a second reader would consume the reply lines and every request
    /// would wait for its full timeout even though the host had already answered.
    /// </summary>
    public Action<JsonElement>? Frame { get; set; }
    public static ProcessStartInfo StartInfo(string node, string directory) => new(node) { WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false) };
    public DesktopCommandChannel(Process host) { this.host = host; _ = ReadAsync(); }
    // This is a UTF-8 JSON line to the private child process, never HTML.
    // Escaping every Chinese character doubles the size of a long stage plan or workflow.
    private static readonly JsonSerializerOptions stageJson = new()
        { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    internal static string CommandLine(string id, string method, JsonElement parameters)
    {
        var line = JsonSerializer.Serialize(new { id, method, parameters },
            method is "stages_preview" or "workflow_check" or "workflow_save" or "workflow_preview" ? stageJson : null);
        if (Encoding.UTF8.GetByteCount(line) > 70000) throw new ArgumentException("Command too large.");
        return line;
    }
    public async Task<JsonElement> CallAsync(string method, JsonElement parameters)
    {
        if (pending.Count >= 16) throw new DesktopCommandError("DESKTOP_BUSY", "当前请求过多，请等待原请求完成。");
        var id = Guid.NewGuid().ToString("D");
        var reply = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        pending[id] = reply;
        try
        {
            var line = CommandLine(id, method, parameters);
            await write.WaitAsync(lifetime.Token);
            try { await host.StandardInput.WriteLineAsync(line); await host.StandardInput.FlushAsync(); }
            finally { write.Release(); }
            return await reply.Task.WaitAsync(TimeSpan.FromSeconds(90), lifetime.Token);
        }
        finally { pending.TryRemove(id, out _); }
    }
    private async Task ReadAsync()
    {
        try
        {
            var buffer = new char[4096]; var line = new StringBuilder();
            while (!lifetime.IsCancellationRequested)
            {
                var count = await host.StandardOutput.ReadAsync(buffer.AsMemory(), lifetime.Token);
                if (count == 0) break;
                for (var i = 0; i < count; i++)
                {
                    if (buffer[i] != '\n') { line.Append(buffer[i]); if (line.Length > 1_000_000) throw new InvalidDataException("Desktop response too large."); continue; }
                    var payload = line.ToString(); line.Clear();
                    if (string.IsNullOrWhiteSpace(payload)) continue;
                    JsonDocument document;
                    try { document = JsonDocument.Parse(payload); }
                    catch (JsonException error)
                    {
                        if (Environment.GetEnvironmentVariable("WORKBUDDY_WORKBENCH_DIAGNOSTICS") == "1") Console.Error.WriteLine($"Desktop frame: length={payload.Length}, first={(int)payload[0]}, byte={error.BytePositionInLine}");
                        throw;
                    }
                    using var parsed = document;
                    var root = document.RootElement;
                    if (root.TryGetProperty("event", out var kind) && kind.GetString() != "desktop_command_result") { Frame?.Invoke(root.Clone()); continue; }
                    if (root.GetProperty("id").GetString() is not { } id || !pending.TryGetValue(id, out var reply)) continue;
                    if (root.GetProperty("ok").GetBoolean()) reply.TrySetResult(root.GetProperty("value").Clone());
                    else { var error = root.GetProperty("error"); reply.TrySetException(new DesktopCommandError(error.GetProperty("code").GetString() ?? "DESKTOP_COMMAND_FAILED", error.GetProperty("message").GetString() ?? "本次操作未完成。")); }
                }
            }
        }
        catch (Exception error)
        {
            if (Environment.GetEnvironmentVariable("WORKBUDDY_WORKBENCH_DIAGNOSTICS") == "1") Console.Error.WriteLine("Desktop channel: " + error.GetType().Name);
        }
        finally { foreach (var reply in pending.Values) reply.TrySetException(new DesktopCommandError("DESKTOP_DISCONNECTED", "本地连接已结束。请保留原任务编号，重新打开后查询，勿重复派工。")); }
    }
    public void Dispose() { lifetime.Cancel(); }
}

internal static class DesktopDraftConfirmation
{
    // Dispatch inherits the original catalog deadline, even after revision.
    // A control preview repeats its own deadline on the immutable draft.
    // The gateway issues no extra five minutes when the dialog opens.
    public static ConfirmationOutcome Ask(IWin32Window owner, ConfirmationController controller, string action,
        JsonElement review, Func<ConfirmationTicket, DateTimeOffset, DialogAnswer> show, TimeProvider? clock = null)
    {
        var dispatch = action switch { "dispatch" => true, "control" or "rework_permission" or "memory" or "stages_save" => false, _ => throw new ArgumentException("Unknown confirmation.") };
        clock ??= TimeProvider.System;
        var received = clock.GetTimestamp();
        var now = clock.GetUtcNow();
        if (!review.TryGetProperty("expiresAt", out var deadline) || deadline.ValueKind != JsonValueKind.String
            || !deadline.TryGetDateTimeOffset(out var expiresAt) || deadline.GetString()?.EndsWith('Z') != true
            || expiresAt - now > TimeSpan.FromMinutes(5)
            || action == "control" && (!review.TryGetProperty("draft", out var draft) || draft.ValueKind != JsonValueKind.Object
                || !draft.TryGetProperty("expiresAt", out var nested) || !JsonElement.DeepEquals(nested, deadline)))
            throw new DesktopCommandError("DRAFT_CHANGED", "无法核实确认有效期，未提交操作。请返回重新核对。");
        // A short permission can expire before its confirmation window does.
        if (action == "rework_permission" && review.GetProperty("decision").GetString() == "grant")
        {
            var validUntil = review.GetProperty("validUntil").GetDateTimeOffset();
            if (validUntil < expiresAt) expiresAt = validUntil;
        }

        DesktopCommandError Expired() => new("DRAFT_EXPIRED", dispatch
            ? "派工确认已过期，请返回修改，刷新模型后重新核对约定"
            : "本次确认已过期，未执行操作。请刷新任务状态后重新核对。");
        bool Due() => clock.GetUtcNow() >= expiresAt || clock.GetElapsedTime(received) >= expiresAt - now;
        if (Due()) throw Expired();
        var ticket = ConfirmationTicket.Read(action, review, action);
        var answer = controller.Ask(owner, ticket, value =>
        {
            // A delayed button message can arrive before the timer tick.
            // Mark it expired before the controller records its audit event.
            var result = show(value, expiresAt);
            return result.ClosedBy == "Expired" || Due()
                ? result with { Confirmed = false, ConfirmEnabledFinal = false, ClosedBy = "Expired" }
                : result;
        });
        if (answer.ClosedBy == "Expired" || Due()) throw Expired();
        if (!answer.Confirmed || !answer.ConsentFinal || !answer.ConfirmEnabledFinal)
            throw new DesktopCommandError("CONFIRMATION_CANCELLED", dispatch
                ? "尚未派工，可返回继续核对约定。" : "尚未执行操作，可返回继续核对。");
        return answer;
    }

    internal static string Heading(DateTimeOffset expiresAt) =>
        $"请于 {expiresAt.ToLocalTime():HH:mm:ss} 前核对确认，过期自动关闭。\r\n\r\n";
}

internal static class DesktopDispatchConfirmation
{
    internal static string WorkspaceSummary(JsonElement draft)
    {
        var workspace = draft.GetProperty("workspace").GetProperty("realPath").GetString();
        if (!draft.TryGetProperty("isolation", out var isolation) || isolation.ValueKind == JsonValueKind.Null)
            return $"项目\r\n{workspace}";
        var source = isolation.GetProperty("source").GetString();
        var commit = isolation.GetProperty("base").GetString();
        if (string.IsNullOrWhiteSpace(source) || string.IsNullOrWhiteSpace(workspace)
            || source.Equals(workspace, StringComparison.OrdinalIgnoreCase)
            || commit is not { Length: 40 or 64 } || !commit.All(Uri.IsHexDigit))
            throw new DesktopCommandError("WORKTREE_STALE", "隔离项目信息不完整，请返回核对原项目和基线。");
        return $"原项目\r\n{source}\r\n\r\n基线提交\r\n{commit}\r\n\r\n隔离工作目录\r\n{workspace}\r\n验收后仍需单独采纳，修改才会写回原项目。";
    }

    public static DialogAnswer Show(IWin32Window owner, JsonElement draft, ConfirmationTicket ticket, DateTimeOffset expiresAt)
    {
        JsonElement contract = draft.GetProperty("contract"), execution = contract.GetProperty("execution"), quote = draft.GetProperty("quote"), scope = contract.GetProperty("scope");
        string S(JsonElement value, string name) => value.GetProperty(name).ValueKind == JsonValueKind.Null ? "未提供" : value.GetProperty(name).ToString();
        string Items(JsonElement value) => string.Join(Environment.NewLine, value.EnumerateArray().Select(p => "  " + p.ToString()));
        // A command check is executed by the review path, so the confirmation window
        // says so before the user agrees. Semantic rows stay visibly manual.
        string Checks(JsonElement value) => string.Join("\r\n", value.EnumerateArray().Select(check =>
            ((check.TryGetProperty("kind", out JsonElement kind) && kind.ValueKind == JsonValueKind.String && kind.GetString() == "command") ? "[命令·审查时将真实执行] " : "[语义·由你人工核对] ") + S(check, "definition")));
        var unknown = !quote.GetProperty("pricingVerified").GetBoolean() || quote.GetProperty("credits").ValueKind == JsonValueKind.Null;
        var summary = $"{S(contract,"title")}\r\n\r\n{WorkspaceSummary(draft)}\r\n\r\n执行器 / 来源 / 模型 / 推理档位\r\n{S(execution,"executorId")} / {S(execution,"connectionId")} / {S(execution,"providerId")}\r\n{S(execution,"modelId")} / {S(execution,"reasoningEffort")}\r\n\r\n当前观察费率：{(unknown?"未知，可能计费":S(quote,"credits"))}\r\n最多 {S(contract,"maxAttempts")} 轮，时限 {S(contract,"timeoutSeconds")} 秒。时限不限制费用。\r\n\r\n任务目标\r\n{S(contract,"objective")}\r\n\r\n允许修改范围（空范围为只读）\r\n{Items(scope.GetProperty("allowedChanges"))}\r\n\r\n允许的元数据\r\n{Items(scope.GetProperty("permittedMetadata"))}\r\n\r\n独立验收要求\r\n{Checks(contract.GetProperty("requiredChecks"))}\r\n\r\n任务编号  {S(draft,"taskId")}\r\n约定指纹  {S(draft,"digest")}";
        // The confirmation identity travels with the summary so the person can match the window
        // with the request that opened it, and so the audit line names the same identity.
        var memory = DesktopMemoryConfirmation.DispatchSummary(draft);
        summary = DesktopDraftConfirmation.Heading(expiresAt) + summary + memory + $"\r\n\r\n确认编号：{ticket.ConfirmationId}";
        using var dialog = new Form { Text = "确认派工", Width = 760, Height = 720, MinimumSize = new Size(600, 500), StartPosition = FormStartPosition.CenterParent, MinimizeBox = false, MaximizeBox = false, BackColor = Color.FromArgb(243,246,248), Font = new Font("Microsoft YaHei UI", 10) };
        TextBoxBase text = memory.Length > 0 ? ConfirmationDialogs.ReviewText(summary)
            : new TextBox { Text = summary, Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill, BorderStyle = BorderStyle.None, BackColor = Color.White };
        var consent = new CheckBox { Text = unknown ? "我了解费率未知，可能产生费用" : "我已核对模型、费用信息与任务范围", AutoSize = true, Margin = new Padding(8) };
        var confirm = new Button { Text = "确认并派工", AutoSize = true, Enabled = false, DialogResult = DialogResult.OK, Padding = new Padding(8) };
        var cancel = new Button { Text = "返回核对", AutoSize = true, DialogResult = DialogResult.Cancel, Padding = new Padding(8) };
        consent.CheckedChanged += (_, _) => confirm.Enabled = consent.Checked;
        var footer = new FlowLayoutPanel { Dock = DockStyle.Bottom, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, FlowDirection = FlowDirection.LeftToRight, Padding = new Padding(12), WrapContents = true };
        footer.Controls.Add(consent); footer.SetFlowBreak(consent, true); footer.Controls.Add(confirm); footer.Controls.Add(cancel);
        var content = new Panel { Dock = DockStyle.Fill, Padding = new Padding(20) }; content.Controls.Add(text);
        dialog.Controls.Add(content); dialog.Controls.Add(footer); dialog.CancelButton = cancel;
        dialog.Shown += (_, _) => { text.SelectionStart = 0; text.SelectionLength = 0; consent.Focus(); };
        // No default AcceptButton: Enter does not accidentally authorize cost.
        return ConfirmationDialogs.Answer(dialog, owner, consent, confirm, cancel, expiresAt);
    }
}

internal static class DesktopControlConfirmation
{
    public static DialogAnswer Show(IWin32Window owner, JsonElement preview, ConfirmationTicket ticket, DateTimeOffset expiresAt)
    {
        var draft=preview.GetProperty("draft"); var snapshot=preview.GetProperty("snapshot");
        var parameters=draft.GetProperty("parameters"); var kind=draft.GetProperty("kind").GetString();
        string S(JsonElement element,string name) => element.TryGetProperty(name,out var field) && field.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined) ? field.ToString() : "未提供";
        string Status(string status)=>status switch {"passed"=>"通过","failed"=>"未通过","unknown"=>"无法判断",_=>"未知"};
        string Kind(string value)=>value switch {"command"=>"原约定命令","semantic"=>"语义要求",_=>"未知要求"};
        var title=kind switch { "cancel"=>"确认停止任务", "rework"=>"确认提交返工", "review"=>"确认独立审查", "accept"=>"确认最终验收", _=>throw new ArgumentException("Unsupported control.") };
        var details=kind switch
        {
            "cancel"=>"此操作会请求停止当前轮次。取消是终态；请求已提交不代表原生执行已停止。",
            "rework"=>$"修改要求\r\n{S(parameters,"feedback")}\r\n\r\n执行器 / 来源\r\n{S(snapshot,"executorId")} / {S(snapshot,"connectionId")} / {S(snapshot,"providerId")}\r\n模型 / 推理档位\r\n{S(snapshot,"model")} / {S(snapshot,"reasoningEffort")}\r\n观察费率：{(snapshot.GetProperty("rate").ValueKind == JsonValueKind.Null ? "未知，可能计费" : S(snapshot,"rate"))}\r\n当前第 {S(snapshot,"attempt")} 轮，最多 {S(snapshot,"attemptLimit")} 轮。",
            "review"=>$"实际检查说明\r\n{S(parameters,"feedback")}\r\n\r\n已检查的项目文件\r\n{string.Join("\r\n",parameters.GetProperty("inspectionFiles").EnumerateArray().Select(file=>"  "+file.ToString()))}\r\n\r\n原始验收要求（含将执行的原约定命令）\r\n{string.Join("\r\n",snapshot.GetProperty("requirements").EnumerateArray().Select(check=>$"  [{Kind(S(check,"kind"))}] {S(check,"id")}: {S(check,"definition")}"))}\r\n\r\n你的逐项判断\r\n{string.Join("\r\n",parameters.GetProperty("semanticChecks").EnumerateArray().Select(check=>$"  {S(check,"checkId")}: {Status(S(check,"status"))}"))}\r\n\r\n请确认已独立检查所列文件；执行器的自报不代替独立审查。",
            "accept"=>$"将验收当前已保存的独立审查记录。\r\n审查编号：{S(parameters,"reviewId")}\r\n系统会再次核对原生停止、检查与当前文件证据。",
            _=>throw new ArgumentException("Unsupported control.")
        };
        var summary=$"{S(snapshot,"title")}\r\n\r\n项目\r\n{S(snapshot,"workspace")}\r\n\r\n{details}\r\n\r\n任务编号：{S(draft,"taskId")}\r\n当前轮次：{S(draft,"attemptId")}\r\n\r\n确认编号：{ticket.ConfirmationId}";
        var consentText = kind switch {"cancel"=>"我了解取消将结束此任务","rework"=>"我已核对来源、模型与费率信息","review"=>"我已独立检查所列文件并确认逐项判断",_=>"我已核对当前独立审查结果"};
        var confirmText = kind switch {"cancel"=>"请求停止","rework"=>"确认返工","review"=>"执行独立审查",_=>"确认验收"};
        return ConfirmationDialogs.Show(owner, title, DesktopDraftConfirmation.Heading(expiresAt) + summary,
            consentText, confirmText, expiresAt: expiresAt);
    }
}

internal static class DesktopReworkPermissionConfirmation
{
    // The page carries only a reference. All terms shown here come from the
    // private review response and only the native window sees the ticket.
    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current, IWin32Window owner,
        ConfirmationController controller, Func<bool, string, DateTimeOffset, DialogAnswer> show, TimeProvider? clock = null)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("CONTROL_NOT_ENABLED", "当前连接无法更改自动返工许可，请重新核对桌面连接。");
        }
        if (request.Action != "rework_permission") throw new ArgumentException("Unknown permission command.");
        CheckConnection();
        var requestId = request.Parameters.GetProperty("requestId").GetString();
        var digest = request.Parameters.GetProperty("digest").GetString();
        var review = await call("rework_permission_review", JsonSerializer.SerializeToElement(new { requestId, digest }));
        CheckConnection();
        var (grant, text) = Summary(review, requestId, digest);
        var answer = DesktopDraftConfirmation.Ask(owner, controller, request.Action, review,
            (ticket, expiresAt) => show(grant, DesktopDraftConfirmation.Heading(expiresAt) + text
                + $"\r\n确认编号  {ticket.ConfirmationId}", expiresAt), clock);
        CheckConnection();
        return await call("rework_permission_commit", JsonSerializer.SerializeToElement(new
        {
            requestId, digest, confirmationId = answer.Ticket.ConfirmationId,
        }));
    }

    private static (bool Grant, string Text) Summary(JsonElement review, string? requestId, string? digest)
    {
        static DesktopCommandError Changed() => new("DRAFT_CHANGED", "无法核对本次自动返工许可，请刷新任务后重试。");
        static string Text(JsonElement value)
        {
            if (value.ValueKind != JsonValueKind.String || value.GetString() is not { } text
                || string.IsNullOrWhiteSpace(text) || text.Any(c => char.IsControl(c) && c is not ('\r' or '\n' or '\t')))
                throw Changed();
            return text.ReplaceLineEndings("\r\n    ");
        }
        string Field(string name) => Text(review.GetProperty(name));
        string List(string name)
        {
            var items = review.GetProperty(name);
            if (items.ValueKind != JsonValueKind.Array) throw Changed();
            return items.GetArrayLength() == 0 ? "  未列出" : string.Join("\r\n", items.EnumerateArray().Select(x => "  • " + Text(x)));
        }
        if (!DesktopControlPolicy.HasExactFields(review, "requestId", "digest", "confirmationId", "decision", "permissionId",
                "taskId", "attemptId", "revision", "title", "workspace", "sessionId", "execution", "rate", "scope", "checks",
                "rounds", "validUntil", "expiresAt")
            || !DesktopControlPolicy.IsUuid(review.GetProperty("requestId")) || Field("requestId") != requestId
            || !DesktopControlPolicy.IsFingerprint(digest) || Field("digest") != digest
            || !DesktopControlPolicy.IsUuid(review.GetProperty("confirmationId")) || !DesktopControlPolicy.IsUuid(review.GetProperty("permissionId"))
            || Field("decision") is not ("grant" or "revoke"))
            throw Changed();
        var grant = Field("decision") == "grant";
        var execution = review.GetProperty("execution");
        var deadline = review.GetProperty("validUntil");
        var count = review.GetProperty("rounds");
        if (!DesktopControlPolicy.HasExactFields(execution, "executorId", "connectionId", "providerId", "modelId", "reasoningEffort")
            || deadline.ValueKind != JsonValueKind.String || !deadline.TryGetDateTimeOffset(out var validUntil)
            || deadline.GetString()?.EndsWith('Z') != true || count.ValueKind != JsonValueKind.Number
            || !count.TryGetInt32(out var rounds) || rounds < (grant ? 1 : 0) || rounds > 10)
            throw Changed();
        string Model(string name) => Text(execution.GetProperty(name));
        var effort = execution.GetProperty("reasoningEffort").ValueKind == JsonValueKind.Null ? "未指定" : Model("reasoningEffort");
        var rate = review.GetProperty("rate").ValueKind == JsonValueKind.Null ? "未知，可能计费" : Field("rate");
        var terms = grant
            ? $"后续独立审查失败且原生执行已停止时，可在原会话自动续派，最多 {rounds} 次。\r\n每次续派无需另行确认，次数限制不代表费用上限。"
            : $"撤销后，此许可不再允许自动续派。已开始的轮次不会被取消。\r\n原许可所列次数  {rounds} 次";
        var text = $"{(grant ? "授权" : "撤销")}自动返工  {Field("title")}\r\n\r\n{terms}\r\n"
            + $"许可有效期至  {validUntil.ToLocalTime():yyyy-MM-dd HH:mm:ss zzz}\r\n本次操作不会批准检查、验收或采纳修改。\r\n\r\n"
            + $"项目  {Field("workspace")}\r\n原会话  {Field("sessionId")}\r\n执行器  {Model("executorId")}\r\n"
            + $"连接  {Model("connectionId")}\r\n来源  {Model("providerId")}\r\n模型  {Model("modelId")}\r\n推理档位  {effort}\r\n"
            + $"费率  {rate}\r\n\r\n原任务允许修改的范围\r\n{List("scope")}\r\n\r\n原约定检查\r\n{List("checks")}\r\n\r\n"
            + $"任务编号  {Field("taskId")}\r\n轮次编号  {Field("attemptId")}\r\n任务版本  {Field("revision")}\r\n许可编号  {Field("permissionId")}";
        return (grant, text);
    }

    public static DialogAnswer Show(IWin32Window owner, bool grant, string text, DateTimeOffset expiresAt)
        => ConfirmationDialogs.Show(owner, grant ? "确认授权自动返工" : "确认撤销自动返工许可", text,
            grant ? "我已核对原范围、模型、费率、自动续派次数和有效期" : "我已核对任务和要撤销的许可",
            grant ? "授权自动返工" : "撤销许可", completeText: true, expiresAt: expiresAt);
}

internal static class DesktopWorktreeConfirmation
{
    // Keep the reviewed text and the one-use service ticket on the private
    // channel. Both operations must finish in the window that opened them.
    public static async Task<JsonElement> RunAsync(DesktopWebCommand request,
        Func<string, JsonElement, Task<JsonElement>> call, Func<bool> current,
        Func<ConfirmationTicket, string, DateTimeOffset, ConfirmationOutcome> ask)
    {
        void CheckConnection()
        {
            if (!current()) throw new DesktopCommandError("WORKTREE_UNAVAILABLE", "当前连接不能处理隔离修改，请核对桌面设置后刷新回执。");
        }
        CheckConnection();
        var creating = request.Action switch { "isolate" => true, "worktree" => false, _ => throw new ArgumentException("Unknown worktree command.") };
        var parameters = request.Parameters;
        var action = creating ? null : parameters.GetProperty("action").GetString();
        var revision = parameters.GetProperty(creating ? "catalogId" : "previewId").GetString();
        var review = await call(creating ? "isolate_review" : "worktree_review", parameters);
        CheckConnection();
        var issued = review.GetProperty("confirmation");
        var ticket = ConfirmationTicket.Read(request.Action, issued, creating ? "isolate" : "worktree_" + action);
        var taskId = (creating ? issued : parameters).GetProperty("taskId").GetString();
        var subject = creating ? taskId : action + ":" + taskId;
        if (issued.GetProperty("action").GetString() != request.Action || issued.GetProperty("subject").GetString() != subject
            || string.IsNullOrWhiteSpace(taskId) || creating && !DesktopOptions.ValidTaskId(taskId)
            || ticket.TaskId != taskId || ticket.Revision != revision || !Guid.TryParseExact(ticket.ConfirmationId, "D", out _)
            || !DesktopControlPolicy.IsFingerprint(ticket.Digest) || issued.GetProperty("consumedAt").ValueKind != JsonValueKind.Null
            || review.GetProperty("text").GetString() is not { Length: > 0 } text || text.Contains('\0'))
            throw new DesktopCommandError("WORKTREE_STALE", "确认内容已失效，请重新核对项目和操作。");
        // The five minutes start at service issuance. Transport and rendering
        // time count, and a click queued before the timer tick cannot extend it.
        DesktopCommandError Expired() => new("WORKTREE_STALE", creating
            ? "本次确认已失效，未创建隔离目录，也未派工。请重新核对项目与模型。"
            : "本次确认已失效，未提交隔离修改操作。请刷新预览后重新核对。");
        var received = Stopwatch.GetTimestamp();
        var now = DateTimeOffset.UtcNow;
        if (!issued.TryGetProperty("issuedAt", out var time) || time.ValueKind != JsonValueKind.String
            || !time.TryGetDateTimeOffset(out var issuedAt) || time.GetString()?.EndsWith('Z') != true
            || issuedAt > now || now - issuedAt >= TimeSpan.FromMinutes(5))
            throw Expired();
        var expiresAt = issuedAt.AddMinutes(5);
        var answer = ask(ticket, text, expiresAt);
        if (answer.ClosedBy == "Expired" || DateTimeOffset.UtcNow >= expiresAt || Stopwatch.GetElapsedTime(received) >= expiresAt - now)
            throw Expired();
        if (answer.Ticket != ticket || !answer.Confirmed || !answer.ConsentFinal || !answer.ConfirmEnabledFinal)
            throw new DesktopCommandError("CONFIRMATION_CANCELLED", "已取消本次操作，可返回核对最新状态。");
        CheckConnection();
        if (creating) return await call("isolate_commit", JsonSerializer.SerializeToElement(new { confirmationId = ticket.ConfirmationId }));
        var receipt = await call("worktree_commit", JsonSerializer.SerializeToElement(new { taskId, action, previewId = revision, confirmationId = ticket.ConfirmationId }));
        var expected = action switch { "chooseA" => "A", "chooseB" => "B", "discardBoth" => "discard", _ => null };
        if (expected is null) return receipt;
        bool Matches(string key, string value) => receipt.ValueKind == JsonValueKind.Object
            && receipt.TryGetProperty(key, out var item) && item.ValueKind == JsonValueKind.String && item.GetString() == value;
        if (!Matches("taskId", taskId) || !Matches("stage", "decided") || !Matches("choice", expected))
            throw new DesktopCommandError("COMPARISON_PENDING", "尚未核实本组决定，请先查询原回执，不要重复写回。");
        return JsonSerializer.SerializeToElement(new { taskId, stage = "decided", choice = expected });
    }

    public static DialogAnswer Show(IWin32Window owner, ConfirmationTicket ticket, string text, DateTimeOffset expiresAt)
    {
        var (title, consent, button) = ticket.WindowKind switch
        {
            "isolate" => ("创建隔离目录（尚未派工）", "我同意创建隔离目录，DSH 按需创建空会话", "仅准备隔离目录"),
            "worktree_adopt" => ("采纳隔离修改", "我已核对原项目、基线和完整差异，同意写回全部文件", "确认采纳"),
            "worktree_discard" => ("放弃隔离修改", "我同意移除隔离目录，包括临时文件和忽略文件", "确认放弃"),
            "worktree_cleanup" => ("重试清理隔离目录", "我已核对原决定，同意仅清理隔离目录", "确认清理"),
            "worktree_chooseA" => ("仅采纳候选 A", "我已核对两份候选和完整差异，同意仅写回 A，另行确认清理 B", "确认采纳 A"),
            "worktree_chooseB" => ("仅采纳候选 B", "我已核对两份候选和完整差异，同意仅写回 B，另行确认清理 A", "确认采纳 B"),
            "worktree_discardBoth" => ("全部放弃候选 A 和 B", "我同意放弃两份候选并清理两棵隔离目录，了解此决定不可撤销", "确认全部放弃"),
            _ => throw new ArgumentException("Unsupported worktree decision.")
        };
        return ConfirmationDialogs.Show(owner, title, $"请于 {expiresAt.ToLocalTime():HH:mm:ss} 前核对确认，过期自动关闭。\n\n{text}\n\n确认编号  {ticket.ConfirmationId}",
            consent, button, completeText: true, expiresAt: expiresAt);
    }
}

internal static class ConfirmationDialogs
{
    // A complete patch can exceed the standard edit control's length limit.
    // Use plain text only. Check the native control's round trip before consent.
    internal static RichTextBox ReviewText(string summary)
    {
        var text = new RichTextBox
        {
            DetectUrls = false, ReadOnly = true, MaxLength = int.MaxValue, Dock = DockStyle.Fill,
            // Avoid reflowing a long minified line on every window resize.
            WordWrap = false, ScrollBars = RichTextBoxScrollBars.Both, BorderStyle = BorderStyle.None, BackColor = Color.White,
        };
        try
        {
            text.CreateControl();
            text.Text = summary;
            if (text.Text.ReplaceLineEndings("\n") != summary.ReplaceLineEndings("\n"))
                throw new DesktopCommandError("WORKTREE_TEXT_INCOMPLETE", "确认窗口无法完整显示内容，未执行操作。请保留现场。");
            return text;
        }
        catch { text.Dispose(); throw; }
    }

    public static DialogAnswer Show(IWin32Window owner, string title, string summary, string consentText, string confirmText, bool completeText = false, DateTimeOffset? expiresAt = null)
    {
        using var dialog=new Form {Text=title,Width=720,Height=610,MinimumSize=new Size(560,440),StartPosition=FormStartPosition.CenterParent,MinimizeBox=false,MaximizeBox=false,BackColor=Color.FromArgb(243,246,248),Font=new Font("Microsoft YaHei UI",10)};
        TextBoxBase text = completeText ? ReviewText(summary) : new TextBox {Text=summary,Multiline=true,ReadOnly=true,ScrollBars=ScrollBars.Vertical,Dock=DockStyle.Fill,BorderStyle=BorderStyle.None,BackColor=Color.White};
        var consent=new CheckBox {Text=consentText,AutoSize=true,Margin=new Padding(8)};
        var confirm=new Button {Text=confirmText,AutoSize=true,Enabled=false,DialogResult=DialogResult.OK,Padding=new Padding(8)};
        var cancel=new Button {Text="返回",AutoSize=true,DialogResult=DialogResult.Cancel,Padding=new Padding(8)};
        consent.CheckedChanged+=(_,_)=>confirm.Enabled=consent.Checked;
        var footer=new FlowLayoutPanel {Dock=DockStyle.Bottom,AutoSize=true,AutoSizeMode=AutoSizeMode.GrowAndShrink,FlowDirection=FlowDirection.LeftToRight,Padding=new Padding(12),WrapContents=true};
        footer.Controls.Add(consent);footer.SetFlowBreak(consent,true);footer.Controls.Add(confirm);footer.Controls.Add(cancel);
        var content=new Panel {Dock=DockStyle.Fill,Padding=new Padding(20)};content.Controls.Add(text);
        dialog.Controls.Add(content);dialog.Controls.Add(footer);dialog.CancelButton=cancel;
        dialog.Shown+=(_,_)=>{text.SelectionStart=0;text.SelectionLength=0;text.ScrollToCaret();consent.Focus();};
        return ConfirmationDialogs.Answer(dialog, owner, consent, confirm, cancel, expiresAt);
    }

    // All dialogs record the initial state, checkbox and closing reason.
    public static DialogAnswer Answer(Form dialog, IWin32Window owner, CheckBox consent, Button confirm, Button cancel, DateTimeOffset? expiresAt = null)
    {
        var consentInitial = consent.Checked;
        var confirmInitial = confirm.Enabled;
        var closedBy = "none";
        dialog.FormClosing += (_, e) => closedBy = e.CloseReason.ToString();
        var closedFromButton = false;
        confirm.Click += (_, _) => closedFromButton = true;
        using var timer = expiresAt.HasValue ? new System.Windows.Forms.Timer { Interval = 200 } : null;
        var started = Stopwatch.GetTimestamp();
        var remaining = expiresAt - DateTimeOffset.UtcNow;
        var timedOut = false;
        bool Expired() => timedOut || expiresAt.HasValue && (DateTimeOffset.UtcNow >= expiresAt || Stopwatch.GetElapsedTime(started) >= remaining);
        void DisableExpiredControls()
        {
            consent.Enabled = false;
            confirm.Enabled = false;
        }
        if (timer is not null)
        {
            void CheckExpiry(object? sender, EventArgs args)
            {
                if (!Expired()) return;
                timedOut = true;
                timer.Stop();
                DisableExpiredControls();
                dialog.DialogResult = DialogResult.Cancel;
            }
            // Rendering a large agreement can consume the remaining time.
            // Never open an expired prompt, even for a single timer tick.
            CheckExpiry(null, EventArgs.Empty);
            if (timedOut) return new DialogAnswer(false, consentInitial, consent.Checked, confirmInitial, false, "Expired");
            consent.CheckedChanged += CheckExpiry;
            timer.Tick += CheckExpiry;
            timer.Start();
        }
        var result = dialog.ShowDialog(owner);
        if (Expired())
        {
            // A queued Shown or click handler can finish after CheckExpiry,
            // or the deadline may pass before the next timer tick. Reassert
            // the disabled state before recording the final control values.
            DisableExpiredControls();
            return new DialogAnswer(false, consentInitial, consent.Checked, confirmInitial, confirm.Enabled, "Expired");
        }
        // The window is closed but not yet disposed, so the final control state is still readable.
        return new DialogAnswer(result == DialogResult.OK, consentInitial, consent.Checked, confirmInitial, confirm.Enabled, closedFromButton ? "Confirmed" : closedBy);
    }
}
