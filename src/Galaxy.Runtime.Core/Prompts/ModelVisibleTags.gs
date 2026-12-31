package Galaxy.Runtime.Core.Prompts

// The one catalog of model-visible tags and tier-1 markers (18 §12). Runtime code builds every
// tag and marker from these constants; the architecture tag-index lint checks the catalog against
// the index and rejects tag literals elsewhere in model-visible code.
internal shared class ModelVisibleTags {
    internal const Attachment string = "attachment"
    internal const AgentInstructions string = "agent_instructions"
    internal const CodeChangeInstructions string = "code_change_instructions"
    internal const CurrentDatetime string = "current_datetime"
    internal const EnvironmentContext string = "environment_context"
    internal const EnvironmentLimitations string = "environment_limitations"
    internal const ExtensionContext string = "extension_context"
    internal const GithubActionsJobs string = "github_actions_jobs"
    internal const GithubCommits string = "github_commits"
    internal const GithubFileDiffs string = "github_file_diffs"
    internal const GithubFiles string = "github_files"
    internal const GithubReferences string = "github_references"
    internal const GithubReleases string = "github_releases"
    internal const GithubRepositories string = "github_repositories"
    internal const GithubSnippets string = "github_snippets"
    internal const GithubStatus string = "github_status"
    internal const GithubTreeComparisons string = "github_tree_comparisons"
    internal const GithubUrls string = "github_urls"
    internal const IdeSelection string = "ide_selection"
    internal const Model string = "model"
    internal const ModelInformation string = "model_information"
    internal const ModeChangedNotice string = "mode_changed_notice"
    internal const Payload string = "payload"
    internal const Placeholder string = "placeholder"
    internal const Reminder string = "reminder"
    internal const Session string = "session"
    internal const SessionReferences string = "session_references"
    internal const SkillContext string = "skill-context"
    internal const SystemReminder string = "system_reminder"
    internal const TaggedFiles string = "tagged_files"
    internal const Tools string = "tools"
    internal const ToolsChangedNotice string = "tools_changed_notice"
    internal const UserShellCommandOutput string = "user_shell_command_output"
    internal const VersionInformation string = "version_information"
    internal const WorkingDirectoryChanged string = "working_directory_changed"

    internal const PlanMarker string = "[[PLAN]]"
    internal const CommandLabel string = "Command:"
    internal const OutputLabel string = "Output:"
    internal const FileLabel string = "File:"
    // A literal value in the command line of user_shell_command_output, not a tag.
    internal const UnknownCommand string = "<unknown>"
    internal const OmittedMarker string = "[<mime> omitted: …]"
    internal const ShellCommandPrefix string = "<command"
    internal const ShellExitPrefix string = "<shellId:"
    internal const NoShellSessions string = "<no active shell sessions>"
    internal const NoCurrentShellCommand string = "<no current command>"
    internal const ViewTruncationPrefix string = "[Output truncated."
    internal const ViewPagePrefix string = "[page"

    internal let Tags []string = []string{
        Attachment, AgentInstructions, CodeChangeInstructions, CurrentDatetime, EnvironmentContext,
        EnvironmentLimitations, ExtensionContext, GithubActionsJobs, GithubCommits, GithubFileDiffs, GithubFiles,
        GithubReferences, GithubReleases, GithubRepositories, GithubSnippets, GithubStatus, GithubTreeComparisons,
        GithubUrls, IdeSelection, Model, ModelInformation, ModeChangedNotice, Payload, Placeholder, Reminder, Session,
        SessionReferences, SkillContext, SystemReminder, TaggedFiles, Tools, ToolsChangedNotice, UserShellCommandOutput, VersionInformation,
        WorkingDirectoryChanged
    }

    // Index forms of the markers and literal values, as they appear in the 18 §12 tables.
    internal let Markers []string = []string{
        PlanMarker, CommandLabel, OutputLabel, FileLabel, UnknownCommand, OmittedMarker,
        ShellCommandPrefix, ShellExitPrefix, NoShellSessions, NoCurrentShellCommand, ViewTruncationPrefix, ViewPagePrefix
    }

    // Markers a replayed user message drops by their own matching rule (19 §2). Blocks nested in a
    // removed <system_reminder>, such as <code_context> and <context_window>, are not direct.
    internal let ReplayDirect []string = []string{
        PlanMarker, Open(CurrentDatetime), Open(Reminder), Open(SystemReminder), Open(AgentInstructions),
        Open(ModeChangedNotice), Open(GithubStatus)
    }

    internal func Open(tag string) string -> "<" + tag + ">"

    internal func Close(tag string) string -> "</" + tag + ">"

    // The start of an opening tag that carries attributes.
    internal func Start(tag string) string -> "<" + tag + " "

    internal func Wrap(tag string, content string) string -> Open(tag) + content + Close(tag)

    // A tag whose content sits on its own lines.
    internal func Block(tag string, content string) string -> Open(tag) + "\n" + content + "\n" + Close(tag)

    internal func BuiltinInstructionsBlock(toolName string, content string) string -> Block(toolName, content)

    internal func Omitted(mime string, detail string) string -> "[" + mime + " omitted: " + detail + "]"

    internal func ShellCommandMarker(detail string) string -> ShellCommandPrefix + " " + detail + ">"

    internal func ShellExitMarker(detail string) string -> ShellExitPrefix + " " + detail + ">"

    internal func ViewTruncation(detail string) string -> ViewTruncationPrefix + " " + detail + "]"

    internal func ViewPage(detail string, empty bool) string ->
        ViewPagePrefix + " " + detail + (if empty { ": no extractable text]" } else { "]" })
}
