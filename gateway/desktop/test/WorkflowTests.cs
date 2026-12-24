using System.Text.Json;
using WorkBuddy.Workbench;

internal static class WorkflowTests
{
    public static async Task RunAsync(ConfirmationController controller, Action<bool, string> check)
    {
        const string catalog = "workflow_catalog", detail = "workflow_detail", validate = "workflow_check",
            save = "workflow_save", preview = "workflow_preview";
        string Body(string action, object parameters) => JsonSerializer.Serialize(new { action, parameters });
        DesktopWebCommand Decode(string action, object parameters) => DesktopControlPolicy.Decode(Body(action, parameters));
        void Reject(string json, string name)
        {
            try { DesktopControlPolicy.Decode(json); }
            catch (ArgumentException) { check(true, "workflow policy rejects " + name); return; }
            throw new Exception("Expected workflow policy refusal for " + name);
        }
        var reference = new { id = "wf-release-1", version = 3L };
        var definition = new {
            schemaVersion = "workflow/1", title = "工作流窗口样例", objective = "核对全部验收条件",
            parameters = Array.Empty<object>(),
            templates = new[] { new {
                id = "audit", version = 7, objective = "核对全部验收条件", allowedChanges = Array.Empty<string>(),
                checks = new[] { new { id = "verify", kind = "semantic", definition = "复核最后一项验收条件" } },
            } },
            stages = new[] { new {
                id = "review", role = "独立审查", templateId = "audit", templateVersion = 7, dependencies = Array.Empty<object>(),
                maxAttempts = 2, timeoutSeconds = 120, deliverables = new[] { "审查结论" }, deliveryConditions = new[] { "已检查" },
            } },
        };
        var create = new { id = (string?)null, expectedVersion = (long?)null, definition, rollbackVersion = (long?)null };
        var edit = create with { id = reference.id, expectedVersion = reference.version };
        var rollback = edit with { rollbackVersion = 1 };
        var instantiate = new { reference.id, reference.version, digest = new string('a', 64),
            workspace = @"C:\flow-project", parameters = new { module = "orders" } };
        var proposal = Decode(preview, instantiate);
        var empty = new { };
        Reject(Body(catalog, new { start = true }), "catalog side effect");
        foreach (var invalid in new[] { "wf-", "other", "wf-Z", "wf-a.b", "wf-a\n", "wf-" + new string('x', 61) })
            Reject(Body(detail, reference with { id = invalid }), "noncanonical id");
        foreach (var invalid in new long[] { -1, 0, 9_007_199_254_740_992 })
            Reject(Body(detail, reference with { version = invalid }), "unsafe version");
        Reject(Body(detail, new { reference.id, version = 1.2 }), "fractional version");
        Reject(Body(preview, instantiate with { workspace = "../project" }), "relative workspace");
        Reject(Body(preview, instantiate with { digest = new string('A', 64) }), "noncanonical digest");
        Reject(Body(preview, new { instantiate.id, instantiate.version, instantiate.digest, instantiate.workspace, parameters = new { n = 2 } }), "non-string parameter");
        Reject(Body(preview, instantiate).Replace("\"module\":", "\"module\":\"old\",\"module\":"), "duplicate parameter");
        Reject(Body(preview, instantiate).Replace("\"parameters\":", "\"model\":\"override\",\"parameters\":"), "model override");
        foreach (var invalid in new[] { create with { expectedVersion = 1 }, create with { rollbackVersion = 2 },
            edit with { expectedVersion = null }, edit with { rollbackVersion = -1 } })
            Reject(Body(save, invalid), "unbound or unsafe version");
        foreach (var action in new[] { save, validate })
        {
            Reject(Body(action, new { edit.id, edit.expectedVersion, edit.rollbackVersion, definition = "invalid" }), "missing workflow object");
            Reject(Body(action, edit).Replace("\"checks\":", "\"checks\":[],\"checks\":"), "duplicate nested definition");
            Reject(Body(action, edit).Replace("\"rollbackVersion\":", "\"confirmationId\":\"ui\",\"rollbackVersion\":"), "private confirmation");
        }
        foreach (var action in new[] { "workflow_review", "workflow_commit", "workflow_start", "workflow_dispatch", "workflow_rollback" })
            Reject(Body(action, edit), "unlisted workflow action");

        var longText = "江苏\n" + new string('中', 13000);
        foreach (var method in new[] { validate, save, preview })
        {
            var values = JsonSerializer.SerializeToElement(new { name = longText });
            var line = DesktopCommandChannel.CommandLine(Guid.NewGuid().ToString("D"), method, values);
            using var parsed = JsonDocument.Parse(line);
            check(!line.Contains('\n') && JsonElement.DeepEquals(parsed.RootElement.GetProperty("parameters"), values),
                "UTF-8 workflow survives one private " + method + " frame");
        }

        var ok = new { ok = true };
        var issues = new { ok = false, issues = new[] { new { stageId = "review", field = "dependencies", code = "cycle", message = "依赖形成循环" } } };
        var stored = new { ok = true, reference.id, version = 4 };
        var draft = new { ok = true, plan = definition, requestId = Guid.NewGuid().ToString("D"), digest = new string('f', 64) };
        var trace = new List<string>();
        async Task<JsonElement> Run(DesktopWebCommand request, object response, string? heading = null,
            bool consent = true, bool connected = true, bool lostDuringCheck = false, bool lostDuringDialog = false)
        {
            trace.Clear();
            Task<JsonElement> Call(string method, JsonElement parameters)
            {
                trace.Add(method);
                check(parameters.GetRawText() == request.Parameters.GetRawText(), "original workflow parameters preserved at " + method);
                if (lostDuringCheck) connected = false;
                return Task.FromResult(JsonSerializer.SerializeToElement(method == save ? stored : response));
            }
            if (request.Action == preview)
                return await DesktopStageConfirmation.RunAsync(request, Call, () => connected, null!, controller,
                    (_, _) => throw new Exception("Workflow preview must not ask for execution."));
            return await DesktopWorkflowConfirmation.RunAsync(request, Call, () => connected, null!, controller, text =>
            {
                trace.Add("asked");
                check(heading != null && new[] { heading, definition.title, definition.objective, "独立审查", "不授权执行", "不准备模型",
                    "不派工", "仅保存到本机", "第 7 版", "时限 120 秒", "最多 2 轮" }.All(text.Contains),
                    "local workflow confirmation states version, purpose and limits");
                using var shown = JsonDocument.Parse(text[text.IndexOf('{')..]);
                check(JsonElement.DeepEquals(shown.RootElement, request.Parameters.GetProperty("definition")),
                    "complete workflow definition displayed before approval");
                if (lostDuringDialog) connected = false;
                return new DialogAnswer(consent, false, consent, false, consent, consent ? "Confirmed" : "UserClosing");
            });
        }
        async Task Block(Task operation, string code, params string[] expected)
        {
            try { await operation; }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                check(trace.SequenceEqual(expected), "workflow stops before write on " + code);
                return;
            }
            throw new Exception("Expected workflow refusal " + code);
        }

        var auditBefore = File.ReadAllText(controller.AuditPath);
        foreach (var request in new[] { Decode(catalog, empty), Decode(detail, reference), Decode(validate, edit), proposal })
        {
            object response = request.Action == preview ? draft : ok;
            var result = await Run(request, response);
            check(trace.SequenceEqual([request.Action]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(response)),
                request.Action + " is read-only");
        }
        var saveEdit = Decode(save, edit);
        foreach (var request in new[] { Decode(validate, edit), saveEdit, proposal })
        {
            var result = await Run(request, issues);
            check(trace.SequenceEqual([request.Action == preview ? preview : validate]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(issues)),
                "field-level issues reach the workflow editor without approval or writes");
        }
        await Block(Run(saveEdit, new { ok = true, execute = true }), "DRAFT_CHANGED", validate);
        await Block(Run(saveEdit, new { ok = false }), "DRAFT_CHANGED", validate);
        await Block(Run(saveEdit, new { ok = false, issues = new[] { new { confirmationId = "unexpected" } } }), "DRAFT_CHANGED", validate);
        await Block(Run(saveEdit, ok, connected: false), "CONTROL_NOT_ENABLED");
        await Block(Run(saveEdit, ok, lostDuringCheck: true), "CONTROL_NOT_ENABLED", validate);
        await Block(Run(proposal, new { draft.ok, draft.plan, draft.requestId, draft.digest, confirmationId = "extra" }), "DRAFT_CHANGED", preview);
        await Block(Run(proposal, draft, connected: false), "CONTROL_NOT_ENABLED");
        check(File.ReadAllText(controller.AuditPath) == auditBefore, "failed validation and reads cannot create a confirmation ticket");

        await Block(Run(saveEdit, ok, "编辑", consent: false), "CONFIRMATION_CANCELLED", validate, "asked");
        await Block(Run(saveEdit, ok, "编辑", lostDuringDialog: true), "CONTROL_NOT_ENABLED", validate, "asked");
        foreach (var (parameters, heading) in new[] { (create, "新建"), (edit, "第 4 版"), (rollback, "第 1 版的定义") })
        {
            var result = await Run(Decode(save, parameters), ok, heading);
            check(trace.SequenceEqual([validate, "asked", save]) && JsonElement.DeepEquals(result, JsonSerializer.SerializeToElement(stored)),
                "one unchanged workflow save follows native confirmation");
        }
        var audit = File.ReadAllText(controller.AuditPath)[auditBefore.Length..];
        check(audit.Contains("\"action\":\"workflow_save\"") && audit.Contains("\"authority\":\"window\"")
            && !audit.Contains(reference.id) && !audit.Contains(instantiate.workspace) && !audit.Contains("templateVersion"),
            "workflow audit records only the local confirmation and digest");
    }
}
