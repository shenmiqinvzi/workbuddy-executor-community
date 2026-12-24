using System.Text.Json;
using WorkBuddy.Workbench;

internal static class MemoryTests
{
    public static async Task RunAsync(ConfirmationController controller, Action<bool, string> check)
    {
        const string workspace = "C:\\memory-fixture", list = "memory_list", preview = "memory_preview", confirm = "memory";
        const string review = "memory_review", commit = "memory_commit";
        string Body(string action, object parameters) => JsonSerializer.Serialize(new { action, parameters });
        DesktopWebCommand Parse(string action, object parameters) => DesktopControlPolicy.Decode(Body(action, parameters));
        void Reject(string json, string reason)
        {
            try { DesktopControlPolicy.Decode(json); }
            catch (ArgumentException) { check(true, "memory blocks " + reason); return; }
            throw new Exception("Accepted an invalid memory operation for " + reason);
        }

        var revision = new string('a', 64);
        var fields = new { workspace, revision, action = "enable", entryId = (string?)null,
            category = (string?)null, summary = (string?)null, appliesTo = (string?)null };
        var approve = fields with { action = "approve", entryId = "entry-1", category = "convention", summary = "JDK 21", appliesTo = "app/" };
        var revoke = fields with { action = "revoke", entryId = approve.entryId };
        var operations = new[] { fields, fields with { action = "disable" }, approve, approve with { action = "edit" },
            revoke, fields with { action = "clear" }, fields with { action = "export" } };
        foreach (var operation in operations)
            check(JsonElement.DeepEquals(Parse(preview, operation).Parameters, JsonSerializer.SerializeToElement(operation)),
                "memory preview preserves " + operation.action);
        check(Parse(preview, approve with { summary = new string('中', 4096) }).Action == preview, "4096 character memory summary is accepted");
        Reject(Body(list, new { workspace, projectId = "other" }), "page-supplied project ID");
        Reject(Body(list, new { workspace = "relative" }), "relative project path");
        Reject(Body(list, new { workspace = workspace + "\nother" }), "multiline project path");
        Reject(Body(preview, fields).Replace("\"summary\":null,", ""), "omitted null");
        Reject(Body(preview, fields).Replace("\"entryId\":null", "\"entryId\":null,\"entryId\":null"), "duplicate parameter");
        Reject(Body(preview, fields).Replace("\"entryId\":null", "\"confirmed\":true,\"entryId\":null"), "page-supplied consent");
        foreach (var invalid in new[] {
            fields with { action = "create" }, fields with { revision = revision.ToUpperInvariant() },
            fields with { revision = revision[..63] }, fields with { workspace = "relative" }, fields with { entryId = "entry" },
            fields with { action = "export", appliesTo = "../target" }, fields with { action = "clear", summary = "delete" },
            approve with { entryId = null }, approve with { category = "" }, approve with { summary = " " },
            approve with { appliesTo = null }, approve with { summary = "first\nsecond" }, approve with { summary = "first\u2028second" },
            approve with { action = "edit", summary = new string('x', 4097) }, approve with { action = "edit", entryId = "  " },
            revoke with { entryId = null }, revoke with { category = "build" }, revoke with { summary = "extra" },
        }) Reject(Body(preview, invalid), "invalid " + invalid.action + " fields");

        var reference = new { requestId = Guid.NewGuid().ToString("D"), digest = new string('b', 64) };
        var ticket = Guid.NewGuid().ToString("D");
        var privateFields = new { reference.requestId, reference.digest, confirmationId = ticket };
        var request = Parse(confirm, reference);
        Reject(Body(review, reference), "direct private review");
        Reject(Body(commit, privateFields), "direct private commit");
        Reject(Body(confirm, privateFields), "page-supplied confirmation");
        Reject(Body(confirm, reference with { requestId = "invalid" }), "invalid UUID");
        Reject(Body(confirm, reference with { digest = reference.digest.ToUpperInvariant() }), "uppercase digest");
        Reject(Body(confirm, new { reference.requestId, reference.digest, action = "clear" }), "changed decision at confirmation");

        var now = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        string At(int seconds) => now.AddSeconds(seconds).UtcDateTime.ToString("O");
        var description = ".workbuddy/decisions.md\r\n- JDK 17\r\n+ JDK 21\r\n";
        var issued = new { reference.requestId, reference.digest, confirmationId = ticket, workspace,
            action = "export", description, expiresAt = At(300) };
        var trace = new List<string>();
        async Task Run(DesktopWebCommand command, object reply, bool consent = true, bool connected = true,
            bool loseConnection = false, bool late = false, string? expectedAction = null, string? expectedText = null)
        {
            trace.Clear();
            var clock = new DraftClock(now);
            Task<JsonElement> Send(string name, JsonElement input)
            {
                trace.Add(name);
                if (name == commit)
                {
                    check(JsonElement.DeepEquals(input, JsonSerializer.SerializeToElement(privateFields)),
                        "memory commit carries only the draft reference and private ticket");
                    return Task.FromResult(JsonSerializer.SerializeToElement(new { saved = true }));
                }
                check(name == (command.Action == confirm ? review : command.Action) && JsonElement.DeepEquals(input, command.Parameters),
                    "memory forwards only the decoded fields for " + name);
                return Task.FromResult(JsonSerializer.SerializeToElement(reply));
            }
            var result = await DesktopMemoryConfirmation.RunAsync(command, Send, () => connected, null!, controller,
                (action, text, deadline) =>
                {
                    trace.Add("asked");
                    check(action == (expectedAction ?? issued.action) && deadline == now.AddMinutes(5)
                        && text.Contains(workspace) && text.Contains(expectedText ?? description) && text.Contains(ticket),
                        "memory confirmation displays the full service description, identity and deadline");
                    if (late) clock.Elapsed = TimeSpan.FromMinutes(5);
                    if (loseConnection) connected = false;
                    return new DialogAnswer(consent, false, consent, false, consent, consent ? "Confirmed" : "UserClosing");
                }, clock);
            if (command.Action == confirm)
                check(trace.SequenceEqual([review, "asked", commit]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(new { saved = true })),
                    "only a checked native decision returns a memory receipt");
            else check(trace.SequenceEqual([command.Action]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(reply)),
                "listing and preparing memory never commit");
        }
        async Task Block(Task operation, string code, params string[] expected)
        {
            try { await operation; }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                check(trace.SequenceEqual(expected), "memory stops before commit on " + code);
                return;
            }
            throw new Exception("Expected memory refusal " + code);
        }
        await Run(Parse(list, new { workspace }), new { workspace, revision });
        await Run(Parse(preview, approve), reference);
        await Block(Run(Parse(preview, approve), privateFields), "DRAFT_CHANGED", preview);
        foreach (var operation in operations)
            await Run(request, issued with { action = operation.action }, expectedAction: operation.action);
        var full = description.PadRight(30000, '中');
        await Run(request, issued with { description = full }, expectedText: full);
        await Block(Run(request, issued, connected: false), "CONTROL_NOT_ENABLED");
        await Block(Run(request, issued, consent: false), "CONFIRMATION_CANCELLED", review, "asked");
        await Block(Run(request, issued, loseConnection: true), "CONTROL_NOT_ENABLED", review, "asked");
        await Block(Run(request, issued, late: true), "DRAFT_EXPIRED", review, "asked");
        await Block(Run(request, issued with { expiresAt = At(0) }), "DRAFT_EXPIRED", review);
        await Block(Run(request, privateFields), "DRAFT_CHANGED", review);
        foreach (var invalid in new[] {
            issued with { requestId = ticket }, issued with { digest = revision }, issued with { action = "overwrite" },
            issued with { workspace = "relative" }, issued with { description = " " }, issued with { description = "shown\0hidden" },
            issued with { confirmationId = "invalid" }, issued with { description = full + "x" }, issued with { expiresAt = At(301) },
        }) await Block(Run(request, invalid), "DRAFT_CHANGED", review);
        var audit = File.ReadAllText(controller.AuditPath);
        check(audit.Contains(ticket) && !audit.Contains("decisions.md") && !audit.Contains("memory-fixture"),
            "memory audit stores the ticket without project data");

        var item = new { id = "entry-1", category = "convention", summary = "JDK 21", source = "pom.xml", version = 2, appliesTo = "src/" };
        var memory = new { items = new[] { item }, conflicts = new[] { "JDK 17 已过期" }, truncated = true, digest = reference.digest };
        string Summary(object draft) => DesktopMemoryConfirmation.DispatchSummary(JsonSerializer.SerializeToElement(draft));
        var section = Summary(new { memory });
        check(new[] { item.source, item.appliesTo, item.id, "开发约定", "版本 2", memory.conflicts[0], "截断", "仅作背景" }.All(section.Contains)
            && !section.Contains(item.summary), "dispatch discloses memory sources, conflicts and truncation without duplicating the objective");
        check(Summary(new { }) == "", "dispatch remains available without project memory");
        check(!Summary(new { memory = memory with { truncated = false, conflicts = [] } }).Contains("截断"),
            "complete memory has no truncation warning");
        try { Summary(new { memory = memory with { items = [item with { source = "" }] } }); }
        catch (DesktopCommandError error) when (error.Code == "DRAFT_CHANGED")
        {
            check(true, "dispatch rejects missing memory provenance");
            return;
        }
        throw new Exception("Expected malformed memory provenance to be refused");
    }
}
