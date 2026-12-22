using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

/// <summary>
/// The identity the gateway issued when it showed an agreement. The window keeps it, and the
/// commit that follows must echo it: the gateway then knows which window agreed, instead of
/// accepting a bare digest from any local caller that happened to read the draft.
/// </summary>
internal sealed record ConfirmationTicket(string Action, string ConfirmationId, string TaskId, string? AttemptId, string? Revision, string Digest, string WindowKind)
{
    /// <summary>
    /// "service" when the gateway issued the identity and will demand it back; "window" when the
    /// window itself opened the confirmation for a hand-off the gateway does not gate on an identity
    /// (template save, export save). The audit says which, so a local row is never mistaken for a
    /// server-issued one.
    /// </summary>
    public string Authority { get; init; } = "service";

    public static ConfirmationTicket Read(string action, JsonElement reply, string windowKind)
    {
        string? Text(string name) => reply.TryGetProperty(name, out var value) && value.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined)
            ? value.ValueKind == JsonValueKind.String ? value.GetString() : value.ToString()
            : null;
        var identity = Text("confirmationId") ?? throw new InvalidOperationException("本地服务没有签发确认编号，已停止本次操作。");
        var digest = Text("digest") ?? throw new InvalidOperationException("本地服务没有返回约定指纹，已停止本次操作。");
        return new ConfirmationTicket(action, identity, Text("taskId") ?? "", Text("attemptId"), Text("revision"), digest, windowKind);
    }

    /// <summary>
    /// A ticket the window mints for its own confirmation window. The digest covers the exact
    /// parameters shown, so the audit still pins what was on screen — but no gateway ever asked for
    /// this identity back, and the row says so through <see cref="Authority"/>.
    /// </summary>
    public static ConfirmationTicket Local(string action, JsonElement parameters, string windowKind)
    {
        var raw = parameters.ValueKind == JsonValueKind.Undefined ? "{}" : parameters.GetRawText();
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw))).ToLowerInvariant();
        var taskId = parameters.ValueKind == JsonValueKind.Object
            && parameters.TryGetProperty("taskId", out var id)
            && id.ValueKind == JsonValueKind.String
            ? id.GetString() ?? ""
            : "";
        return new ConfirmationTicket(action, "window-" + Guid.NewGuid().ToString("N"), taskId, null, null, digest, windowKind)
        {
            Authority = "window",
        };
    }
}

/// <summary>What the user did with the confirmation window: pressed the button, left the box off, or closed it.</summary>
internal sealed record DialogAnswer(bool Confirmed, bool ConsentInitial, bool ConsentFinal, bool ConfirmEnabledInitial, bool ConfirmEnabledFinal, string ClosedBy);

/// <summary>The record written for one confirmation, kept next to the window profile.</summary>
internal sealed record ConfirmationOutcome(ConfirmationTicket Ticket, bool Confirmed, bool ConsentInitial, bool ConsentFinal, bool ConfirmEnabledInitial, bool ConfirmEnabledFinal, string ClosedBy, long Hwnd, int WindowPid, string ShownAt, string RecordedAt);

internal sealed class ConfirmationController
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly string auditPath;

    public ConfirmationController(DesktopOptions options)
    {
        // The audit log sits beside WebView2, not inside it: <root>/<instance>/confirmations.jsonl.
        // It is a local record only — no objective text, no workspace contents, no credentials.
        var directory = Path.GetDirectoryName(options.ProfileDirectory) ?? throw new InvalidOperationException("The desktop profile has no directory.");
        auditPath = Path.Combine(directory, "confirmations.jsonl");
    }

    public string AuditPath => auditPath;

    /// <summary>
    /// Runs one confirmation at a time and records what was shown and what came back. The answer is
    /// the one the dialog returned, so a ticket that was displayed but cancelled leaves a line too.
    /// </summary>
    public ConfirmationOutcome Ask(IWin32Window owner, ConfirmationTicket ticket, Func<ConfirmationTicket, DialogAnswer> show)
    {
        if (!gate.Wait(0)) throw new DesktopCommandError("CONFIRMATION_BUSY", "请先完成当前确认窗口。");
        try
        {
            var shownAt = Timestamp();
            var hwnd = owner is Control control && control.IsHandleCreated ? control.Handle.ToInt64() : 0;
            var pid = Environment.ProcessId;
            Record("shown", ticket, hwnd, pid, shownAt, null, null);
            DialogAnswer answer;
            try { answer = show(ticket); }
            catch (Exception error)
            {
                Record("failed", ticket, hwnd, pid, shownAt, null, error.GetType().Name);
                throw;
            }
            var confirmed = answer.Confirmed && answer.ConsentFinal;
            var recordedAt = Timestamp();
            Record(confirmed ? "committed" : "cancelled", ticket, hwnd, pid, shownAt, answer, null);
            return new ConfirmationOutcome(ticket, confirmed, answer.ConsentInitial, answer.ConsentFinal, answer.ConfirmEnabledInitial, answer.ConfirmEnabledFinal, answer.ClosedBy, hwnd, pid, shownAt, recordedAt);
        }
        finally { gate.Release(); }
    }

    private void Record(string kind, ConfirmationTicket ticket, long hwnd, int pid, string shownAt, DialogAnswer? answer, string? failure)
    {
        var line = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["schema"] = "desktop-confirmation/1",
            ["event"] = kind,
            ["confirmationId"] = ticket.ConfirmationId,
            ["action"] = ticket.Action,
            ["taskId"] = ticket.TaskId,
            ["attemptId"] = ticket.AttemptId,
            ["revision"] = ticket.Revision,
            ["digest"] = ticket.Digest,
            ["windowKind"] = ticket.WindowKind,
            ["authority"] = ticket.Authority,
            ["hwnd"] = hwnd,
            ["windowPid"] = pid,
            ["shownAt"] = shownAt,
            ["recordedAt"] = Timestamp(),
            ["consent"] = answer is null ? null : new { initial = answer.ConsentInitial, final = answer.ConsentFinal },
            ["confirmEnabled"] = answer is null ? null : new { before = answer.ConfirmEnabledInitial, after = answer.ConfirmEnabledFinal },
            ["closedBy"] = answer?.ClosedBy,
            ["failure"] = failure,
        });
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(auditPath)!);
            File.AppendAllText(auditPath, line + Environment.NewLine, new UTF8Encoding(false));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // The gateway already holds the identity in its own journal; losing the local audit line
            // must not swallow a confirmation the user actually gave. Say so, and keep going.
            Console.Error.WriteLine("confirmation audit unavailable: " + error.GetType().Name);
        }
    }

    private static string Timestamp() => DateTimeOffset.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
}
