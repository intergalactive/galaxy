package Galaxy.Runtime.Replay

public shared class ReplayPlaceholders {
    private func Token(name string) string -> "$" + "{" + name + "}"

    public let System string = Token("system")
    public let Image string = "[image]"
    public let CompactionPrompt string = Token("compaction_prompt")
    public let AgentCompleted string = Token("agent_completed")
    public let AgentFailed string = Token("agent_failed")
    public let AgentIdle string = Token("agent_idle")
    public let Workdir string = Token("workdir")
    public let Shell string = Token("shell")
    public let ReadShell string = Token("read_shell")
    public let ShellId string = Token("shellId")
    public let SpillFileName string = "PLACEHOLDER-galaxy-tool-output-PLACEHOLDER"
    public let SpillFilePath string = "/session-state/temp/PLACEHOLDER-galaxy-tool-output-PLACEHOLDER"
    internal let ClearedResultsPath string = "/session-state/cleared-results/"
    public let GhAuthRequired string = Token("gh_auth_required")
    public let ShellLargeOutputConfigResult string = Token("shell_large_output_config_result")
    public let AsyncLargeShellResult string = Token("async_large_shell_result")
    public let LargeOutputConfigResult string = Token("large_output_config_result")
    public let InvalidMcpImageResult string = Token("invalid_mcp_image_result")
}
