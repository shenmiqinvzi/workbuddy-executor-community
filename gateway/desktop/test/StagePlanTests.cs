using System.Text;
using System.Text.Json;
using WorkBuddy.Workbench;

internal static class StagePlanTests
{
    public static async Task RunAsync(ConfirmationController controller, Action<bool, string> check)
    {
        const string preview = "stages_preview", save = "stages_save", review = "stages_review", commit = "stages_commit";
        string Body(string action, object parameters) => JsonSerializer.Serialize(new { action, parameters });
        DesktopWebCommand Decode(string action, object parameters) => DesktopControlPolicy.Decode(Body(action, parameters));
        void Reject(string body, string reason)
        {
            try { DesktopControlPolicy.Decode(body); }
            catch (ArgumentException) { check(true, "stage policy rejects " + reason); return; }
            throw new Exception("Expected stage policy refusal for " + reason);
        }

        string[] ids = ["requirements", "survey", "backend", "frontend", "integration", "review"];
        string[][] refs = [[], ["requirements"], ["survey"], ["backend"], ["backend", "frontend"], ["integration"]];
        var stages = ids.Select((id, i) => new {
            id, role = "阶段 " + (i + 1), objective = "核对超时提醒",
            dependencies = refs[i].Select(stageId => new { stageId, requirement = stageId switch
                { "requirements" => "report", "backend" or "frontend" => "adopted", _ => "accepted" } }).ToArray(),
            inputRefs = refs[i], scope = new { allowedChanges = i is 2 or 3 ? new[] { "src/" + id + ".mjs" } : [], permittedMetadata = Array.Empty<string>() },
            deliverables = new[] { "阶段成果" }, requiredChecks = new[] { new { id = "verify-" + id, kind = "semantic", definition = "阈值 48 小时" } },
            deliveryConditions = new[] { "核对边界条件" }, timeoutSeconds = 600, maxAttempts = 1,
        }).ToArray();
        var plan = new { id = "station-timeout", workspace = "C:\\stage-project", expectedRevision = (long?)null,
            title = "快递驿站超时提醒", objective = "核对固定时刻下的超时、重复提醒和空态。", stages };
        var proposal = Decode(preview, plan);
        check(JsonElement.DeepEquals(proposal.Parameters, JsonSerializer.SerializeToElement(plan)), "all six stage definitions reach gateway validation unchanged");
        check(Decode(preview, plan with { expectedRevision = 2 }).Parameters.GetProperty("expectedRevision").GetInt64() == 2,
            "editing a stage plan echoes the observed revision");
        foreach (var bad in new[] { plan with { id = " " }, plan with { workspace = "relative" }, plan with { expectedRevision = 0 },
            plan with { expectedRevision = -1 }, plan with { expectedRevision = 9_007_199_254_740_992 } })
            Reject(Body(preview, bad), "invalid plan identity or revision");
        var json = Body(preview, plan);
        Reject(json.Replace("\"expectedRevision\":null", "\"expectedRevision\":1.5"), "fractional revision");
        Reject(json.Replace("\"expectedRevision\":null,", ""), "omitted revision");
        Reject(json.Replace("\"stages\":[", "\"model\":\"other\",\"stages\":["), "extra execution terms");
        Reject(json.Replace("\"stages\":[", "\"stages\":[],\"stages\":["), "duplicate plan field");
        Reject(json.Replace("\"allowedChanges\":[", "\"allowedChanges\":[],\"allowedChanges\":["), "ambiguous nested scope");

        // A long UTF-8 plan still fits one IPC line. A raw newline in a string
        // must remain escaped so it cannot be interpreted as another frame.
        var unicode = JsonSerializer.SerializeToElement(plan with { objective = "A\nB" + new string('中', 13000) });
        var line = DesktopCommandChannel.CommandLine(Guid.NewGuid().ToString("D"), preview, unicode);
        using var parsed = JsonDocument.Parse(line);
        check(Encoding.UTF8.GetByteCount(line) <= 70000 && !line.Contains('\n')
            && JsonElement.DeepEquals(parsed.RootElement.GetProperty("parameters"), unicode), "long Chinese plans survive a single bounded IPC line");

        var reference = new { requestId = Guid.NewGuid().ToString("D"), digest = new string('e', 64) };
        var command = Decode(save, reference);
        var privateFields = new { reference.requestId, reference.digest, confirmationId = Guid.NewGuid().ToString("D") };
        Reject(Body(review, reference), "direct private review");
        Reject(Body(commit, privateFields), "direct private commit");
        Reject(Body(save, privateFields), "page-supplied confirmation ID");
        Reject(Body(save, new { reference.requestId, reference.digest, plan }), "replacing a reviewed plan");
        Reject(Body(save, reference with { requestId = "invalid" }), "malformed request ID");
        Reject(Body(save, reference with { digest = reference.digest.ToUpperInvariant() }), "uppercase digest");
        Reject(Body(save, reference with { digest = reference.digest[..63] }), "short digest");

        var now = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        string At(int seconds) => now.AddSeconds(seconds).UtcDateTime.ToString("O");
        var issued = new { reference.requestId, reference.digest, plan.workspace, action = "save",
            description = "仅用于阶段窗口的说明\r\n第六阶段  独立验收", expiresAt = At(300), privateFields.confirmationId };
        var approved = new { ok = true, plan };
        var valid = new { ok = true, plan, reference.requestId, reference.digest };
        var invalid = new { ok = false, issues = new[] { new { stageId = "backend", field = "dependencies", message = "前置阶段不存在" } } };
        var trace = new List<string>();
        async Task Run(DesktopWebCommand request, object response, object? receipt = null, bool connected = true, bool consent = true,
            bool loseConnection = false, bool late = false, string? expectedText = null)
        {
            var clock = new DraftClock(now);
            trace.Clear();
            Task<JsonElement> Call(string method, JsonElement fields)
            {
                trace.Add(method);
                if (method == commit)
                {
                    check(JsonElement.DeepEquals(fields, JsonSerializer.SerializeToElement(privateFields)),
                        "stage commit carries only the private confirmation and reviewed reference");
                    return Task.FromResult(JsonSerializer.SerializeToElement(receipt ?? approved));
                }
                check(method == (request.Action == preview ? preview : review) && JsonElement.DeepEquals(fields, request.Parameters),
                    "stage plan uses the original parameters for " + method);
                return Task.FromResult(JsonSerializer.SerializeToElement(response));
            }
            var result = await DesktopStageConfirmation.RunAsync(request, Call, () => connected, null!, controller, (text, expiresAt) =>
            {
                trace.Add("asked");
                check(new[] { plan.workspace, expectedText ?? issued.description, privateFields.confirmationId,
                    "仅保存本机阶段计划", "不授权执行", "不修改项目文件", "不准备模型", "不派工" }.All(text.Contains)
                    && expiresAt == now.AddMinutes(5), "stage confirmation displays the complete plan and explicitly limits authority");
                if (loseConnection) connected = false;
                if (late) clock.Elapsed = TimeSpan.FromMinutes(5);
                return new DialogAnswer(consent, false, consent, false, consent, consent ? "Confirmed" : "UserClosing");
            }, clock);
            if (request.Action == preview)
                check(trace.SequenceEqual([preview]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(response)),
                    "stage preview returns the plan or field issues without confirmation or execution");
            else check(trace.SequenceEqual([review, "asked", commit]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(receipt ?? approved)),
                "only the stage receipt or revision issues return after confirmation");
        }
        async Task Block(Task operation, string code, params string[] expected)
        {
            try { await operation; }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                check(trace.SequenceEqual(expected), "stage plan stops on " + code);
                return;
            }
            throw new Exception("Expected stage refusal " + code);
        }
        await Run(proposal, valid);
        await Run(proposal, invalid);
        await Run(command, issued);
        await Run(command, issued, invalid);
        var full = new string('x', 128 * 1024 - 6) + "末尾";
        await Run(command, issued with { description = full }, expectedText: full);
        await Block(Run(proposal, valid, connected: false), "CONTROL_NOT_ENABLED");
        await Block(Run(command, issued, connected: false), "CONTROL_NOT_ENABLED");
        await Block(Run(command, issued, loseConnection: true), "CONTROL_NOT_ENABLED", review, "asked");
        await Block(Run(command, issued, consent: false), "CONFIRMATION_CANCELLED", review, "asked");
        await Block(Run(command, issued, late: true), "DRAFT_EXPIRED", review, "asked");
        await Block(Run(command, issued with { expiresAt = At(0) }), "DRAFT_EXPIRED", review);
        await Block(Run(proposal, new { valid.ok, plan, reference.requestId, reference.digest, privateFields.confirmationId }),
            "DRAFT_CHANGED", preview);
        await Block(Run(command, new { issued.action, reference.digest }), "DRAFT_CHANGED", review);
        foreach (var bad in new[] { issued with { action = "dispatch" }, issued with { workspace = ".." },
            issued with { requestId = privateFields.confirmationId }, issued with { digest = new string('f', 64) },
            issued with { confirmationId = "invalid" }, issued with { description = "hidden\0tail" }, issued with { description = full + "x" },
            issued with { expiresAt = At(301) } })
            await Block(Run(command, bad), "DRAFT_CHANGED", review);
        var log = File.ReadAllText(controller.AuditPath);
        check(log.Contains(privateFields.confirmationId) && log.Contains("\"action\":\"stages_save\"")
            && !log.Contains("stage-project") && !log.Contains(issued.description),
            "stage audit records the ticket without project data or plan text");
    }
}
