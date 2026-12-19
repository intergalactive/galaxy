package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Collections.Immutable

internal sealed class ProviderGates {
    internal let GitHubCopilot bool
    internal let ClaudeAgent bool

    internal init(githubCopilot bool, claudeAgent bool) {
        GitHubCopilot = githubCopilot
        ClaudeAgent = claudeAgent
    }
}

internal sealed class FeatureFlagSnapshot {
    private let values ImmutableDictionary[string, bool]

    internal init(values ImmutableDictionary[string, bool]) {
        this.values = values
    }

    internal func IsEnabled(nameOrAlias string) bool {
        let flag = FeatureFlagCatalog.Find(nameOrAlias)
        return flag != nil && values.TryGetValue(flag.Name, out let enabled) && enabled
    }
}

internal sealed class SessionFeatureFlags {
    private let gate object = Object()
    private var values ImmutableDictionary[string, bool]

    internal init(values ImmutableDictionary[string, bool]) {
        this.values = values
    }

    internal func Snapshot() FeatureFlagSnapshot {
        lock gate {
            return FeatureFlagSnapshot(values)
        }
    }

    internal func ApplyOverrides(overrides IReadOnlyDictionary[string, bool]) {
        let patch = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
        FeatureFlagResolver.Apply(patch, overrides, false)
        lock gate {
            values = values.SetItems(patch)
        }
    }
}

internal shared class FeatureFlagResolver {
    private const GitHub string = "GITHUB_COPILOT_PROVIDER"
    private const Claude string = "CLAUDE_AGENT_PROVIDER"

    internal func ResolveProviderGates(settings IReadOnlyDictionary[string, bool]?) ProviderGates {
        let values = Defaults(false)
        Apply(values, settings, true)
        return ProviderGates(values[GitHub], values[Claude])
    }

    internal func ResolveSession(gates ProviderGates, isExperimentalMode bool,
                                 hostBase IReadOnlyDictionary[string, bool]?,
                                 settings IReadOnlyDictionary[string, bool]?,
                                 overrides IReadOnlyDictionary[string, bool]?) SessionFeatureFlags {
        let values = if hostBase == nil { Defaults(isExperimentalMode) }
                     else { ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal) }
        Apply(values, hostBase, false)
        Apply(values, settings, false)
        Apply(values, overrides, false)
        values[GitHub] = gates.GitHubCopilot
        values[Claude] = gates.ClaudeAgent
        return SessionFeatureFlags(values.ToImmutable())
    }

    private func Defaults(experimental bool) ImmutableDictionary[string, bool].Builder {
        let values = ImmutableDictionary.CreateBuilder[string, bool](StringComparer.Ordinal)
        for flag in FeatureFlagCatalog.Entries {
            values.Add(flag.Name, flag.Availability == FeatureFlagAvailability.On ||
                       (experimental && flag.Availability == FeatureFlagAvailability.Experimental))
        }
        return values
    }

    internal func Apply(values ImmutableDictionary[string, bool].Builder,
                        layer IReadOnlyDictionary[string, bool]?, includeGates bool) {
        if layer == nil {
            return
        }
        // A canonical entry beats an alias in the same layer; later layers always win.
        let canonical = HashSet[string](StringComparer.Ordinal)
        for pair in layer {
            let flag = FeatureFlagCatalog.Find(pair.Key)
            if flag == nil || (!includeGates && (flag.Name == GitHub || flag.Name == Claude)) {
                continue
            }
            if string.Equals(pair.Key, flag.Name, StringComparison.OrdinalIgnoreCase) {
                values[flag.Name] = pair.Value
                let _ = canonical.Add(flag.Name)
            } else if !canonical.Contains(flag.Name) {
                values[flag.Name] = pair.Value
            }
        }
    }
}
