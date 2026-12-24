using System.Text.Json;
using WorkBuddy.Workbench;

internal static class FeedbackTests
{
    public static async Task RunAsync(ConfirmationController controller, Action<bool, string> check)
    {
        const string list = "feedback_list", decide = "feedback_decide", preview = "feedback_preview", commit = "feedback_commit";
        string Body(string action, object parameters) => JsonSerializer.Serialize(new { action, parameters });
        void Reject(string json, string why)
        {
            try { DesktopControlPolicy.Decode(json); }
            catch (ArgumentException) { check(true, "feedback policy rejects " + why); return; }
            throw new Exception("Expected feedback policy refusal for " + why);
        }
        var item = new { templateId = "tmpl-checkout", id = new string('a', 64), evidenceDigest = new string('b', 64),
            sourceVersion = 4L, action = "adopt" };
        var issued = new { description = "命中 3 / 10\r\n证据  run-abcd\r\ncwd  . → packages/checkout", digest = new string('c', 64) };
        var valid = new { ok = true };
        foreach (var method in new[] { preview, commit })
            Reject(Body(method, item), "private " + method);
        Reject(Body(list, item), "decision fields in a list request");
        Reject(Body(list, new { templateId = "../templates" }), "unsafe template id");
        Reject(Body(decide, new { item.id, item.templateId, item.evidenceDigest, item.action }), "missing version");
        Reject(Body(decide, new { item.id, item.templateId, item.evidenceDigest, item.action, sourceVersion = 1.2 }), "fractional version");
        foreach (var invalid in new[] {
            item with { templateId = "bad-id" }, item with { evidenceDigest = new string('B', 64) },
            item with { id = "bad" }, item with { action = "dispatch" }, item with { sourceVersion = 0 },
            item with { sourceVersion = 9_007_199_254_740_989 },
        }) Reject(Body(decide, invalid), "invalid template or decision identity");
        foreach (var field in new[] { "action", "digest", "allowedChanges", "model", "checks", "to", "confirmationId" })
            Reject(Body(decide, item).Replace("\"id\":", $"\"{field}\":\"extra\",\"id\":"), "extra or duplicate " + field);

        var trace = new List<string>();
        var now = DateTimeOffset.UtcNow;
        async Task Run(DesktopWebCommand command, object response, string? label = null, string? loseAt = null,
            bool confirmed = true, bool consent = true, bool enabled = true, bool late = false, object? receipt = null)
        {
            trace.Clear();
            var clock = new DraftClock(now);
            var connected = loseAt != "start";
            Task<JsonElement> Call(string method, JsonElement fields)
            {
                trace.Add(method);
                if (loseAt == method) connected = false;
                if (method == commit)
                {
                    var expected = JsonSerializer.SerializeToElement(new { request = command.Parameters, issued.digest });
                    check(JsonElement.DeepEquals(fields, expected), "feedback commit binds exactly the checked request and private digest");
                    return Task.FromResult(JsonSerializer.SerializeToElement(receipt ?? valid));
                }
                check(method == (command.Action == list ? list : preview) && JsonElement.DeepEquals(fields, command.Parameters),
                    "unchanged private feedback request for " + method);
                return Task.FromResult(JsonSerializer.SerializeToElement(response));
            }
            var result = await DesktopFeedbackConfirmation.RunAsync(command, Call, () => connected, null!, controller, (text, expiresAt) =>
            {
                trace.Add("asked");
                check(new[] { item.templateId, "v4", label ?? "采纳", issued.description, "不授权执行", "不派工" }.All(text.Contains)
                    && expiresAt == now.AddMinutes(5), "feedback confirmation shows action, source, complete evidence and limits");
                if (loseAt == "asked") connected = false;
                if (late) clock.Elapsed = TimeSpan.FromMinutes(5);
                return new DialogAnswer(confirmed, false, consent, false, enabled, confirmed ? "Confirmed" : "UserClosing");
            }, clock);
            if (command.Action == list)
                check(trace.SequenceEqual([list]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(response)),
                    "list is read-only and does not prompt");
            else check(trace.SequenceEqual([preview, "asked", commit]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(valid)),
                "only a success receipt reaches the page after native confirmation");
        }
        async Task Block(Task operation, string code, params string[] expected)
        {
            try { await operation; }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                check(trace.SequenceEqual(expected), "feedback stops on " + code);
                return;
            }
            throw new Exception("Expected feedback refusal " + code);
        }

        var before = File.ReadAllText(controller.AuditPath);
        var read = DesktopControlPolicy.Decode(Body(list, new { item.templateId }));
        var command = DesktopControlPolicy.Decode(Body(decide, item));
        await Run(read, new { items = Array.Empty<object>(), observation = "继续观察" });
        await Block(Run(read, issued, loseAt: list), "CONTROL_NOT_ENABLED", list);
        await Block(Run(command, issued, loseAt: "start"), "CONTROL_NOT_ENABLED");
        await Block(Run(command, issued, loseAt: preview), "CONTROL_NOT_ENABLED", preview);
        foreach (var bad in new object[] {
            issued with { description = "  " }, issued with { description = "truncated\0details" },
            issued with { digest = new string('C',64) }, new { issued.digest, issued.description, model = "extra" }, valid,
        }) await Block(Run(command, bad), "DRAFT_CHANGED", preview);
        check(before == File.ReadAllText(controller.AuditPath), "reads and malformed feedback previews never mint a ticket");
        await Block(Run(command, issued, confirmed: false), "CONFIRMATION_CANCELLED", preview, "asked");
        await Block(Run(command, issued, consent: false), "CONFIRMATION_CANCELLED", preview, "asked");
        await Block(Run(command, issued, enabled: false), "CONFIRMATION_CANCELLED", preview, "asked");
        await Block(Run(command, issued, late: true), "DRAFT_EXPIRED", preview, "asked");
        await Block(Run(command, issued, loseAt: "asked"), "CONTROL_NOT_ENABLED", preview, "asked");
        await Block(Run(command, issued, loseAt: commit), "CONTROL_NOT_ENABLED", preview, "asked", commit);
        foreach (var invalid in new object[] { new { ok = false }, new { ok = true, issued.digest } })
            await Block(Run(command, issued, receipt: invalid), "FEEDBACK_RECEIPT_INVALID", preview, "asked", commit);
        foreach (var (action, label) in new[] { ("ignore","忽略"), ("defer","稍后处理"), ("adopt","采纳"), ("rollback","回退") })
            await Run(DesktopControlPolicy.Decode(Body(decide, item with { action = action })), issued, label);
        var audit = File.ReadAllText(controller.AuditPath)[before.Length..];
        check(audit.Contains("\"action\":\"feedback_decide\"") && audit.Contains("\"authority\":\"window\"")
            && !audit.Contains(item.templateId) && !audit.Contains("run-abcd") && !audit.Contains(item.evidenceDigest)
            && !audit.Contains(issued.digest), "local audit records no feedback content or private preview digest");
    }
}
