package Galaxy.Base.Configuration

internal shared class SettingsNames {
    // These names reserve spellings only. Owners register shapes and defaults separately.
    internal func Reserve(root SettingsNode) {
        for path in []string{
            "model", "advisor.enabled", "advisor.model", "advisor.provider", "advisor.effort", "advisor.maxCallsPerRequest",
            "embeddings.provider", "embeddings.model", "imageGeneration.enabled", "imageGeneration.provider",
            "imageGeneration.model", "imageGeneration.watermark", "imageGeneration.saveToDisk",
            "outputStyle", "runtimeDaemon", "shareOnStart", "remote.listen", "remote.publicUrl", "remote.tls.mode",
            "remote.tls.certFile", "remote.tls.keyFile", "remote.autoStart", "updateCheck", "updateChannel", "acp.editorBuffers",
            "effortKeywords.*", "decisions.consumers.*.mode", "decisions.consumers.*.provider",
            "decisions.consumers.*.shadowProviders", "decisions.consumers.*.threshold", "decisions.consumers.*.identity",
            "decisions.consumers.*.deadlineMs", "effortLevel", "contextTier", "service.agent.modelFamily",
            "service.agent.retryPolicy.errorCodesToRetry", "service.agent.maxOutputTokens", "service.agent.temperature",
            "promptLayout", "planModel", "planEffortLevel", "planContextTier", "defaultMode", "defaultPermissionMode",
            "stayInAutopilot", "builtInAgents", "subagents.agents", "subagents.disabledSubagents",
            "subagents.maxConcurrency", "subagents.maxDepth", "subagents.contextManagementTools",
            "subagents.worktreeIsolation", "subagents.maxWorktrees", "subagents.transient", "subagents.reviewModel",
            "workflows.maxConcurrentRuns", "workflows.logPhaseNames", "workflows.defaultLimits.maxConcurrentSubagents",
            "workflows.defaultLimits.maxTotalSubagents", "memory.enabled", "memory.consolidation",
            "memory.consolidationModel", "toolSearch", "contextManagementTools", "askUser", "skills.suggestions",
            "skills.correctionSuggestions", "includeCoAuthoredBy", "experimental", "completionChecks.name",
            "completionChecks.command", "completionChecks.cwd", "completionChecks.timeoutSeconds", "completionChecks.source",
            "planExitFreshContext", "maxSessionCostUsd", "maxSessionTokens", "maxSessionBilledTokens",
            "budgetPolicy.warnAt", "budgetPolicy.unknownCost", "modelInstructionFile", "toolResultClearing.mode",
            "phaseModels.*", "fallbackModels.models", "fallbackModels.on", "allowLocalToRemote",
            "localServerChecks.servedWindow", "localServerChecks.modelOutputErrors", "localServerChecks.truncation",
            "localServerChecks.effortIgnored", "automations.enabled", "eval.confirmAboveUsd", "eval.containerEngine",
            "eval.workRoot", "sessionRetention.maxAgeDays", "sessionRetention.maxSessions", "sessionRetention.maxTotalBytes",
            "sessionRetention.includeNamed", "sessionRetention.branchMaxAgeDays", "sessionRetention.trajectoryMaxAgeDays",
            "rewind.branches", "rewind.worktreeSnapshots", "rewind.budgetBytes", "trajectory.record",
            "allowedUrls", "deniedUrls", "disabledMcpServers", "enabledMcpServers", "skillDirectories",
            "ignoredSkillsLocations", "disabledSkills", "disabledHooks", "disableAllHooks", "enabledPlugins.*",
            "agentDirectories", "instructionDirectories", "hookDirectories",
            "allowedMcpServers", "deniedMcpServers", "allowManagedHooksOnly", "allowManagedMcpServersOnly",
            "disableAutomations", "communication", "contentExclusions", "protectedPaths.add", "protectedPaths.locked",
            "credentialPaths.add", "credentialPaths.locked",
            "extraKnownMarketplaces.*", "strictKnownMarketplaces", "extensions.mode", "extensions.disabledExtensions",
            "dynamicRetrieval.skills", "dynamicRetrieval.mcp", "dynamicRetrieval.thresholds.*",
            "respectGitignore", "verifier.rules", "verifier.formatters", "verifier.minSeverity", "verifier.scope",
            "verifier.maxDiagnostics", "verifier.maxBlockChars", "verifier.reportClean", "verifier.phaseTimeoutMs",
            "verifier.runBudgetMs", "verifier.maxFilesPerPhase",
            "codeIndex.roots.*.reader", "codeIndex.roots.*.tool", "codeIndex.roots.*.pack", "codeIndex.maxFiles",
            "codeIndex.maxIndexBytes", "codeIndex.pruneAfterDays", "webSearch.backend", "webSearch.baseUrl",
            "webSearch.apiKey", "webSearch.maxResults", "webSearch.preferHosted", "mcpRegistryUrl", "ifc.sinkTools",
            "sandbox.enabled", "sandbox.addCurrentWorkingDirectory", "sandbox.allowBypass", "sandbox.allowDevToolAccess",
            "sandbox.sandboxMcpServers", "sandbox.sandboxLspServers", "sandbox.sandboxExtensions",
            "sandbox.failIfUnavailable", "sandbox.learningMode",
            "sandbox.credentials.envVars.*.injectHosts", "sandbox.userPolicy.filesystem.readwritePaths",
            "sandbox.userPolicy.filesystem.readonlyPaths", "sandbox.userPolicy.filesystem.deniedPaths",
            "sandbox.userPolicy.filesystem.enumeratePaths", "sandbox.userPolicy.network.allowOutbound",
            "sandbox.userPolicy.network.processEgress", "sandbox.userPolicy.network.allowLocalNetwork",
            "sandbox.userPolicy.network.allowedHosts", "sandbox.userPolicy.network.blockedHosts",
            "sandbox.userPolicy.network.proxy.url", "sandbox.userPolicy.network.proxy.username",
            "sandbox.userPolicy.network.proxy.password", "sandbox.userPolicy.seatbelt.keychainAccess",
            "sandbox.network.emptyAllowlistDeniesAll", "permissions.allow", "permissions.ask", "permissions.deny",
            "permissions.disableBypassPermissionsMode", "permissions.disableAssistedPermissionsMode", "permissions.examples",
            "permissions.limitTo", "permissions.defaultMode",
            "sessionManagementTools.enabled", "sessionManagementTools.scope", "sessionManagementTools.list",
            "sessionManagementTools.create", "sessionManagementTools.message", "sessionManagementTools.close",
            "sessionManagementTools.rename", "github.enabled", "github.hosts", "github.watch.auto", "github.watch.reviews",
            "github.watch.maxMinutes", "github.watch.maxConcurrent", "github.statusBlock", "github.completionGate",
            "github.mergePreApproval", "mouse", "renderMarkdown", "stream", "showTimestamps", "showToolDurations",
            "shellShortcut", "copyOnSelect", "beep", "theme", "editorMode", "keepAlive", "banner",
            "footer.showModelEffort", "footer.showDirectory", "footer.showBranch", "footer.showContextWindow",
            "footer.showAgent", "footer.showCodeChanges", "footer.showSandbox", "footer.showYolo", "footer.showSchedules",
            "footer.showPullRequest", "footer.showCache", "footer.showCustom", "sidebar.enabled", "sidebar.showResumableSessions",
            "sidebar.showHeaderButtons", "sidebar.showCloseButton", "sidebar.hoverFocus", "sidebar.coloredHints",
            "sidebar.accentActiveSession", "sidebar.exitClosesSession", "sidebar.ctrlCClosesSession", "statusLine.type",
            "statusLine.command", "statusLine.padding", "statusLine.refreshInterval", "tabs.hide", "tabs.sort", "screenReader",
            "notifications", "showReasoning", "voice", "ahpEnvironment.outgoingConnections.url",
            "ahpEnvironment.outgoingConnections.name", "ahpEnvironment.outgoingConnections.connect", "streamerMode",
            "screenMode", "renderMermaid", "notices.cacheBreaks", "scrollbar", "pinnedPrompts", "copyOnCodeBlockClick",
            "compactPaste", "commandHistoryMaxSize", "inlineImages", "inlineImageLiveWindow", "updateTerminalTitle",
            "terminalProgress", "beepOnSchedule", "terminalNotifications"} {
            let _ = root.Add(path)
        }
        for path in []string{"ahpEnvironment.outgoingConnections", "completionChecks"} {
            root.Add(path).ArrayItems = true
        }
        for eventName in []string{"preToolUse", "preMcpToolCall", "postToolUse", "postToolUseFailure",
            "userPromptSubmitted", "userPromptTransformed", "sessionStart", "sessionEnd", "errorOccurred", "agentStop",
            "subagentStop", "subagentStart", "preCompact", "postCompact", "permissionRequest", "notification",
            "preModelRequest", "postModelRequest"} {
            let path = "hooks." + eventName
            root.Add(path).ArrayItems = true
            for name in []string{"type", "bash", "powershell", "command", "windows", "linux", "osx", "exec", "args",
                "cwd", "env", "timeoutSec", "timeout", "matcher", "url", "headers", "allowedEnvVars", "prompt",
                "server", "tool", "arguments", "async", "hooks"} {
                let _ = root.Add(path + "." + name)
            }
        }
    }
}
