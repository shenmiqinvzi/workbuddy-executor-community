using WorkBuddy.Workbench;
using System.Text.Json;

var passed = 0;
void Check(bool condition, string text) { if (!condition) throw new Exception(text); passed++; Console.WriteLine("PASS " + text); }
void Reject(Action action, string text) { try { action(); } catch { Check(true, text); return; } throw new Exception("Expected rejection: " + text); }
string[] Args(string database = "C:\\work with spaces\\tasks.sqlite") => ["--gateway-dir", "C:\\work with spaces\\gateway", "--node", "C:\\node.exe", "--database", database, "--runs-dir", "C:\\runs"];
var options = DesktopOptions.Parse([..Args(), "--task-id", "task <&中文>"]);
Check(options.TaskId == "task <&中文>", "task identity remains data");
Check(options.InstanceKey == DesktopOptions.Parse(Args()).InstanceKey, "task identity does not create another window");
Check(options.InstanceKey != DesktopOptions.Parse(Args("C:\\other.sqlite")).InstanceKey, "separate stores have separate windows");
var differentRuns = Args(); differentRuns[^1] = "C:\\other-runs";
Check(options.InstanceKey != DesktopOptions.Parse(differentRuns).InstanceKey, "separate evidence directories have separate windows");
Check(options.InstanceKey == DesktopOptions.Parse(Args("c:\\WORK WITH SPACES\\TASKS.SQLITE")).InstanceKey, "Windows path case is canonical");
Reject(() => DesktopOptions.Parse([..Args(), "--url", "https://example.com"]), "arbitrary URLs are not options");
Reject(() => DesktopOptions.Parse([..Args(), "--task-id", "../file"]), "task paths rejected");
Reject(() => DesktopOptions.Parse([..Args(), "--task-id", "bad\nline"]), "task control characters rejected");
Reject(() => DesktopOptions.Parse([..Args(), "--task-id", new string('x',201)]), "oversized task identity rejected");
Reject(() => DesktopOptions.Parse([..Args(), "--node", "another.exe"]), "duplicate executable option rejected");
Check(DesktopOptions.DecodeTaskMessage("{\"taskId\":\"task & <x>\"}") == "task & <x>", "IPC task remains data");
Reject(() => DesktopOptions.DecodeTaskMessage("{\"command\":\"delete\"}"), "IPC exposes no commands");
Reject(() => DesktopOptions.DecodeTaskMessage(new string('x',1025)), "bounded IPC parser");
var origin = new Uri("http://127.0.0.1:49152");
Check(DesktopOptions.AllowedRequest(origin, "http://127.0.0.1:49152/workbench/app.mjs", "GET"), "local asset GET allowed");
Check(!DesktopOptions.AllowedRequest(origin, "http://127.0.0.1:49153/workbench/", "GET"), "another local service blocked");
Check(!DesktopOptions.AllowedRequest(origin, "http://127.0.0.1:49152/workbench/", "POST"), "write requests blocked");
Check(!DesktopOptions.AllowedRequest(origin, "https://example.com/workbench/", "GET"), "external network blocked");
Check(!DesktopOptions.AllowedRequest(origin, "file:///C:/workbench/", "GET"), "local filesystem navigation blocked");
Check(!DesktopOptions.AllowedRequest(origin, "http://127.0.0.1:49152/other", "GET"), "unrelated local paths blocked");
Check(DesktopOptions.PageUri(origin,"task <&中文>").Fragment.StartsWith("#taskId=task%20%3C%26"), "task link escapes identity");
Check(options.EmbedOrigins.Count == 0 && !options.AllowsEmbed("http://127.0.0.1:3000/", "GET"), "sub-frames stay cancelled without an opt-in origin");
var embedOptions = options with { EmbedOrigins = DesktopOptions.ParseEmbedOrigins("http://127.0.0.1:3000") };
Check(embedOptions.AllowsEmbed("http://127.0.0.1:3000/index.html", "GET"), "an opt-in loopback origin may load as a panel");
Check(embedOptions.AllowsEmbed("http://127.0.0.1:3000/api/login", "POST"), "a panel may post to its own origin");
Check(!embedOptions.AllowsEmbed("http://127.0.0.1:3001/", "GET"), "an opt-in origin does not cover another port");
Check(!embedOptions.AllowsEmbed("https://127.0.0.1:3000/", "GET"), "an opt-in origin stays plain HTTP");
Check(!embedOptions.AllowsEmbed("http://127.0.0.1:3000/", "DELETE"), "a panel cannot delete through the shell");
Check(!embedOptions.AllowsEmbed("http://example.com/", "GET"), "an opt-in origin cannot widen to the network");
Check(!embedOptions.AllowsEmbed("http://user@127.0.0.1:3000/", "GET"), "an opt-in origin rejects credentials");
Check(DesktopOptions.ParseEmbedOrigins(" http://127.0.0.1:3000 , http://127.0.0.1:3000 ").Count == 1, "duplicate embed origins collapse");
Reject(() => DesktopOptions.ParseEmbedOrigins("http://127.0.0.1:3000/dash"), "an embed origin carries no path");
Reject(() => DesktopOptions.ParseEmbedOrigins("https://127.0.0.1:3000"), "an embed origin must be plain HTTP");
Reject(() => DesktopOptions.ParseEmbedOrigins("http://10.0.0.5:3000"), "an embed origin must stay loopback");
var panelOptions = options with { EmbedOrigins = DesktopOptions.ParseEmbedOrigins(null, "http://127.0.0.1:3000/dash") };
Check(panelOptions.AllowsEmbed("http://127.0.0.1:3000/index.html", "GET"), "a panel URL alone opts its origin in");
Check(panelOptions.EmbedOrigins.Count == 1, "a panel URL adds exactly one origin");
Check(DesktopOptions.ParseEmbedOrigins("http://127.0.0.1:3000", "http://127.0.0.1:3000/dash").Count == 1, "a panel URL does not duplicate a listed origin");
Check(DesktopOptions.ParseEmbedOrigins(null, "https://127.0.0.1:3000/dash").Count == 0, "a non-http panel URL opts nothing in");
Check(DesktopOptions.ParseEmbedOrigins(null, "http://10.0.0.5:3000/dash").Count == 0, "a non-loopback panel URL opts nothing in");
Check(DesktopOptions.ParseEmbedOrigins(null, "nonsense").Count == 0, "an unparsable panel URL opts nothing in");
Check(DesktopControlPolicy.IsRoute(origin,"http://127.0.0.1:49152/workbench/desktop/command","/workbench/desktop/command","POST","POST"), "exact native command interception route");
Check(!DesktopControlPolicy.IsRoute(origin,"http://127.0.0.1:49153/workbench/desktop/command","/workbench/desktop/command","POST","POST"), "native control rejects another port");
Check(!DesktopControlPolicy.IsRoute(origin,"http://127.0.0.1:49152/workbench/desktop/command?extra=1","/workbench/desktop/command","POST","POST"), "native control rejects query aliases");
Check(DesktopControlPolicy.IsTrustedPage(origin,"http://127.0.0.1:49152/workbench/#taskId=test"), "only the main document is a trusted control surface");
Check(!DesktopControlPolicy.IsTrustedPage(origin,"http://127.0.0.1:49152/workbench/app.mjs"), "asset documents cannot call native control");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"commit\",\"parameters\":{}}"), "page cannot directly commit backend drafts");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"control_commit\",\"parameters\":{}}"), "page cannot directly commit a control draft");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"control\",\"parameters\":{\"requestId\":\"11111111-1111-1111-1111-111111111111\",\"digest\":\""+new string('a',64)+"\",\"feedback\":\"replacement\"}}"), "control confirmation cannot replace frozen terms");
Check(DesktopControlPolicy.Decode("{\"action\":\"control\",\"parameters\":{\"requestId\":\"11111111-1111-1111-1111-111111111111\",\"digest\":\""+new string('a',64)+"\"}}").Action=="control", "control uses native confirmation with frozen identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"control_requirements\",\"parameters\":{\"taskId\":\"task\",\"attemptId\":\"run\",\"revision\":\"r\",\"command\":\"unexpected\"}}"), "requirements query refuses arbitrary fields");
Check(DesktopControlPolicy.Decode("{\"action\":\"control_requirements\",\"parameters\":{\"taskId\":\"task\",\"attemptId\":\"run\",\"revision\":\"r\"}}").Action=="control_requirements", "requirements query binds current task identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recovery_show\",\"parameters\":{}}"), "recovery evidence requires an identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recovery_show\",\"parameters\":{\"identity\":\"op\",\"confirm\":true}}"), "recovery evidence refuses extra fields");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recovery_show\",\"parameters\":{\"identity\":\"bad\\nline\"}}"), "recovery evidence refuses control characters");
Check(DesktopControlPolicy.Decode("{\"action\":\"recovery_show\",\"parameters\":{\"identity\":\"desktop-send-1\"}}").Action=="recovery_show", "recovery evidence is a desktop read that carries only an identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"attention_verify\",\"parameters\":{}}"), "pending-item verification requires a task identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"attention_verify\",\"parameters\":{\"taskId\":\"task\",\"retry\":true}}"), "pending-item verification refuses extra fields and cannot retry");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"attention_verify\",\"parameters\":{\"taskId\":\"bad\\nline\"}}"), "pending-item verification refuses control characters");
Check(DesktopControlPolicy.Decode("{\"action\":\"attention_verify\",\"parameters\":{\"taskId\":\"desktop-task-1\"}}").Action=="attention_verify", "pending-item verification is a desktop read that carries only a task identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"i checked the executor window\",\"confirmation\":\"yes\"}}"), "a stop declaration needs the exact sentence the page showed");
Check(DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"i checked the executor window\",\"confirmation\":\"declare native stop task-1 run-1 rev-1\"}}").Action=="declare_native_stop", "a stop declaration carries only its identity and the typed sentence");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"i checked the executor window\",\"confirmation\":\"declare native stop task-1 run-1 rev-1\",\"release\":true}}"), "a stop declaration refuses extra fields");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"short\",\"confirmation\":\"declare native stop task-1 run-1 rev-1\"}}"), "a stop declaration refuses a thin statement");
        Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"i checked \\u0007 the executor window\",\"confirmation\":\"declare native stop task-1 run-1 rev-1\"}}"), "a stop statement refuses control characters");
        Check(DesktopControlPolicy.Decode("{\"action\":\"declare_native_stop\",\"parameters\":{\"taskId\":\"task-1\",\"attemptId\":\"run-1\",\"revision\":\"rev-1\",\"statement\":\"first line\\nsecond line\",\"confirmation\":\"declare native stop task-1 run-1 rev-1\"}}").Action=="declare_native_stop", "a statement may still run over two lines");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"cancel\",\"parameters\":{}}"), "page cannot cancel or accept tasks");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"catalog\",\"parameters\":{},\"command\":\"bad\"}"), "unknown native fields rejected");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"dispatch\",\"parameters\":{\"model\":\"different\"}}"), "dispatch body cannot replace reviewed terms");
Reject(()=>DesktopControlPolicy.Decode(new string('x',65537)), "native request has a byte bound");
Check(DesktopControlPolicy.Decode("{\"action\":\"catalog\",\"parameters\":{}}").Action=="catalog", "catalog action remains explicit");
Check(DesktopControlPolicy.Decode("{\"action\":\"catalog_refresh\",\"parameters\":{}}").Action=="catalog_refresh", "explicit refresh stays separate from a catalog read");
Check(DesktopControlPolicy.Decode("""{"action":"preflight","parameters":{"predictIsolation":true,"checks":[],"workspace":"C:/repo","sessionId":null,"catalogId":"cat","modelKey":"m","permittedMetadata":[],"allowedChanges":[]}}""").Action=="preflight", "isolation prediction can precede check entry");
Reject(()=>DesktopControlPolicy.Decode("""{"action":"preflight","parameters":{"predictIsolation":true,"isolationId":"existing"}}"""), "prediction cannot reuse a reservation");
Reject(()=>DesktopControlPolicy.Decode("""{"action":"preflight","parameters":{"predictIsolation":false,"confirmationId":"injected"}}"""), "preflight cannot carry an authorization");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"catalog_refresh\",\"parameters\":{\"model\":\"unexpected\"}}"), "refresh cannot select a model");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"catalog_refresh\",\"parameters\":{\"cdpPort\":9999}}"), "refresh cannot redirect the native connection");
Check(DesktopControlPolicy.SupportsWorktrees(JsonSerializer.SerializeToElement(new { worktrees = true })), "new host advertises worktree confirmations");
foreach (var frame in new[] { "{}", "{\"worktrees\":false}", "{\"worktrees\":\"true\"}" })
    Check(!DesktopControlPolicy.SupportsWorktrees(JsonDocument.Parse(frame).RootElement), "missing, disabled or invalid host capability stays read-only");
var previewId = new string('d', 64);
string WorktreeBody(object parameters, string action = "worktree") => JsonSerializer.Serialize(new { action, parameters });
var reference = new { taskId = "中文任务", action = "adopt", previewId };
foreach (var decision in new[] { "adopt", "discard", "cleanup", "chooseA", "chooseB", "discardBoth" })
    Check(DesktopControlPolicy.Decode(WorktreeBody(new { reference.taskId, action = decision, previewId })).Action == "worktree", "page can request a native confirmation for " + decision);
foreach (var method in new[] { "worktree_review", "worktree_commit" })
    Reject(() => DesktopControlPolicy.Decode(WorktreeBody(reference, method)), "page cannot invoke private method " + method);
foreach (var invalid in new object[] {
    new { reference.taskId, reference.action, previewId, confirmationId = Guid.NewGuid() },
    new { reference.taskId, reference.action, previewId, text = "unverified diff" },
    new { reference.taskId, reference.action, previewId, path = "another folder" },
    new { reference.taskId, action = "force", previewId },
    new { reference.taskId, action = "chooseA", previewId, groupId = Guid.NewGuid() },
    new { reference.taskId, action = "chooseB", previewId, choice = "A" },
    new { reference.taskId, action = "discardBoth", previewId, confirmationId = Guid.NewGuid() },
    new { reference.taskId, action = "chooseBoth", previewId },
    new { reference.taskId, reference.action },
    new { taskId = "task\n1", reference.action, previewId },
    new { taskId = " ", reference.action, previewId },
    new { reference.taskId, reference.action, previewId = new string('F', 64) },
    new { reference.taskId, reference.action, previewId = "short" } })
    Reject(() => DesktopControlPolicy.Decode(WorktreeBody(invalid)), "worktree command rejects unverified parameters");
Reject(() => DesktopControlPolicy.Decode(WorktreeBody(reference).Replace("\"adopt\"", "\"adopt\",\"action\":\"discard\"")), "duplicate decisions are refused");
var selection = new { workspace = @"C:\项目 1", catalogId = "cat-" + new string('a', 40), modelKey = new string('b', 64) };
var isolate = DesktopControlPolicy.Decode(WorktreeBody(selection, "isolate"));
Check(isolate.Action == "isolate", "only an explicit project and model selection can request an isolation dialog");
var rememberedSelection = new { selection.workspace, selection.catalogId, selection.modelKey, projectId = "project-" + new string('c',32) };
Check(DesktopControlPolicy.Decode(WorktreeBody(rememberedSelection,"isolate")).Parameters.GetProperty("projectId").GetString() == rememberedSelection.projectId, "registered project identity reaches isolation review");
Reject(() => DesktopControlPolicy.Decode(WorktreeBody(rememberedSelection with { projectId = "bad-id" }, "isolate")), "isolation rejects malformed project id");
foreach (var method in new[] { "isolate_review", "isolate_commit" })
    Reject(() => DesktopControlPolicy.Decode(WorktreeBody(selection, method)), "page cannot invoke private method " + method);
foreach (var invalid in new object[] {
    selection with { workspace = "relative" }, selection with { workspace = "C:/invalid\npath" },
    selection with { catalogId = " " }, selection with { modelKey = "" },
    new { selection.workspace, selection.catalogId },
    new { selection.workspace, selection.catalogId, selection.modelKey, sessionId = "existing" },
    new { selection.workspace, selection.catalogId, selection.modelKey, taskId = "already-used" },
    new { selection.workspace, selection.catalogId, selection.modelKey, confirmationId = Guid.NewGuid() } })
    Reject(() => DesktopControlPolicy.Decode(WorktreeBody(invalid, "isolate")), "isolation rejects missing selection, invalid path and injected fields");
var targetDirectory = new { realPath = @"C:\synthetic\wb-tree-test" };
var isolation = new { source = selection.workspace, @base = new string('c', 40) };
var isolatedSummary = DesktopDispatchConfirmation.WorkspaceSummary(JsonSerializer.SerializeToElement(new { workspace = targetDirectory, isolation }));
Check(isolatedSummary.Contains(isolation.source) && isolatedSummary.Contains(isolation.@base)
    && isolatedSummary.Contains(targetDirectory.realPath) && isolatedSummary.Contains("单独采纳"), "dispatch confirmation names the original project, full commit and isolated target");
Check(DesktopDispatchConfirmation.WorkspaceSummary(JsonSerializer.SerializeToElement(new { workspace = new { realPath = selection.workspace } }))
    == "项目\r\n" + selection.workspace, "direct dispatch retains its project label");
Reject(() => DesktopDispatchConfirmation.WorkspaceSummary(JsonSerializer.SerializeToElement(new { workspace = targetDirectory, isolation = isolation with { @base = "stale" } })),
    "invalid isolation metadata never turns into direct dispatch");
Check(DesktopControlPolicy.Decode("{\"action\":\"dispatch\",\"parameters\":{\"draftId\":\"11111111-1111-1111-1111-111111111111\",\"digest\":\""+new string('a',64)+"\"}}").Action=="dispatch", "page dispatch references an immutable draft only");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_catalog\",\"parameters\":{\"includeArchived\":true}}").Action=="productivity_catalog", "template catalog accepts an archived switch");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_catalog\",\"parameters\":{\"includeArchived\":\"yes\"}}"), "template catalog refuses a loose archived switch");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_notifications\",\"parameters\":{\"retry\":true}}"), "notification snapshot has no parameters and cannot retry");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_template_detail\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\"}}").Action=="productivity_template_detail", "template detail accepts a template identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_detail\",\"parameters\":{\"templateId\":\"../../etc/passwd\"}}"), "template detail cannot read a path");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_archive\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\",\"hard\":true}}"), "template archive refuses extra fields");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_template_save\",\"parameters\":{\"template\":{\"name\":\"draft\"}}}").Action=="productivity_template_save", "template save carries a body for native confirmation");
{
    const string templateId = "tmpl-1234abcd", workspace = @"C:\sample project";
    string Body(object parameters, string action = "productivity_template_load") => JsonSerializer.Serialize(new { action, parameters });
    Check(DesktopControlPolicy.Decode(Body(new { templateId, workspace })).Action == "productivity_template_load", "load a template into the original workspace");
    Check(DesktopControlPolicy.Decode(Body(new { templateId, workspace }, "preview")).Action == "preview", "preview accepts the saved template identity");
    foreach (var invalid in new object[] {
        new { templateId }, new { workspace }, new { templateId, workspace = "relative" },
        new { templateId, workspace = "C:\\secret\ncontrol" }, new { templateId = "tmpl-1234abcd\n", workspace },
        new { templateId, workspace, policy = new { maxAttempts = 10 } }, new { templateId, workspace, taskId = "old" },
        new { templateId, workspace, modelKey = "reuse" }, new { templateId, workspace, confirmationId = Guid.NewGuid() } })
        Reject(() => DesktopControlPolicy.Decode(Body(invalid)), "load refuses malformed paths or authority in " + JsonSerializer.Serialize(invalid));
    Reject(() => DesktopControlPolicy.Decode(Body(new { templateId = "../path" }, "preview")), "preview refuses path-shaped template ids");
    var template = new {
        name = "中文模板", kind = "manual",
        project = new {
            workspaceRoot = workspace, titleTemplate = "检查标题", objectiveTemplate = "检查项目文件",
            timeoutSeconds = 700, maxAttempts = 2,
            scope = new { allowedChanges = new[] { "src/**" }, permittedMetadata = new[] { "package.json" } },
            requiredChecks = new[] {
                new { kind = "command", definition = "{\"executable\":\"test.exe\"}" },
                new { kind = "semantic", definition = "人工核对结果" }
            },
        }
    };
    var summary = DesktopProductivityConfirmation.TemplateSummary(DesktopControlPolicy.Decode(Body(new { templateId, template }, "productivity_template_save")).Parameters);
    foreach (var field in new[] { templateId, "新版本", "中文模板", "检查标题", "检查项目文件", workspace, "src/**", "package.json", "700 秒", "2 轮", "审查时将真实执行", "test.exe", "人工核对结果" })
        Check(summary.Contains(field), "template save confirmation shows " + field);
    var fresh = DesktopProductivityConfirmation.TemplateSummary(JsonSerializer.SerializeToElement(new { template }));
    Check(fresh.Contains("新建模板") && !fresh.Contains(templateId), "new template confirmation has no existing identity");
}
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_save\",\"parameters\":{\"template\":{\"name\":\"draft\"},\"activate\":true}}"), "template save cannot ask for activation");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_save\",\"parameters\":{\"template\":\"not an object\"}}"), "template save needs an object body");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_save\",\"parameters\":{\"template\":{\"name\":\"draft\"},\"templateId\":\"tmpl-short\"}}"), "template save refuses a malformed identity");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_template_check\",\"parameters\":{\"template\":{\"name\":\"draft\"}}}").Action=="productivity_template_check", "the window may validate a template before it asks for a tick");
                Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_check\",\"parameters\":{\"template\":{\"name\":\"draft\"},\"directory\":\"C:\\\\tmp\"}}"), "a template check cannot carry an extra parameter");
            Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_template_archive_check\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\"}}").Action=="productivity_template_archive_check", "the window may validate an archive before it asks for a tick");
            Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_archive_check\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\",\"force\":true}}"), "an archive check cannot carry an extra parameter");
                Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_template_instantiate\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\",\"workspaceId\":\"project\"}}").Action=="productivity_template_instantiate", "template instantiation carries a template and a workspace only");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_instantiate\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\"}}"), "template instantiation needs a workspace");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_instantiate\",\"parameters\":{\"templateId\":\"tmpl-1234abcd\",\"workspaceId\":\"project\",\"maxTimeoutSeconds\":86400}}"), "a template cannot raise its own budget from the page");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_template_instantiate\",\"parameters\":{\"templateId\":\"../../etc/passwd\",\"workspaceId\":\"project\"}}"), "template instantiation cannot read a path");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_export_preview\",\"parameters\":{\"taskId\":\"task-1\"}}").Action=="productivity_export_preview", "export preview binds a task identity");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_export_preview\",\"parameters\":{\"taskId\":\"bad\\nline\"}}"), "export preview refuses control characters");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_export_save\",\"parameters\":{\"taskId\":\"task-1\",\"digest\":\""+new string('b',64)+"\"}}").Action=="productivity_export_save", "export save requires the preview digest");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_export_save\",\"parameters\":{\"taskId\":\"task-1\",\"digest\":\"short\"}}"), "export save refuses a short digest");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_export_save\",\"parameters\":{\"taskId\":\"task-1\",\"digest\":\""+new string('b',64)+"\",\"path\":\"C:\\\\Windows\"}}"), "export save takes a folder, never a file path");
            Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_export_check\",\"parameters\":{\"taskId\":\"task-1\",\"digest\":\""+new string('b',64)+"\"}}").Action=="productivity_export_check", "the window may check an export fingerprint before it asks for a tick");
            Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_export_check\",\"parameters\":{\"taskId\":\"task-1\",\"digest\":\""+new string('b',64)+"\",\"directory\":\"C:\\\\tmp\"}}"), "an export check never carries a folder");
Check(DesktopControlPolicy.Decode("{\"action\":\"productivity_notification_config\",\"parameters\":{\"config\":{\"enabled\":false}}}").Action=="productivity_notification_config", "notification switches are explicit fields");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"productivity_notification_config\",\"parameters\":{\"config\":\"off\"}}"), "notification switches need an object");
Check(DesktopControlPolicy.Decode("{\"action\":\"recommend\",\"parameters\":{\"intent\":{\"title\":\"t\"},\"constraints\":{\"freeOnly\":true},\"resources\":[{\"sourceId\":\"s\"}],\"previous\":{\"digest\":\"d\"},\"statistics\":{}}}").Action=="recommend", "a recommendation reads the catalog with a bounded request shape");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recommend\",\"parameters\":{\"constraints\":{}}}"), "a recommendation needs an intent");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recommend\",\"parameters\":{\"intent\":{\"title\":\"t\"},\"selection\":{}}}"), "a recommendation refuses fields outside intent, constraints, statistics, resources and previous");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recommend\",\"parameters\":{\"intent\":{\"title\":\"t\"},\"resources\":{}}}"), "recommendation resources must be a list");
Reject(()=>DesktopControlPolicy.Decode("{\"action\":\"recommend\",\"parameters\":{\"intent\":\"dispatch now\"}}"), "a recommendation intent must be an object");
var start = DesktopCommandChannel.StartInfo(Environment.GetEnvironmentVariable("WORKBUDDY_NODE_BIN") ?? "node", Environment.CurrentDirectory);
start.ArgumentList.Add("--input-type=module"); start.ArgumentList.Add("-e");
start.ArgumentList.Add("import readline from 'node:readline';const r=readline.createInterface({input:process.stdin});for await(const l of r){const m=JSON.parse(l);console.log(JSON.stringify({event:'desktop_command_result',id:m.id,ok:true,value:{message:'未知费率，可能计费',echo:m.parameters.text}}));}");
using (var child = System.Diagnostics.Process.Start(start)!)
{
    using var channel = new DesktopCommandChannel(child);
    var reply = await channel.CallAsync("synthetic", System.Text.Json.JsonSerializer.SerializeToElement(new { text = "项目路径与范围" }));
    Check(reply.GetProperty("message").GetString() == "未知费率，可能计费" && reply.GetProperty("echo").GetString() == "项目路径与范围", "private child channel preserves UTF-8 Chinese in both directions");
    child.StandardInput.Close();
    await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
}
// --- Startup stages, bounds and host ownership ----------------------------------------------
// These doubles exercise the stage machine without a desktop session: no WebView2 environment is
// created, no host process is started, and no profile is touched.
var syntheticNow = 0L;
var episode = new StartupProgress(() => syntheticNow);
Check(episode.TryBegin(), "the first startup episode is claimed");
Check(!episode.TryBegin(), "a retry pressed during an episode starts nothing");
Check(episode.Outcome == StartupOutcome.Starting, "a claimed episode reports starting, not ready");
episode.End();
Check(episode.TryBegin(), "an episode can be claimed again after it ends");
StartupStep.Run(episode, "runtime", () => syntheticNow += 17);
StartupStep.Run(episode, "host", () => syntheticNow += 1000);
StartupStep.Run(episode, "profile", () => syntheticNow += 40);
var hangs = new TaskCompletionSource<object?>();
var expired = (StartupStepTimeoutException?)null;
var lifetime = new CancellationTokenSource();
try { await StartupStep.RunAsync(episode, "host_ready", 50, _ => hangs.Task, lifetime.Token); }
catch (StartupStepTimeoutException error) { expired = error; }
Check(expired is { BoundMs: 50 } && expired.Stage == "host_ready", "an expired bound names the stage and its budget");
Check(episode.Outcome == StartupOutcome.TimedOut, "an expired bound is a timeout, not a cancellation");
Check(episode.FailureCode == "timeout:host_ready", "the timeout keeps its stage in the failure code");
Check(episode.Stage == "host_ready", "the stage that hung stays current instead of advancing");
Check(!episode.FailureCode!.Contains("cancel", StringComparison.OrdinalIgnoreCase), "a timeout is not reported as cancelled");
Check(episode.FailureCode != "stopped" && !episode.FailureDetail!.Contains("stopped"), "a timeout is not reported as stopped");
Check(episode.Transitions.Select(item => item.Stage).SequenceEqual(["runtime", "host", "profile", "host_ready"]), "stages keep their entered order");
Check(episode.Transitions[1].ElapsedMs == 17 && episode.Transitions[2].ElapsedMs == 1017 && episode.Transitions[3].ElapsedMs == 1057, "each stage records when it was entered");
Check(episode.Transitions[3].BoundMs == 50, "the step that hung carries its own bound");

var waiting = new StartupProgress(() => syntheticNow);
syntheticNow = 0;
waiting.TryBegin();
waiting.Enter("webview");
waiting.Await("webview_environment", StartupProgress.WebViewEnvironmentBudgetMs);
syntheticNow += 33_000;
var pending = System.Text.Json.JsonSerializer.Serialize(waiting.Describe());
Check(pending.Contains("\"awaitingStage\":\"webview_environment\"", StringComparison.Ordinal), "a status read during a hang names the awaited stage");
Check(pending.Contains("\"awaitingMs\":33000", StringComparison.Ordinal), "the reported wait keeps growing while the step hangs");
Check(pending.Contains("\"awaitingBoundedMs\":30000", StringComparison.Ordinal), "the bound is reported beside the wait");
Check(pending.Contains("\"outcome\":\"starting\"", StringComparison.Ordinal), "a pending step is not reported as failed or stopped");
Check(StartupProgress.WebViewEnvironmentBudgetMs == 30_000 && StartupProgress.ControllerBudgetMs == 30_000, "the environment and the controller have separate, explicit bounds");

var selfCancelled = new StartupProgress();
selfCancelled.TryBegin();
var openWindow = new CancellationTokenSource();
var interrupted = (StartupStepTimeoutException?)null;
try { await StartupStep.RunAsync(selfCancelled, "controller", 5_000, _ => Task.FromException<int>(new OperationCanceledException("synthetic self cancel")), openWindow.Token); }
catch (StartupStepTimeoutException error) { interrupted = error; }
Check(interrupted?.Stage == "controller", "a step cancelling itself is recorded against its stage");
Check(selfCancelled.Outcome == StartupOutcome.Interrupted, "a self-cancelled step is an interruption, not the operator stopping the shell");
Check(selfCancelled.FailureCode == "interrupted:controller" && selfCancelled.FailureCode != "timeout:controller", "an interruption is distinct from an expired bound");
Check(!selfCancelled.FailureCode!.Contains("stopped", StringComparison.OrdinalIgnoreCase), "an interruption is not reported as stopped");

var closedWindow = new StartupProgress();
closedWindow.TryBegin();
var shut = new CancellationTokenSource(); shut.Cancel();
var closedByOperator = false;
try { await StartupStep.RunAsync(closedWindow, "controller", 5_000, Park, shut.Token); }
catch (OperationCanceledException) { closedByOperator = true; }
Check(closedByOperator && closedWindow.Outcome == StartupOutcome.Closed, "closing the window is recorded as closed");
Check(closedWindow.FailureCode is null, "a closed window is not given a failure code");
Check(System.Text.Json.JsonSerializer.Serialize(closedWindow.Describe()).Contains("\"outcome\":\"closed\"", StringComparison.Ordinal), "the snapshot reports the closed outcome");

var finished = new StartupProgress();
finished.TryBegin(); finished.Ready(); finished.End();
Check(finished.Outcome == StartupOutcome.Ready, "finishing an episode does not erase a ready outcome");
var retried = new StartupProgress();
retried.TryBegin(); retried.TimeOut("navigate", StartupProgress.NavigationBudgetMs, "synthetic"); retried.End();
Check(retried.TryBegin() && retried.FailureCode is null && retried.Transitions.Count == 0, "a retry clears the previous episode's failure");

var owned = new OwnedHost<SyntheticHost>();
var first = new SyntheticHost(); var second = new SyntheticHost();
owned.Adopt(first); owned.Adopt(second);
Check(owned.Owns(second) && !owned.Owns(first), "only the newest host is owned by the window");
Check(owned.ReleaseIfOwned(first) is null, "a stale episode cannot release the current host");
var released = owned.ReleaseIfOwned(second);
Check(ReferenceEquals(released, second) && owned.Current is null, "the owning episode releases its own host once");

// The preview package ships without node_modules: the shell must name the directory and the
// recovery command, and an empty or linked directory must never count as installed.
var dependencyRoot = Path.Combine(AppContext.BaseDirectory, "dependency-fixture-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(Path.Combine(dependencyRoot, "gateway", "node_modules"));
File.WriteAllText(Path.Combine(dependencyRoot, "gateway", "package.json"), "{\"dependencies\":{\"zod\":\"^3\",\"@scope/pkg\":\"^1\"}}");
var emptyModules = GatewayDependencies.Inspect(Path.Combine(dependencyRoot, "gateway"));
Check(!emptyModules.Installed, "an empty node_modules directory is not installed dependencies");
Check(emptyModules.Missing.Count == 2, "every declared dependency is checked, including scoped names");
Check(emptyModules.OperatorMessage.Contains(Path.Combine(dependencyRoot, "gateway", "node_modules")), "the failure names the dependency directory");
Check(emptyModules.OperatorMessage.Contains("scripts/bootstrap.mjs --install-root") && emptyModules.OperatorMessage.Contains("npm ci --omit=dev"), "the failure names both recovery entries");
Check(emptyModules.OperatorMessage.Contains("--apply"), "the bootstrap entry carries --apply, without which the bootstrap only plans and exits 0");
Check(emptyModules.OperatorMessage.Contains(GatewayDependencies.PreviewGuideFileName), "the failure points at the preview guide");
Directory.CreateDirectory(Path.Combine(dependencyRoot, "gateway", "node_modules", "zod"));
var partial = GatewayDependencies.Inspect(Path.Combine(dependencyRoot, "gateway"));
Check(!partial.Installed && partial.Missing.Contains("zod"), "a dependency without package.json is still missing");
File.WriteAllText(Path.Combine(dependencyRoot, "gateway", "node_modules", "zod", "package.json"), "{}");
Directory.CreateDirectory(Path.Combine(dependencyRoot, "gateway", "node_modules", "@scope"));
File.WriteAllText(Path.Combine(dependencyRoot, "gateway", "node_modules", "@scope", "pkg"), "not a package");
Check(!GatewayDependencies.Inspect(Path.Combine(dependencyRoot, "gateway")).Installed, "a file where a package belongs is not installed");
Directory.Delete(Path.Combine(dependencyRoot, "gateway", "node_modules", "@scope"), true);
Directory.CreateDirectory(Path.Combine(dependencyRoot, "gateway", "node_modules", "@scope", "pkg"));
File.WriteAllText(Path.Combine(dependencyRoot, "gateway", "node_modules", "@scope", "pkg", "package.json"), "{}");
Check(GatewayDependencies.Inspect(Path.Combine(dependencyRoot, "gateway")).Installed, "a complete dependency tree is installed");
var linkedGateway = Path.Combine(dependencyRoot, "linked", "gateway");
Directory.CreateDirectory(linkedGateway);
File.WriteAllText(Path.Combine(linkedGateway, "package.json"), "{\"dependencies\":{\"zod\":\"^3\"}}");
var sharedModules = Path.Combine(dependencyRoot, "shared-modules");
Directory.CreateDirectory(Path.Combine(sharedModules, "zod"));
File.WriteAllText(Path.Combine(sharedModules, "zod", "package.json"), "{}");
var linkCreated = true;
try { Directory.CreateSymbolicLink(Path.Combine(linkedGateway, "node_modules"), sharedModules); }
catch (Exception) { linkCreated = false; }
if (linkCreated)
{
    var linked = GatewayDependencies.Inspect(linkedGateway);
    Check(!linked.Installed && linked.Problem is not null, "a linked node_modules is refused, not read through");
}
else Check(true, "a linked node_modules probe needs symlink permission and was skipped");
var incompleteGateway = Path.Combine(dependencyRoot, "incomplete", "gateway");
Directory.CreateDirectory(incompleteGateway);
var incomplete = GatewayDependencies.Inspect(incompleteGateway);
Check(!incomplete.Installed && incomplete.Problem is not null, "a gateway without package.json is reported as incomplete");
Directory.Delete(dependencyRoot, true);

// P02: a confirmation belongs to the window that showed it, and the record says what the person did.
// The audit root lives under the test output directory: a confined runner may refuse %TEMP%.
var profileRoot = Path.Combine(AppContext.BaseDirectory, ".wb-confirmation-" + Guid.NewGuid().ToString("N")[..8]);
Environment.SetEnvironmentVariable("WORKBUDDY_WORKBENCH_PROFILE_ROOT", profileRoot);
try
{
    var scoped = DesktopOptions.Parse(Args());
    var controller = new ConfirmationController(scoped);
    Check(controller.AuditPath == Path.Combine(profileRoot, scoped.InstanceKey, "confirmations.jsonl"), "the confirmation record sits beside the window profile");
    var reply = System.Text.Json.JsonDocument.Parse("{\"taskId\":\"desktop-1\",\"revision\":2,\"digest\":\"" + new string('a', 64) + "\",\"confirmationId\":\"3f2504e0-4f89-41d3-9a0c-0305e82c3301\"}").RootElement;
    var ticket = ConfirmationTicket.Read("dispatch", reply, "dispatch");
    Check(ticket.Revision == "2" && ticket.TaskId == "desktop-1", "the ticket keeps the identity it was shown for");
    Reject(() => ConfirmationTicket.Read("dispatch", System.Text.Json.JsonDocument.Parse("{\"taskId\":\"t\"}").RootElement, "dispatch"), "a reply without a confirmation identity stops the action");
    Check(!controller.Ask(null!, ticket, _ => new DialogAnswer(true, false, false, false, false, "Confirmed")).Confirmed, "a pressed button with the box off authorizes nothing");
    Check(!controller.Ask(null!, ticket, _ => new DialogAnswer(false, false, true, false, true, "UserClosing")).Confirmed, "closing the window authorizes nothing");
    var on = controller.Ask(null!, ticket, _ => new DialogAnswer(true, false, true, false, true, "Confirmed"));
    Check(on.Confirmed && !on.ConsentInitial && on.ConsentFinal && on.ConfirmEnabledFinal, "only a checked box at close confirms");
    DesktopCommandError? busy = null;
    _ = controller.Ask(null!, ticket, _ =>
    {
        try { controller.Ask(null!, ticket, _ => new DialogAnswer(false, false, false, false, false, "none")); }
        catch (DesktopCommandError error) { busy = error; }
        return new DialogAnswer(false, false, false, false, false, "none");
    });
    Check(busy?.Code == "CONFIRMATION_BUSY", "a second confirmation cannot open on top of the first");
    var audit = File.ReadAllLines(controller.AuditPath);
    Check(audit.Length == 8 && audit.Count(line => line.Contains("\"event\":\"shown\"")) == 4, "every window shown leaves the state it ended in");
    Check(audit.All(line => line.Contains("\"schema\":\"desktop-confirmation/1\"")), "record lines declare their schema");
    Check(audit.Count(line => line.Contains("\"event\":\"committed\"")) == 1, "only the confirmed window records a commit");
    var recorded = audit.Single(line => line.Contains("\"event\":\"committed\""));
    Check(recorded.Contains("\"confirmationId\":\"3f2504e0-4f89-41d3-9a0c-0305e82c3301\"") && recorded.Contains("\"consent\":{\"initial\":false,\"final\":true}"), "the record names the identity and the checkbox states");
    Check(recorded.Contains("\"authority\":\"service\""), "a gateway-issued identity is recorded as the service's");

    // P02: the two local writes are confirmed by the window itself. They get an audit line too, and
    // that line says the identity came from the window, never from the gateway.
    var localParameters = System.Text.Json.JsonDocument.Parse("{\"taskId\":\"template-1\",\"template\":{\"name\":\"draft\"}}").RootElement;
    var local = ConfirmationTicket.Local("productivity_template_save", localParameters, "template");
    Check(local.Authority == "window" && local.ConfirmationId.StartsWith("window-") && local.TaskId == "template-1", "a window-minted ticket says where it came from and keeps the task it names");
    Check(local.Digest.Length == 64 && local.Digest != new string('0', 64), "the window ticket still pins the parameters it showed");
    var before = File.ReadAllLines(controller.AuditPath).Length;
    var localOutcome = controller.Ask(null!, local, _ => new DialogAnswer(true, false, true, false, true, "Confirmed"));
    var after = File.ReadAllLines(controller.AuditPath);
    Check(localOutcome.Confirmed && after.Length == before + 2, "a window-minted confirmation leaves a shown line and its ending");
    Check(after.Last().Contains("\"authority\":\"window\"") && after.Last().Contains("\"event\":\"committed\""), "the local row says the window minted the identity and that it was committed");

    foreach (var action in new[] { "dispatch", "control" })
    {
        var now = new DateTimeOffset(2026, 10, 1, 1, 0, 0, TimeSpan.Zero);
        var expires = now.AddSeconds(17);
        string At(DateTimeOffset time) => time.UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);
        var clock = new DraftClock(now);
        var shown = 0;
        ConfirmationOutcome AskDraft(string? deadline, string? nested = null, Action? during = null, string closedBy = "Confirmed")
        {
            var review = JsonSerializer.SerializeToElement(new
            {
                confirmationId = Guid.NewGuid().ToString("D"), digest = ticket.Digest, expiresAt = deadline,
                draft = action == "control" ? new { expiresAt = nested ?? deadline } : null,
            });
            return DesktopDraftConfirmation.Ask(null!, controller, action, review, (identity, expiresAt) =>
            {
                shown++;
                Check(expiresAt == expires && identity.Action == action
                    && DesktopDraftConfirmation.Heading(expiresAt).Contains(expires.ToLocalTime().ToString("HH:mm:ss")),
                    action + " shows the gateway deadline including time used before opening");
                during?.Invoke();
                return new DialogAnswer(closedBy != "UserClosing", false, true, false, true, closedBy);
            }, clock);
        }
        void RefuseDraft(Action ask, string code)
        {
            try { ask(); }
            catch (DesktopCommandError error) when (error.Code == code)
            {
                Check(code != "DRAFT_EXPIRED" || error.Message.Contains("过期"), action + " stops before commit with " + code);
                return;
            }
            throw new Exception("Expected draft refusal " + code);
        }
        RefuseDraft(() => AskDraft(null), "DRAFT_CHANGED");
        RefuseDraft(() => AskDraft("invalidZ"), "DRAFT_CHANGED");
        RefuseDraft(() => AskDraft(At(expires).TrimEnd('Z')), "DRAFT_CHANGED");
        RefuseDraft(() => AskDraft(At(now.AddMinutes(6))), "DRAFT_CHANGED");
        RefuseDraft(() => AskDraft(At(now)), "DRAFT_EXPIRED");
        if (action == "control") RefuseDraft(() => AskDraft(At(expires), At(now)), "DRAFT_CHANGED");
        Check(shown == 0, action + " never shows an invalid or expired agreement");
        Check(AskDraft(At(expires)).Confirmed, action + " allows a timely, checked confirmation");
        RefuseDraft(() => AskDraft(At(expires), closedBy: "UserClosing"), "CONFIRMATION_CANCELLED");
        RefuseDraft(() => AskDraft(At(expires), closedBy: "Expired"), "DRAFT_EXPIRED");
        // The wall clock reaches the deadline, or the elapsed time does while
        // the wall clock was moved back. Neither can authorize a queued click.
        foreach (var wallTime in new[] { now, expires })
        {
            clock = new DraftClock(now);
            RefuseDraft(() => AskDraft(At(expires), during: () =>
            {
                clock.Utc = wallTime;
                if (wallTime == now) clock.Elapsed = expires - now;
            }), "DRAFT_EXPIRED");
            var entry = File.ReadLines(controller.AuditPath).Last();
            Check(entry.Contains("\"event\":\"cancelled\"") && entry.Contains("\"closedBy\":\"Expired\""),
                action + " late click is recorded as expired, never committed");
        }
    }

    // Exercise the real native text control on a private STA, without opening
    // a window, dispatching work, or writing the reviewed content to a log.
    var summary = "完整文件清单\r\n+<b>fixture-only</b>\n+" + new string('x', 256 * 1024) + "\n+最后一行";
    Exception? textFailure = null;
    var sta = new Thread(() =>
    {
        try
        {
            using var control = ConfirmationDialogs.ReviewText(summary);
            Check(control.IsHandleCreated && control.ReadOnly && !control.DetectUrls && !control.WordWrap &&
                control.Text.ReplaceLineEndings("\n") == summary.ReplaceLineEndings("\n"), "native patch text preserves long UTF-8 lines as plain text");
            using var dialog = new Form { ShowInTaskbar = false, Opacity = 0 };
            using var box = new CheckBox();
            using var confirm = new Button { Enabled = false };
            using var cancel = new Button();
            dialog.Controls.AddRange([box, confirm, cancel]);
            dialog.Shown += (_, _) => { box.Checked = true; confirm.Enabled = true; };
            var expired = ConfirmationDialogs.Answer(dialog, null!, box, confirm, cancel, DateTimeOffset.UtcNow.AddMilliseconds(450));
            Check(expired.ClosedBy == "Expired" && !expired.Confirmed && !expired.ConfirmEnabledFinal && !box.Enabled && !confirm.Enabled,
                "a checked but unattended native confirmation closes without authorizing anything");
            using var stale = new Form { ShowInTaskbar = false, Opacity = 0 };
            var opened = false;
            stale.Shown += (_, _) => opened = true;
            var staleAnswer = ConfirmationDialogs.Answer(stale, null!, box, confirm, cancel, DateTimeOffset.UtcNow.AddSeconds(-1));
            Check(!opened && staleAnswer.ClosedBy == "Expired" && !staleAnswer.Confirmed,
                "rendering that outlasts the draft cannot show a clickable window");
            // Delay the Shown callback across the deadline. It trips the
            // checkbox expiry handler synchronously, then reenables the button
            // before the modal loop can run its next timer tick.
            using var lateDialog = new Form { ShowInTaskbar = false, Opacity = 0 };
            using var lateConsent = new CheckBox();
            using var lateConfirm = new Button { Enabled = false };
            using var lateCancel = new Button();
            lateDialog.Controls.AddRange([lateConsent, lateConfirm, lateCancel]);
            lateDialog.Shown += (_, _) =>
            {
                Thread.Sleep(300);
                lateConsent.Checked = true;
                lateConfirm.Enabled = true;
                lateDialog.DialogResult = DialogResult.OK;
            };
            var lateResult = ConfirmationDialogs.Answer(lateDialog, null!, lateConsent, lateConfirm, lateCancel, DateTimeOffset.UtcNow.AddMilliseconds(200));
            Check(lateResult.ClosedBy == "Expired" && !lateResult.Confirmed && !lateResult.ConfirmEnabledFinal
                && !lateConsent.Enabled && !lateConfirm.Enabled, "late callback cannot re-enable a timed out confirmation");
        }
        catch (Exception error) { textFailure = error; }
    });
    sta.SetApartmentState(ApartmentState.STA);
    sta.Start();
    if (!sta.Join(TimeSpan.FromSeconds(30))) throw new TimeoutException("Text control did not respond.");
    if (textFailure is not null) throw textFailure;

    string Issued(int secondsAgo) => DateTimeOffset.UtcNow.AddSeconds(-secondsAgo).ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);
    var identity = new {
        action = "worktree", confirmationId = Guid.NewGuid().ToString("D"), subject = "adopt:" + reference.taskId,
        reference.taskId, revision = previewId, digest = new string('e', 64), issuedAt = Issued(0), consumedAt = (string?)null,
    };
    var trace = new List<string>();
    async Task Decision(bool consent, bool connected = true, bool replaced = false, string? revision = null, string? issuedAt = null,
        bool lateClick = false, string decision = "adopt", bool pendingReceipt = false, bool wrongChoice = false)
    {
        trace.Clear();
        var fields = DesktopControlPolicy.Decode(WorktreeBody(new { reference.taskId, action = decision, previewId }));
        var choice = decision switch { "chooseA" => "A", "chooseB" => "B", "discardBoth" => "discard", _ => null };
        Task<JsonElement> Send(string method, JsonElement body)
        {
            trace.Add(method);
            if (method == "worktree_review")
                return Task.FromResult(JsonSerializer.SerializeToElement(new { confirmation = identity with {
                    subject = decision + ":" + reference.taskId, revision = revision ?? identity.revision, issuedAt = issuedAt ?? identity.issuedAt }, text = summary }));
            Check(method == "worktree_commit" && body.EnumerateObject().Count() == 4
                && body.GetProperty("taskId").GetString() == reference.taskId && body.GetProperty("action").GetString() == decision
                && body.GetProperty("previewId").GetString() == previewId && body.GetProperty("confirmationId").GetString() == identity.confirmationId,
                "commit echoes the selected decision, preview and service ticket only");
            if (choice is not null)
                return Task.FromResult(JsonSerializer.SerializeToElement(new { reference.taskId, stage = pendingReceipt ? "pending" : "decided",
                    choice = wrongChoice ? "B" : choice, privateRecord = "fixture-only" }));
            return Task.FromResult(JsonSerializer.SerializeToElement(new { accepted = true }));
        }
        var result = await DesktopWorktreeConfirmation.RunAsync(fields, Send, () => connected,
            (verified, text, expiresAt) => controller.Ask(null!, verified, _ =>
            {
                trace.Add("asked");
                Check(text == summary && verified.WindowKind == "worktree_" + decision, "the native window receives the entire service review");
                Check(expiresAt == DateTimeOffset.Parse(issuedAt ?? identity.issuedAt, System.Globalization.CultureInfo.InvariantCulture).AddSeconds(300),
                    "the window expires exactly five minutes from service issuance");
                if (lateClick) Thread.Sleep(expiresAt - DateTimeOffset.UtcNow + TimeSpan.FromMilliseconds(100));
                if (replaced) connected = false;
                return new DialogAnswer(consent, false, consent, false, consent, consent ? "Confirmed" : "UserClosing");
            }));
        if (choice is null) Check(result.EnumerateObject().Count() == 1 && result.GetProperty("accepted").GetBoolean(), "only the receipt returns to the page");
        else Check(result.EnumerateObject().Count() == 3 && result.GetProperty("taskId").GetString() == reference.taskId &&
            result.GetProperty("stage").GetString() == "decided" && result.GetProperty("choice").GetString() == choice,
            "only the matching final choice returns to the page");
    }
    async Task StopBeforeCommit(Task operation, string code, params string[] expected)
    {
        try { await operation; throw new Exception("Unexpected worktree commit."); }
        catch (DesktopCommandError error) { Check(error.Code == code && trace.SequenceEqual(expected), code + " prevents committing"); }
    }
    await StopBeforeCommit(Decision(true, connected: false), "WORKTREE_UNAVAILABLE");
    await StopBeforeCommit(Decision(true, revision: new string('f', 64)), "WORKTREE_STALE", "worktree_review");
    foreach (var invalidTime in new[] { "", "invalid", Issued(-60), Issued(300) })
        await StopBeforeCommit(Decision(true, issuedAt: invalidTime), "WORKTREE_STALE", "worktree_review");
    await StopBeforeCommit(Decision(true, issuedAt: Issued(298), lateClick: true), "WORKTREE_STALE", "worktree_review", "asked");
    await StopBeforeCommit(Decision(false), "CONFIRMATION_CANCELLED", "worktree_review", "asked");
    await StopBeforeCommit(Decision(true, replaced: true), "WORKTREE_UNAVAILABLE", "worktree_review", "asked");
    await Decision(true);
    Check(trace.SequenceEqual(["worktree_review", "asked", "worktree_commit"]), "one commit follows an explicit confirmation");
    foreach (var decision in new[] { "chooseA", "chooseB", "discardBoth" })
    {
        await StopBeforeCommit(Decision(false, decision: decision), "CONFIRMATION_CANCELLED", "worktree_review", "asked");
        await Decision(true, decision: decision);
        Check(trace.SequenceEqual(["worktree_review", "asked", "worktree_commit"]), "group choices require native consent");
    }
    await StopBeforeCommit(Decision(true, decision: "chooseA", pendingReceipt: true), "COMPARISON_PENDING", "worktree_review", "asked", "worktree_commit");
    await StopBeforeCommit(Decision(true, decision: "chooseA", wrongChoice: true), "COMPARISON_PENDING", "worktree_review", "asked", "worktree_commit");
    var worktreeAudit = File.ReadAllText(controller.AuditPath);
    Check(worktreeAudit.Contains("worktree_adopt") && !worktreeAudit.Contains("fixture-only") && !worktreeAudit.Contains(new string('x', 80)),
        "worktree audit contains the choice and identity without review text");

    async Task Prepare(bool consent, bool connected = true, bool switched = false, bool stale = false, bool mismatched = false, int age = 0)
    {
        trace.Clear();
        const string statement = "isolation-fixture-only · 仅创建隔离目录和 DSH 空会话，尚未派工。";
        var issued = identity with {
            action = "isolate", confirmationId = Guid.NewGuid().ToString("D"), taskId = "desktop-new", issuedAt = Issued(age),
            subject = mismatched ? "another-task" : "desktop-new", revision = stale ? "previous-catalog" : selection.catalogId,
        };
        Task<JsonElement> Send(string method, JsonElement body)
        {
            trace.Add(method);
            if (method == "isolate_review")
            {
                Check(JsonElement.DeepEquals(body, isolate.Parameters), "review receives exactly the selected model and project");
                return Task.FromResult(JsonSerializer.SerializeToElement(new { confirmation = issued, text = statement }));
            }
            Check(method == "isolate_commit" && body.EnumerateObject().Count() == 1 &&
                body.GetProperty("confirmationId").GetString() == issued.confirmationId, "creation commits with the issued ticket alone");
            return Task.FromResult(JsonSerializer.SerializeToElement(new { issued.taskId, workspace = targetDirectory.realPath }));
        }
        var result = await DesktopWorktreeConfirmation.RunAsync(isolate, Send, () => connected,
            (verified, text, expiresAt) => controller.Ask(null!, verified, _ =>
            {
                trace.Add("asked");
                Check(verified.WindowKind == "isolate" && verified.TaskId == issued.taskId && text == statement,
                    "creation has its own native consent and complete server text");
                Check(expiresAt == DateTimeOffset.Parse(issued.issuedAt, System.Globalization.CultureInfo.InvariantCulture).AddSeconds(300),
                    "creation also uses the service deadline");
                if (switched) connected = false;
                return new DialogAnswer(consent, false, consent, false, consent, consent ? "Confirmed" : "UserClosing");
            }));
        Check(result.GetProperty("taskId").GetString() == issued.taskId && !result.TryGetProperty("confirmationId", out _),
            "only the created directory receipt reaches the composer");
    }
    await StopBeforeCommit(Prepare(true, connected: false), "WORKTREE_UNAVAILABLE");
    await StopBeforeCommit(Prepare(true, stale: true), "WORKTREE_STALE", "isolate_review");
    await StopBeforeCommit(Prepare(true, mismatched: true), "WORKTREE_STALE", "isolate_review");
    await StopBeforeCommit(Prepare(true, age: 300), "WORKTREE_STALE", "isolate_review");
    await StopBeforeCommit(Prepare(false), "CONFIRMATION_CANCELLED", "isolate_review", "asked");
    await StopBeforeCommit(Prepare(true, switched: true), "WORKTREE_UNAVAILABLE", "isolate_review", "asked");
    await Prepare(true);
    Check(trace.SequenceEqual(["isolate_review", "asked", "isolate_commit"]), "creating an isolated directory never dispatches");
    var isolatedAudit = File.ReadAllText(controller.AuditPath);
    Check(isolatedAudit.Contains("\"action\":\"isolate\"") && !isolatedAudit.Contains("isolation-fixture-only")
        && !isolatedAudit.Contains(selection.modelKey), "creation audit excludes confirmation text and catalog selection");
    await ReworkPermissionTests.RunAsync(controller, Check);
    await MemoryTests.RunAsync(controller, Check);
    await StagePlanTests.RunAsync(controller, Check);
    await WorkflowTests.RunAsync(controller, Check);
    await FeedbackTests.RunAsync(controller, Check);
}
finally
{
    Environment.SetEnvironmentVariable("WORKBUDDY_WORKBENCH_PROFILE_ROOT", null);
    try { Directory.Delete(profileRoot, true); } catch { }
}

Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(new { passed, failed = 0 }));

static async Task<int> Park(CancellationToken token) { await Task.Delay(Timeout.Infinite, token); return 1; }

internal sealed class SyntheticHost : IDisposable
{
    public void Dispose() { }
}

internal sealed class DraftClock(DateTimeOffset now) : TimeProvider
{
    public DateTimeOffset Utc { get; set; } = now;
    public TimeSpan Elapsed { get; set; }
    public override DateTimeOffset GetUtcNow() => Utc;
    public override long GetTimestamp() => Elapsed.Ticks;
    public override long TimestampFrequency => TimeSpan.TicksPerSecond;
}
