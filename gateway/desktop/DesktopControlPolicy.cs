using System.Text;
using System.Text.Json;

namespace WorkBuddy.Workbench;

internal sealed record DesktopWebCommand(string Action, JsonElement Parameters);
internal static class DesktopControlPolicy
{
    public const int MaximumBodyBytes = 65536;
    // The child resolves the installation's .env. Older hosts and hosts with
    // desktop writes disabled do not advertise this confirmation protocol.
    public static bool SupportsWorktrees(JsonElement ready)
        => ready.TryGetProperty("worktrees", out var capability) && capability.ValueKind == JsonValueKind.True;
    public static bool IsFingerprint(string? text)
        => text is { Length: 64 } && text.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    public static bool IsRoute(Uri origin, string target, string path, string method, string expectedMethod)
        => method == expectedMethod && Uri.TryCreate(target, UriKind.Absolute, out var uri)
        && uri.Scheme == "http" && uri.Host == "127.0.0.1" && uri.Port == origin.Port
        && uri.UserInfo == "" && uri.AbsolutePath == path && uri.Query == "" && uri.Fragment == "";
    public static bool IsTrustedPage(Uri origin, string source)
        => Uri.TryCreate(source, UriKind.Absolute, out var uri) && uri.Scheme == "http" && uri.Host == "127.0.0.1"
        && uri.Port == origin.Port && uri.UserInfo == "" && uri.AbsolutePath == "/workbench/" && uri.Query == "";
    public static DesktopWebCommand Decode(string json)
    {
        if (Encoding.UTF8.GetByteCount(json) > MaximumBodyBytes) throw new ArgumentException("Desktop request is too large.");
        using var document = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = 12 });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 2 || root.EnumerateObject().Any(p => p.Name is not ("action" or "parameters"))) throw new ArgumentException("Unexpected desktop request fields.");
        var action = root.GetProperty("action").GetString();
        if (action is not ("catalog" or "preview" or "dispatch" or "status" or "observe" or "choose_workspace" or "latest" or "control_preview" or "control" or "control_status" or "control_list" or "control_observe" or "control_requirements" or "recovery_show" or "attention_verify" or "declare_native_stop"
            or "productivity_catalog" or "productivity_template_detail" or "productivity_template_save" or "productivity_template_check" or "productivity_template_archive_check" or "productivity_template_archive" or "productivity_template_instantiate" or "productivity_notifications" or "productivity_notification_config" or "productivity_export_preview" or "productivity_export_check" or "productivity_export_save"
            or "recommend" or "worktree" or "isolate" or "productivity_template_load" or "catalog_refresh" or "preflight"
            or "rework_permission_preview" or "rework_permission" or "memory_list" or "memory_preview" or "memory"
            or "stages_preview" or "stages_save"
            or "feedback_list" or "feedback_decide"
            or "workflow_catalog" or "workflow_detail" or "workflow_check" or "workflow_save" or "workflow_preview"))
            throw new ArgumentException("Unsupported desktop action.");
        var parameters = root.GetProperty("parameters");
        if (parameters.ValueKind != JsonValueKind.Object) throw new ArgumentException("Object parameters are required.");
        if (action is "rework_permission_preview" or "rework_permission")
            ValidateReworkPermission(action, parameters);
        if (action is "memory_list" or "memory_preview" or "memory")
            ValidateMemory(action, parameters);
        if (action == "stages_save" && !IsDraftReference(parameters))
            throw new ArgumentException("A stage plan request and digest are required.");
        if (action == "stages_preview") ValidateStagePlan(parameters);
        if (action is "feedback_list" or "feedback_decide" && !IsFeedbackRequest(action, parameters))
            throw new ArgumentException("Expected an exact template feedback reference.");
        if (action.StartsWith("workflow_", StringComparison.Ordinal)) ValidateWorkflow(action, parameters);
        if (action == "preflight")
        {
            var keys = new HashSet<string>(StringComparer.Ordinal);
            foreach (var item in parameters.EnumerateObject())
                if (!keys.Add(item.Name) || item.Name is not ("catalogId" or "modelKey" or "workspace" or "projectId" or "sessionId"
                    or "checks" or "allowedChanges" or "permittedMetadata" or "predictIsolation" or "isolationId" or "templateId"))
                    throw new ArgumentException("Unsupported preflight field.");
            if (!parameters.TryGetProperty("predictIsolation", out var predict) || predict.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                || predict.GetBoolean() && keys.Contains("isolationId"))
                throw new ArgumentException("Choose prediction or inspection of the existing directory.");
        }
        if (action is "preview" or "preflight" && parameters.TryGetProperty("templateId", out var previewTemplate)
            && (!IsTemplateId(previewTemplate) || parameters.EnumerateObject().Count(p => p.Name == "templateId") != 1))
            throw new ArgumentException("A saved template identity is required.");
        if (action == "productivity_template_load")
        {
            if (parameters.EnumerateObject().Count() != 2
                || !parameters.TryGetProperty("templateId", out var loadId) || !IsTemplateId(loadId)
                || !parameters.TryGetProperty("workspace", out var workspace) || workspace.ValueKind != JsonValueKind.String
                || workspace.GetString() is not { Length: > 0 } path || path.Any(char.IsControl) || !Path.IsPathFullyQualified(path))
                throw new ArgumentException("A saved template identity and an absolute project path are required.");
        }
        if (action == "isolate")
        {
            // Only the original project and the user's catalog selection cross
            // from the page. The host owns the new task, path and session.
            var registered = parameters.TryGetProperty("projectId", out var registeredId);
            if (parameters.EnumerateObject().Count() != (registered ? 4 : 3)
                || registered && (!IsIdentity(registeredId) || !System.Text.RegularExpressions.Regex.IsMatch(registeredId.GetString()!, @"^project-[a-f0-9]{32}\z"))
                || !parameters.TryGetProperty("workspace", out var project) || project.ValueKind != JsonValueKind.String
                || project.GetString() is not { Length: > 0 } rootPath || rootPath.Any(char.IsControl) || !Path.IsPathFullyQualified(rootPath)
                || !parameters.TryGetProperty("catalogId", out var catalog) || !IsIdentity(catalog) || string.IsNullOrWhiteSpace(catalog.GetString())
                || !parameters.TryGetProperty("modelKey", out var model) || !IsIdentity(model) || string.IsNullOrWhiteSpace(model.GetString()))
                throw new ArgumentException("An absolute project path and an explicit catalog selection are required.");
        }
        if (action == "worktree")
        {
            if (parameters.EnumerateObject().Count() != 3
                || !parameters.TryGetProperty("taskId", out var task) || !IsIdentity(task) || string.IsNullOrWhiteSpace(task.GetString())
                || !parameters.TryGetProperty("action", out var choice) || choice.ValueKind != JsonValueKind.String
                || choice.GetString() is not ("adopt" or "discard" or "cleanup" or "chooseA" or "chooseB" or "discardBoth")
                || !parameters.TryGetProperty("previewId", out var preview) || preview.ValueKind != JsonValueKind.String
                || !IsFingerprint(preview.GetString()))
                throw new ArgumentException("A task, decision and original preview are required.");
        }
        if (action is "catalog" or "catalog_refresh" or "choose_workspace" or "latest" && parameters.EnumerateObject().Any()) throw new ArgumentException("Action has no parameters.");
        if (action is "productivity_notifications" && parameters.EnumerateObject().Any()) throw new ArgumentException("Action has no parameters.");
        if (action == "productivity_catalog")
        {
            if (parameters.EnumerateObject().Any(p => p.Name != "includeArchived" || p.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                || parameters.EnumerateObject().Count() > 1) throw new ArgumentException("Only an archived switch is accepted.");
        }
        if (action is "productivity_template_detail" or "productivity_template_archive")
        {
            if (parameters.EnumerateObject().Count() != 1 || parameters.EnumerateObject().Any(p => p.Name != "templateId")
                || !IsTemplateId(parameters.GetProperty("templateId"))) throw new ArgumentException("A template identity is required.");
        }
        if (action == "productivity_template_archive_check")
        {
            if (parameters.EnumerateObject().Count() != 1 || parameters.EnumerateObject().Any(p => p.Name != "templateId")
                || !IsTemplateId(parameters.GetProperty("templateId"))) throw new ArgumentException("A template identity is required.");
        }
        if (action == "productivity_template_save")
        {
            if (parameters.EnumerateObject().Count() is < 1 or > 2 || parameters.EnumerateObject().Any(p => p.Name is not ("template" or "templateId"))
                || !parameters.TryGetProperty("template", out var template) || template.ValueKind != JsonValueKind.Object
                || (parameters.TryGetProperty("templateId", out var named) && !IsTemplateId(named))) throw new ArgumentException("A template body is required.");
        }
        if (action == "productivity_template_check")
        {
            // Same shape as the save, because the window checks the exact body it would send.
            if (parameters.EnumerateObject().Count() is < 1 or > 2 || parameters.EnumerateObject().Any(p => p.Name is not ("template" or "templateId"))
                || !parameters.TryGetProperty("template", out var checkedTemplate) || checkedTemplate.ValueKind != JsonValueKind.Object
                || (parameters.TryGetProperty("templateId", out var checkedId) && !IsTemplateId(checkedId))) throw new ArgumentException("A template body is required.");
        }
        if (action == "productivity_template_instantiate")
        {
            // Legacy template drafts use a workspace identity. The budget comes from the
            // stored collaboration policy rather than the request.
            if (parameters.EnumerateObject().Count() != 2 || parameters.EnumerateObject().Any(p => p.Name is not ("templateId" or "workspaceId"))
                || !parameters.TryGetProperty("templateId", out var templated) || !IsTemplateId(templated)) throw new ArgumentException("A template identity is required.");
            if (!parameters.TryGetProperty("workspaceId", out var target) || target.ValueKind != JsonValueKind.String
                || target.GetString() is not { Length: > 0 and <= 200 } workspace || workspace.Any(char.IsControl)) throw new ArgumentException("A workspace identity is required.");
        }
        if (action == "productivity_notification_config")
        {
            if (parameters.EnumerateObject().Count() != 1 || parameters.EnumerateObject().Any(p => p.Name != "config")
                || !parameters.TryGetProperty("config", out var config) || config.ValueKind != JsonValueKind.Object) throw new ArgumentException("A notification configuration is required.");
        }
        if (action is "productivity_export_preview" or "productivity_export_check" or "productivity_export_save")
        {
            var allowed = action == "productivity_export_preview"
                ? new[] { "taskId" }
                : action == "productivity_export_check"
                    ? new[] { "taskId", "digest" }
                    : new[] { "taskId", "digest", "directory" };
            if (parameters.EnumerateObject().Any(p => !allowed.Contains(p.Name)) || !parameters.TryGetProperty("taskId", out var taskId) || !IsIdentity(taskId)) throw new ArgumentException("A task identity is required.");
            if (action is "productivity_export_check" or "productivity_export_save")
            {
                if (!parameters.TryGetProperty("digest", out var digest) || digest.ValueKind != JsonValueKind.String || digest.GetString() is not { Length: 64 } text || text.Any(c => !Uri.IsHexDigit(c))) throw new ArgumentException("A verified export digest is required.");
                if (parameters.TryGetProperty("directory", out var directory) && directory.ValueKind != JsonValueKind.String) throw new ArgumentException("A folder path must be text.");
            }
        }
        if (action == "recommend")
        {
            // The explanation is computed from the catalog the page may already
            // read; it is read-only, so only a bounded request shape is accepted.
            if (!parameters.TryGetProperty("intent", out var intent) || intent.ValueKind != JsonValueKind.Object
                || parameters.EnumerateObject().Any(p => p.Name is not ("intent" or "constraints" or "statistics" or "resources" or "previous")))
                throw new ArgumentException("A recommendation intent is required.");
            foreach (var name in new[] { "constraints", "statistics", "previous" })
                if (parameters.TryGetProperty(name, out var value) && value.ValueKind is not (JsonValueKind.Object or JsonValueKind.Null))
                    throw new ArgumentException("Recommendation inputs must be objects.");
            if (parameters.TryGetProperty("resources", out var resources) && resources.ValueKind is not (JsonValueKind.Array or JsonValueKind.Null))
                throw new ArgumentException("Recommendation resources must be a list.");
        }
        if (action == "dispatch")
        {
            if (parameters.EnumerateObject().Count() != 2 || parameters.EnumerateObject().Any(p => p.Name is not ("draftId" or "digest"))
                || !Guid.TryParseExact(parameters.GetProperty("draftId").GetString(), "D", out _)
                || parameters.GetProperty("digest").GetString() is not { Length: 64 } digest || digest.Any(c => !Uri.IsHexDigit(c))) throw new ArgumentException("A verified draft identity is required.");
        }
        if (action is "status" or "observe" && (parameters.EnumerateObject().Count() != 1 || !Guid.TryParseExact(parameters.GetProperty("requestId").GetString(), "D", out _))) throw new ArgumentException("An original request identity is required.");
        if (action == "control")
        {
            if (parameters.EnumerateObject().Count() != 2 || parameters.EnumerateObject().Any(p => p.Name is not ("requestId" or "digest"))
                || !Guid.TryParseExact(parameters.GetProperty("requestId").GetString(), "D", out _)
                || parameters.GetProperty("digest").GetString() is not { Length: 64 } digest || digest.Any(c => !Uri.IsHexDigit(c))) throw new ArgumentException("A verified control identity is required.");
        }
        if (action == "control_status" && (parameters.EnumerateObject().Count() != 1 || !Guid.TryParseExact(parameters.GetProperty("requestId").GetString(), "D", out _))) throw new ArgumentException("An original control identity is required.");
        if (action is "control_list" or "control_observe" && (parameters.EnumerateObject().Count() != 2 || parameters.EnumerateObject().Any(p => p.Name is not ("taskId" or "attemptId")) || parameters.GetProperty("taskId").GetString() is not { Length: > 0 and <= 200 } || parameters.GetProperty("attemptId").GetString() is not { Length: > 0 and <= 200 })) throw new ArgumentException("A task and attempt identity are required.");
        if (action == "control_requirements" && (parameters.EnumerateObject().Count() != 3 || parameters.EnumerateObject().Any(p => p.Name is not ("taskId" or "attemptId" or "revision")) || parameters.GetProperty("taskId").GetString() is not { Length: > 0 and <= 200 } || parameters.GetProperty("attemptId").GetString() is not { Length: > 0 and <= 200 } || parameters.GetProperty("revision").GetString() is not { Length: > 0 and <= 200 })) throw new ArgumentException("Current task, attempt and revision are required.");
        if (action == "recovery_show")
        {
            if (parameters.EnumerateObject().Count() != 1 || parameters.EnumerateObject().Any(p => p.Name is not "identity")) throw new ArgumentException("Unexpected recovery parameters.");
            var identity = parameters.GetProperty("identity").GetString();
            if (identity is not { Length: > 0 and <= 200 } || identity.Any(char.IsControl)) throw new ArgumentException("An operation or dispatch identity is required.");
        }
        if (action == "attention_verify")
        {
            if (parameters.EnumerateObject().Count() != 1 || parameters.EnumerateObject().Any(p => p.Name is not "taskId")) throw new ArgumentException("Unexpected attention parameters.");
            var taskId = parameters.GetProperty("taskId").GetString();
            if (taskId is not { Length: > 0 and <= 200 } || taskId.Any(char.IsControl)) throw new ArgumentException("A task identity is required.");
        }
        if (action == "declare_native_stop")
        {
            if (parameters.EnumerateObject().Count() != 5 || parameters.EnumerateObject().Any(p => p.Name is not ("taskId" or "attemptId" or "revision" or "statement" or "confirmation"))) throw new ArgumentException("Unexpected declaration parameters.");
            foreach (var name in new[] { "taskId", "attemptId", "revision" })
            {
                var value = parameters.GetProperty(name).GetString();
                if (value is not { Length: > 0 and <= 200 } || value.Any(char.IsControl)) throw new ArgumentException("A task, attempt and revision are required.");
            }
            var statement = parameters.GetProperty("statement").GetString();
            if (statement is not { Length: >= 10 and <= 2000 } || statement.Any(c => char.IsControl(c) && c is not ('\n' or '\t')))
                throw new ArgumentException("A bounded statement is required.");
            var expected = $"declare native stop {parameters.GetProperty("taskId").GetString()} {parameters.GetProperty("attemptId").GetString()} {parameters.GetProperty("revision").GetString()}";
            if (parameters.GetProperty("confirmation").GetString() != expected) throw new ArgumentException("The shown sentence must be typed exactly.");
        }
        return new DesktopWebCommand(action!, parameters.Clone());
    }
    internal static bool IsUuid(JsonElement value)
        => value.ValueKind == JsonValueKind.String && value.GetString() is { Length: 36 } text
            && Guid.TryParseExact(text, "D", out _);

    internal static bool HasExactFields(JsonElement value, params string[] names)
    {
        if (value.ValueKind != JsonValueKind.Object) return false;
        var remaining = new HashSet<string>(names, StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            if (!remaining.Remove(property.Name)) return false;
        return remaining.Count == 0;
    }

    internal static bool IsDraftReference(JsonElement fields)
        => HasExactFields(fields, "requestId", "digest") && IsUuid(fields.GetProperty("requestId"))
            && fields.GetProperty("digest").ValueKind == JsonValueKind.String && IsFingerprint(fields.GetProperty("digest").GetString());

    internal static bool IsWorkspacePath(JsonElement value)
        => value.ValueKind == JsonValueKind.String && value.GetString() is { } directory
            && Path.IsPathFullyQualified(directory) && !directory.Any(char.IsControl);

    private static void ValidateStagePlan(JsonElement fields)
    {
        if (!HasExactFields(fields, "id", "workspace", "expectedRevision", "title", "objective", "stages")
            || fields.GetProperty("id").ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(fields.GetProperty("id").GetString())
            || !IsWorkspacePath(fields.GetProperty("workspace"))
            || fields.GetProperty("title").ValueKind != JsonValueKind.String || fields.GetProperty("objective").ValueKind != JsonValueKind.String
            || fields.GetProperty("stages").ValueKind != JsonValueKind.Array)
            throw new ArgumentException("An exact stage plan proposal and project are required.");
        var revision = fields.GetProperty("expectedRevision");
        if (revision.ValueKind != JsonValueKind.Null && (revision.ValueKind != JsonValueKind.Number
            || !revision.TryGetInt64(out var value) || value is < 1 or > 9_007_199_254_740_991))
            throw new ArgumentException("Expected a positive revision or null for a new plan.");

        CheckKeys(fields.GetProperty("stages"));
    }

    // The gateway validates the individual fields. A duplicate JSON key
    // would be lost before that validation, so reject it at any depth here.
    private static void CheckKeys(JsonElement item)
    {
        if (item.ValueKind == JsonValueKind.Array)
            foreach (var child in item.EnumerateArray()) CheckKeys(child);
        if (item.ValueKind != JsonValueKind.Object) return;
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in item.EnumerateObject())
        {
            if (!names.Add(property.Name)) throw new ArgumentException("Duplicate plan or workflow field.");
            CheckKeys(property.Value);
        }
    }

    internal static bool IsFeedbackRequest(string action, JsonElement fields)
    {
        static bool Digest(JsonElement value) => value.ValueKind == JsonValueKind.String && IsFingerprint(value.GetString());
        if (action == "feedback_list")
            return HasExactFields(fields, "templateId") && IsTemplateId(fields.GetProperty("templateId"));
        return action == "feedback_decide"
            && HasExactFields(fields, "templateId", "id", "evidenceDigest", "sourceVersion", "action")
            && IsTemplateId(fields.GetProperty("templateId"))
            && Digest(fields.GetProperty("id")) && Digest(fields.GetProperty("evidenceDigest"))
            && fields.GetProperty("sourceVersion").ValueKind == JsonValueKind.Number
            && fields.GetProperty("sourceVersion").TryGetInt64(out var version) && version is >= 1 and <= 9_007_199_254_740_988
            && fields.GetProperty("action").ValueKind == JsonValueKind.String
            && fields.GetProperty("action").GetString() is "ignore" or "defer" or "adopt" or "rollback";
    }

    private static void ValidateWorkflow(string action, JsonElement fields)
    {
        static bool Id(JsonElement id) => id.ValueKind == JsonValueKind.String
            && id.GetString() is { Length: >= 4 and <= 63 } text && text.StartsWith("wf-", StringComparison.Ordinal)
            && text.Skip(3).All(c => c is >= 'a' and <= 'z' or >= '0' and <= '9' or '-');
        static bool Version(JsonElement version) => version.ValueKind == JsonValueKind.Number
            && version.TryGetInt64(out var value) && value is >= 1 and <= 9_007_199_254_740_991;
        if (action == "workflow_catalog" && HasExactFields(fields)) return;
        if (action == "workflow_detail" && HasExactFields(fields, "id", "version")
            && Id(fields.GetProperty("id")) && Version(fields.GetProperty("version"))) return;
        if (action == "workflow_preview" && HasExactFields(fields, "id", "version", "digest", "workspace", "parameters")
            && Id(fields.GetProperty("id")) && Version(fields.GetProperty("version"))
            && fields.GetProperty("digest").ValueKind == JsonValueKind.String && IsFingerprint(fields.GetProperty("digest").GetString())
            && IsWorkspacePath(fields.GetProperty("workspace")))
        {
            var values = fields.GetProperty("parameters");
            if (values.ValueKind != JsonValueKind.Object || values.EnumerateObject().Any(p => p.Value.ValueKind != JsonValueKind.String))
                throw new ArgumentException("Workflow parameters must be text.");
            CheckKeys(values);
            return;
        }
        if (action is "workflow_check" or "workflow_save"
            && HasExactFields(fields, "id", "expectedVersion", "definition", "rollbackVersion")
            && fields.GetProperty("definition").ValueKind == JsonValueKind.Object)
        {
            var id = fields.GetProperty("id");
            var expected = fields.GetProperty("expectedVersion");
            var rollback = fields.GetProperty("rollbackVersion");
            CheckKeys(fields.GetProperty("definition"));
            if (id.ValueKind == JsonValueKind.Null && expected.ValueKind == JsonValueKind.Null && rollback.ValueKind == JsonValueKind.Null) return;
            if (Id(id) && Version(expected) && (rollback.ValueKind == JsonValueKind.Null || Version(rollback))) return;
        }
        throw new ArgumentException("A precise workflow revision and the original parameters are required.");
    }

    internal static bool IsMemoryAction(JsonElement value)
        => value.ValueKind == JsonValueKind.String
            && value.GetString() is "enable" or "disable" or "approve" or "edit" or "revoke" or "clear" or "export";

    private static void ValidateMemory(string method, JsonElement fields)
    {
        if (method == "memory")
        {
            if (!IsDraftReference(fields)) throw new ArgumentException("A memory request and its digest are required.");
            return;
        }
        if (method == "memory_list")
        {
            if (!HasExactFields(fields, "workspace") || !IsWorkspacePath(fields.GetProperty("workspace")))
                throw new ArgumentException("Select an absolute project path.");
            return;
        }
        if (!HasExactFields(fields, "workspace", "revision", "action", "entryId", "category", "summary", "appliesTo")
            || !IsWorkspacePath(fields.GetProperty("workspace")) || !IsMemoryAction(fields.GetProperty("action"))
            || fields.GetProperty("revision").ValueKind != JsonValueKind.String || !IsFingerprint(fields.GetProperty("revision").GetString()))
            throw new ArgumentException("A project, exact revision and memory decision are required.");
        var action = fields.GetProperty("action").GetString();
        foreach (var name in new[] { "entryId", "category", "summary", "appliesTo" })
        {
            var value = fields.GetProperty(name);
            var required = action is "approve" or "edit" || action == "revoke" && name == "entryId";
            if (required
                ? value.ValueKind != JsonValueKind.String || value.GetString() is not { } text || string.IsNullOrWhiteSpace(text)
                    || name == "summary" && text.Length > 4096 || text.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029')
                : value.ValueKind != JsonValueKind.Null)
                throw new ArgumentException("Invalid memory preview field: " + name);
        }
    }

    private static void ValidateReworkPermission(string action, JsonElement fields)
    {
        if (action == "rework_permission")
        {
            if (!IsDraftReference(fields))
                throw new ArgumentException("A rework permission request and its digest are required.");
            return;
        }
        bool Identity(string field) => IsIdentity(fields.GetProperty(field))
            && fields.GetProperty(field).GetString() is { } text && text.Trim().Length == text.Length;
        bool Count(string field, int limit) => fields.GetProperty(field).ValueKind == JsonValueKind.Number
            && fields.GetProperty(field).TryGetInt32(out var count) && count >= 1 && count <= limit;
        if (!HasExactFields(fields, "taskId", "attemptId", "revision", "decision", "permissionId", "rounds", "minutes")
            || !Identity("taskId") || !Identity("attemptId") || !Identity("revision")
            || fields.GetProperty("decision").ValueKind != JsonValueKind.String)
            throw new ArgumentException("The task, attempt, revision and exact permission parameters are required.");
        var permission = fields.GetProperty("permissionId");
        var valid = fields.GetProperty("decision").GetString() switch
        {
            "grant" => permission.ValueKind == JsonValueKind.Null && Count("rounds", 10) && Count("minutes", 1440),
            "revoke" => IsUuid(permission) && fields.GetProperty("rounds").ValueKind == JsonValueKind.Null
                && fields.GetProperty("minutes").ValueKind == JsonValueKind.Null,
            _ => false,
        };
        if (!valid) throw new ArgumentException("Grant requires bounded rounds and minutes. Revoke requires the original permission ID.");
    }

    // Identities are matched, never turned into paths: a template id has a fixed prefix and alphabet,
    // and a task id is a bounded string without control characters.
    private static bool IsTemplateId(JsonElement value)
        => value.ValueKind == JsonValueKind.String && value.GetString() is { } text
        && System.Text.RegularExpressions.Regex.IsMatch(text, @"^tmpl-[A-Za-z0-9-]{8,64}\z");
    private static bool IsIdentity(JsonElement value)
        => value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 and <= 200 } text && !text.Any(char.IsControl);
}
