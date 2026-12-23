using System.Text.Json;
using WorkBuddy.Workbench;

internal static class ReworkPermissionTests
{
    public static async Task RunAsync(ConfirmationController controller, Action<bool, string> check)
    {
        const string preview = "rework_permission_preview", action = "rework_permission";
        const string review = "rework_permission_review", commit = "rework_permission_commit";
        string Body(string method, object fields) => JsonSerializer.Serialize(new { action = method, parameters = fields });
        void Refuse(string body, string reason)
        {
            try { DesktopControlPolicy.Decode(body); }
            catch (ArgumentException) { check(true, "permission refuses " + reason); return; }
            throw new Exception("Accepted invalid permission parameters for " + reason);
        }
        var permission = Guid.NewGuid().ToString("D");
        var grant = new { taskId = "task", attemptId = "attempt", revision = "rev", decision = "grant",
            permissionId = (string?)null, rounds = (int?)1, minutes = (int?)1 };
        var revoke = grant with { decision = "revoke", permissionId = permission, rounds = null, minutes = null };
        foreach (var decision in new[] { grant, grant with { rounds = 10, minutes = 1440 }, revoke })
            check(JsonElement.DeepEquals(DesktopControlPolicy.Decode(Body(preview, decision)).Parameters,
                JsonSerializer.SerializeToElement(decision)), "permission preview preserves exactly the requested decision");
        foreach (var invalid in new[] {
            grant with { taskId = "" }, grant with { attemptId = " " }, grant with { revision = "rev\n" },
            grant with { decision = "replace" }, grant with { permissionId = permission },
            grant with { rounds = 0 }, grant with { rounds = 11 }, grant with { rounds = null },
            grant with { minutes = 0 }, grant with { minutes = 1441 }, grant with { minutes = null },
            revoke with { permissionId = null }, revoke with { permissionId = "bad" }, revoke with { permissionId = permission + " " },
            revoke with { minutes = 2 }, revoke with { rounds = 1 },
        }) Refuse(Body(preview, invalid), "invalid preview field or grant/revoke mix");
        var previewJson = Body(preview, grant);
        Refuse(previewJson.Replace("\"permissionId\":null,", ""), "missing required null");
        Refuse(previewJson.Replace("\"rounds\":1", "\"rounds\":1,\"rounds\":2"), "duplicate round count");
        Refuse(previewJson.Replace("\"minutes\":1", "\"minutes\":1.5"), "fractional validity");
        Refuse(previewJson.Replace("\"rounds\":1", "\"rounds\":\"1\""), "numeric text");
        Refuse(previewJson.Replace("\"rounds\":1", "\"model\":\"other\",\"rounds\":1"), "terms injected by the page");
        var reference = new { requestId = Guid.NewGuid().ToString("D"), digest = new string('a', 64) };
        var request = DesktopControlPolicy.Decode(Body(action, reference));
        foreach (var method in new[] { review, commit }) Refuse(Body(method, reference), "private method " + method);
        Refuse(Body(action, reference with { requestId = reference.requestId.Replace("-", "") }), "undashed request ID");
        Refuse(Body(action, reference with { digest = reference.digest.ToUpperInvariant() }), "uppercase digest");
        Refuse(Body(action, reference with { digest = new string('g', 64) }), "non-hex digest");
        Refuse(Body(action, reference with { digest = reference.digest[..63] }), "short digest");
        Refuse(Body(action, new { reference.requestId, reference.digest, confirmationId = permission }), "page-issued ticket");
        Refuse(Body(action, new { reference.requestId, reference.digest, grant.decision }), "page-issued decision");
        Refuse(Body(action, reference).Replace("\"digest\":", "\"digest\":null,\"digest\":"), "duplicate digest");

        var now = new DateTimeOffset(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        string At(int seconds) => now.AddSeconds(seconds).UtcDateTime.ToString("O");
        var terms = new {
            reference.requestId, reference.digest, confirmationId = Guid.NewGuid().ToString("D"),
            grant.decision, permissionId = permission, grant.taskId, grant.attemptId, grant.revision,
            title = "订单修复", workspace = "C:\\permission-fixture", sessionId = "original-session",
            execution = new { executorId = "dsh", connectionId = "host-1", providerId = "original-provider",
                modelId = "selected-model", reasoningEffort = (string?)null },
            rate = (string?)null, scope = new[] { "src/one", "src/two" }, checks = new[] { "检查计数", "检查金额" },
            rounds = 3, validUntil = At(60), expiresAt = At(120),
        };
        var trace = new List<string>();
        async Task Run(object issued, bool consent = true, bool connected = true, bool disconnect = false,
            bool late = false, bool revokeDecision = false, bool enabled = true)
        {
            trace.Clear();
            var clock = new DraftClock(now);
            Task<JsonElement> Send(string method, JsonElement parameters)
            {
                trace.Add(method);
                if (method == review)
                {
                    check(JsonElement.DeepEquals(parameters, request.Parameters), "permission review receives just the two public fields");
                    return Task.FromResult(JsonSerializer.SerializeToElement(issued));
                }
                check(method == commit && JsonElement.DeepEquals(parameters, JsonSerializer.SerializeToElement(new {
                    reference.requestId, reference.digest, terms.confirmationId,
                })), "permission commit echoes only the request, digest and private ticket");
                return Task.FromResult(JsonSerializer.SerializeToElement(new { saved = true }));
            }
            var receipt = await DesktopReworkPermissionConfirmation.RunAsync(request, Send, () => connected, null!, controller,
                (granting, text, expiresAt) =>
                {
                    trace.Add("asked");
                    check(granting != revokeDecision && expiresAt == now.AddSeconds(granting ? 60 : 120),
                        "native confirmation distinguishes grant and revoke and respects both deadlines");
                    check(new[] { terms.title, terms.workspace, terms.sessionId, terms.execution.modelId, terms.execution.providerId,
                        terms.execution.connectionId, "3 次", permission, terms.confirmationId, "不会批准检查、验收或采纳修改",
                        "许可有效期至", "检查计数", "检查金额", "src/one", "src/two" }.All(text.Contains),
                        "native permission window shows the complete original agreement");
                    check(granting ? text.Contains("未知，可能计费") && text.Contains("后续独立审查失败") && text.Contains("自动续派")
                        : text.Contains("撤销后") && text.Contains("已开始的轮次不会被取消") && text.Contains("x2 credits"),
                        "permission confirmation explains the decision and rate");
                    if (disconnect) connected = false;
                    if (late) clock.Elapsed = expiresAt - now;
                    return new DialogAnswer(consent, false, consent, false, enabled && consent, consent ? "Confirmed" : "UserClosing");
                }, clock);
            check(JsonElement.DeepEquals(receipt, JsonSerializer.SerializeToElement(new { saved = true }))
                && trace.SequenceEqual([review, "asked", commit]), "only the permission receipt reaches the page after checked consent");
        }
        async Task Block(Task operation, string code, params string[] expected)
        {
            try { await operation; }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                check(trace.SequenceEqual(expected), "permission stops before commit on " + code);
                return;
            }
            throw new Exception("Permission should have stopped with " + code);
        }
        var withdrawal = terms with { decision = "revoke", rate = "x2 credits", validUntil = At(-1) };
        await Run(terms);
        await Run(withdrawal, revokeDecision: true);
        await Block(Run(terms, connected: false), "CONTROL_NOT_ENABLED");
        await Block(Run(terms, disconnect: true), "CONTROL_NOT_ENABLED", review, "asked");
        await Block(Run(terms, consent: false), "CONFIRMATION_CANCELLED", review, "asked");
        await Block(Run(withdrawal, consent: false, revokeDecision: true), "CONFIRMATION_CANCELLED", review, "asked");
        await Block(Run(terms, enabled: false), "CONFIRMATION_CANCELLED", review, "asked");
        await Block(Run(terms, late: true), "DRAFT_EXPIRED", review, "asked");
        await Block(Run(terms with { expiresAt = At(0) }), "DRAFT_EXPIRED", review);
        await Block(Run(terms with { validUntil = At(0) }), "DRAFT_EXPIRED", review);
        foreach (var invalid in new[] {
            terms with { requestId = permission }, terms with { digest = new string('b', 64) },
            terms with { decision = "approve" }, terms with { permissionId = "invalid" }, terms with { confirmationId = "" },
            terms with { scope = [""] }, terms with { checks = ["hidden\0text"] }, terms with { rounds = 11 },
            terms with { execution = terms.execution with { modelId = "" } }, terms with { expiresAt = At(301) },
            terms with { validUntil = "bad" },
        }) await Block(Run(invalid), "DRAFT_CHANGED", review);
        var audit = File.ReadAllText(controller.AuditPath);
        check(audit.Contains("\"action\":\"rework_permission\"") && audit.Contains(terms.confirmationId)
            && !audit.Contains(terms.workspace) && !audit.Contains(terms.execution.modelId) && !audit.Contains(terms.scope[0]),
            "permission audit binds the native ticket without writing the agreement");
    }
}
