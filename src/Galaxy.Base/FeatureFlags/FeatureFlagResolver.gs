package Galaxy.Base.FeatureFlags

import System
import System.Collections.Generic
import System.Threading

// Managed policy resolution status (13 §1.1, 09 §22.1):
// Undetermined (unreadable/invalid policy document) fails closed.
public enum ManagedPolicyStatus {
    None,
    Valid,
    Undetermined
}

// Availability probe status (13 §1.1):
// Transient unavailability leaves state Unknown and fails open.
public enum AvailabilityStatus {
    Available,
    Unknown
}

// Step-2 settings input for feature-flag resolution (13 §4.3).
public class FeatureFlagSettingsInput {
    public let MemoryEnabled bool?
    public let ToolSearch bool?
    public let ContextManagementTools bool?
    public let SubagentsContextManagementTools bool?
    public let EnabledFeatureFlags IReadOnlyDictionary[string, bool]
    public let ManagedFeatureFlags IReadOnlyDictionary[string, bool]
    public let ManagedPolicyStatus ManagedPolicyStatus
    public let AvailabilityStatus AvailabilityStatus

    public init(
        memoryEnabled bool? = nil,
        toolSearch bool? = nil,
        contextManagementTools bool? = nil,
        subagentsContextManagementTools bool? = nil,
        enabledFeatureFlags IReadOnlyDictionary[string, bool]? = nil,
        managedFeatureFlags IReadOnlyDictionary[string, bool]? = nil,
        managedPolicyStatus ManagedPolicyStatus = ManagedPolicyStatus.None,
        availabilityStatus AvailabilityStatus = AvailabilityStatus.Available
    ) {
        MemoryEnabled = memoryEnabled
        ToolSearch = toolSearch
        ContextManagementTools = contextManagementTools
        SubagentsContextManagementTools = subagentsContextManagementTools
        EnabledFeatureFlags = CopyMap(enabledFeatureFlags)
        ManagedFeatureFlags = CopyMap(managedFeatureFlags)
        ManagedPolicyStatus = managedPolicyStatus
        AvailabilityStatus = availabilityStatus
    }

    shared {
        public let Empty FeatureFlagSettingsInput = FeatureFlagSettingsInput()

        public func FromMap(enabledFeatureFlags IReadOnlyDictionary[string, bool]?) FeatureFlagSettingsInput {
            return FeatureFlagSettingsInput(enabledFeatureFlags: enabledFeatureFlags)
        }

        private func CopyMap(source IReadOnlyDictionary[string, bool]?) IReadOnlyDictionary[string, bool] {
            if source == nil || source.Count == 0 {
                return Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
            }
            let copy = Dictionary[string, bool](source.Count, StringComparer.OrdinalIgnoreCase)
            for kv in source {
                if kv.Key != nil {
                    copy[kv.Key] = kv.Value
                }
            }
            return copy
        }
    }
}

// Runtime-scope provider gates resolved once per engine from steps 1–2 only (13 §4.3).
// Never altered by launch options, experimental mode, host base maps, or per-session overrides.
public class RuntimeProviderGates {
    public let GitHubCopilotProvider bool
    public let ClaudeAgentProvider bool
    public let PolicyFailClosed bool

    private init(gitHubCopilotProvider bool, claudeAgentProvider bool, policyFailClosed bool) {
        GitHubCopilotProvider = gitHubCopilotProvider
        ClaudeAgentProvider = claudeAgentProvider
        PolicyFailClosed = policyFailClosed
    }

    public func IsGateEnabled(nameOrAlias string?) bool {
        if !FeatureFlagCatalog.TryGet(nameOrAlias, out let entry) || entry == nil || !entry.IsRuntimeScope {
            return false
        }
        if entry.Name == FeatureFlagCatalog.GitHubCopilotProvider {
            return GitHubCopilotProvider
        }
        if entry.Name == FeatureFlagCatalog.ClaudeAgentProvider {
            return ClaudeAgentProvider
        }
        return false
    }

    shared {
        public let Default RuntimeProviderGates = RuntimeProviderGates(false, false, false)

        public func Resolve(settings FeatureFlagSettingsInput?) RuntimeProviderGates {
            if settings == nil {
                return Default
            }
            // Policy fails closed: unreadable or invalid managed policy closes both gates (13 §1.1, 09 §22.1).
            if settings.ManagedPolicyStatus == ManagedPolicyStatus.Undetermined {
                return RuntimeProviderGates(false, false, true)
            }

            // Availability fails open: transient availability failures (AvailabilityStatus.Unknown)
            // never force-close gates that defaults, config sources, and valid managed policy allow.
            var (githubCopilot, claudeAgent) = ApplyGateMap(settings.EnabledFeatureFlags, false, false)

            if settings.ManagedPolicyStatus == ManagedPolicyStatus.Valid || settings.ManagedFeatureFlags.Count > 0 {
                let (managedCopilot, managedClaude) = ApplyGateMap(settings.ManagedFeatureFlags, githubCopilot, claudeAgent)
                githubCopilot = managedCopilot
                claudeAgent = managedClaude
            }

            return RuntimeProviderGates(githubCopilot, claudeAgent, false)
        }

        private func ApplyGateMap(
            entries IReadOnlyDictionary[string, bool],
            githubCopilot bool,
            claudeAgent bool
        ) (bool, bool) {
            var copilot = githubCopilot
            var claude = claudeAgent
            if entries.Count == 0 {
                return (copilot, claude)
            }
            for kv in entries {
                if !FeatureFlagCatalog.TryGet(kv.Key, out let entry) || entry == nil || !entry.IsRuntimeScope {
                    continue
                }
                if entry.Name == FeatureFlagCatalog.GitHubCopilotProvider {
                    copilot = kv.Value
                } else if entry.Name == FeatureFlagCatalog.ClaudeAgentProvider {
                    claude = kv.Value
                }
            }
            return (copilot, claude)
        }
    }
}

// Immutable per-model-run snapshot of resolved feature flags (13 §4.5).
public class FeatureFlagSnapshot {
    private let values []bool
    public let Revision int64

    internal init(values []bool, revision int64) {
        this.values = values
        Revision = revision
    }

    public func IsEnabled(nameOrAlias string?) bool {
        if FeatureFlagCatalog.TryGet(nameOrAlias, out let entry) && entry != nil {
            return values[entry.Ordinal]
        }
        return false
    }

    public func TryGetValue(nameOrAlias string?, out value bool) bool {
        if FeatureFlagCatalog.TryGet(nameOrAlias, out let entry) && entry != nil {
            value = values[entry.Ordinal]
            return true
        }
        value = false
        return false
    }

    public func ToDictionary() IReadOnlyDictionary[string, bool] {
        let result = Dictionary[string, bool](FeatureFlagCatalog.Count, StringComparer.OrdinalIgnoreCase)
        for entry in FeatureFlagCatalog.Entries {
            result[entry.Name] = values[entry.Ordinal]
        }
        return result
    }
}

// Deterministic three-step feature-flag resolver (13 §4.3).
public shared class FeatureFlagResolver {
    public func ResolveProviderGates(settings FeatureFlagSettingsInput?) RuntimeProviderGates {
        return RuntimeProviderGates.Resolve(settings)
    }

    public func Resolve(
        runtimeGates RuntimeProviderGates? = nil,
        isExperimentalMode bool = false,
        hostBaseMap IReadOnlyDictionary[string, bool]? = nil,
        settings FeatureFlagSettingsInput? = nil,
        sessionOverrides IReadOnlyDictionary[string, bool]? = nil,
        revision int64 = 0L
    ) FeatureFlagSnapshot {
        let values = [FeatureFlagCatalog.Count]bool

        // Step 1: built-in defaults resolved against experimental mode, OR a host-supplied base map (13 §4.3).
        if let baseMap = hostBaseMap {
            ApplyNonGateMap(values, baseMap)
        } else {
            for entry in FeatureFlagCatalog.Entries {
                values[entry.Ordinal] = entry.ResolveDefault(isExperimentalMode)
            }
        }

        // Step 2: settings input map (structured settings, enabledFeatureFlags, managed policy).
        if let step2 = settings {
            if let memoryEnabled = step2.MemoryEnabled {
                SetKnownNonGate(values, "galaxy-feature-agentic-memory-disabled", !memoryEnabled)
            }
            if let toolSearch = step2.ToolSearch {
                SetKnownNonGate(values, "TOOL_SEARCH", toolSearch)
                SetKnownNonGate(values, "TOOL_SEARCH_DISABLED", !toolSearch)
            }
            if let contextTools = step2.ContextManagementTools {
                SetKnownNonGate(values, "CONTEXT_MANAGEMENT_TOOLS", contextTools)
            }
            if let subagentContextTools = step2.SubagentsContextManagementTools {
                SetKnownNonGate(values, "CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS", subagentContextTools)
            }

            ApplyNonGateMap(values, step2.EnabledFeatureFlags)
            if step2.ManagedPolicyStatus != ManagedPolicyStatus.Undetermined &&
               (step2.ManagedPolicyStatus == ManagedPolicyStatus.Valid || step2.ManagedFeatureFlags.Count > 0) {
                ApplyNonGateMap(values, step2.ManagedFeatureFlags)
            }
        }

        // Step 3: explicit per-session overrides (aliases act on canonical flags; unknown names and runtime gates ignored).
        if let overrides = sessionOverrides {
            ApplyNonGateMap(values, overrides)
        }

        // Runtime-scope provider gates always come exclusively from RuntimeProviderGates (steps 1–2 only).
        let effectiveGates = runtimeGates ?? RuntimeProviderGates.Resolve(settings)
        SetRuntimeGate(values, FeatureFlagCatalog.GitHubCopilotProvider, effectiveGates.GitHubCopilotProvider)
        SetRuntimeGate(values, FeatureFlagCatalog.ClaudeAgentProvider, effectiveGates.ClaudeAgentProvider)

        return FeatureFlagSnapshot(values, revision)
    }

    private func SetKnownNonGate(values []bool, canonicalName string, enabled bool) {
        if FeatureFlagCatalog.TryGet(canonicalName, out let entry) && entry != nil && !entry.IsRuntimeScope {
            values[entry.Ordinal] = enabled
        }
    }

    private func SetRuntimeGate(values []bool, canonicalName string, enabled bool) {
        if FeatureFlagCatalog.TryGet(canonicalName, out let entry) && entry != nil && entry.IsRuntimeScope {
            values[entry.Ordinal] = enabled
        }
    }

    // Applies aliases before canonical names so mixed maps containing both are deterministic.
    private func ApplyNonGateMap(values []bool, entries IReadOnlyDictionary[string, bool]) {
        if entries.Count == 0 {
            return
        }
        var canonicalOverrides List[(FeatureFlagEntry, bool)]? = nil
        for kv in entries {
            if !FeatureFlagCatalog.TryGet(kv.Key, out let entry) || entry == nil || entry.IsRuntimeScope {
                continue
            }
            if string.Equals(kv.Key, entry.Name, StringComparison.OrdinalIgnoreCase) {
                if canonicalOverrides == nil {
                    canonicalOverrides = List[(FeatureFlagEntry, bool)]()
                }
                canonicalOverrides.Add((entry, kv.Value))
            } else {
                values[entry.Ordinal] = kv.Value
            }
        }
        if let canonical = canonicalOverrides {
            for item in canonical {
                values[item.Item1.Ordinal] = item.Item2
            }
        }
    }
}

// Live session feature-flag service with revision counter, ordered observer notifications,
// idempotent disposal, and immutable model-run snapshot capture (13 §4.4, §4.5).
public class FeatureFlagService : IDisposable {
    private class ObserverSubscription : IDisposable {
        private let owner FeatureFlagService
        internal let Callback Action[FeatureFlagSnapshot]
        private var disposed int32 = 0

        internal init(owner FeatureFlagService, callback Action[FeatureFlagSnapshot]) {
            this.owner = owner
            Callback = callback
        }

        internal prop IsActive bool -> Volatile.Read(in disposed) == 0

        public func Dispose() {
            if Interlocked.Exchange(ref disposed, 1) == 0 {
                owner.RemoveObserver(this)
            }
        }
    }

    private let gate object = Object()
    private let runtimeGates RuntimeProviderGates
    private let isCurrentService Func[bool]?
    private let sessionOverrides Dictionary[string, bool] = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
    private let observers List[ObserverSubscription] = List[ObserverSubscription]()
    private let pendingNotifications Queue[FeatureFlagSnapshot] = Queue[FeatureFlagSnapshot]()
    private var drainingNotifications bool = false
    private var isExperimentalMode bool
    private var hostBaseMap IReadOnlyDictionary[string, bool]?
    private var settings FeatureFlagSettingsInput
    private var revision int64 = 0L
    private var currentSnapshot FeatureFlagSnapshot
    private var disposed bool = false

    public init(
        runtimeGates RuntimeProviderGates? = nil,
        isExperimentalMode bool = false,
        hostBaseMap IReadOnlyDictionary[string, bool]? = nil,
        settings FeatureFlagSettingsInput? = nil,
        initialOverrides IReadOnlyDictionary[string, bool]? = nil,
        isCurrentService Func[bool]? = nil
    ) {
        let resolvedSettings = settings ?? FeatureFlagSettingsInput.Empty
        this.runtimeGates = runtimeGates ?? RuntimeProviderGates.Resolve(resolvedSettings)
        this.isExperimentalMode = isExperimentalMode
        this.hostBaseMap = CopyOptionalMap(hostBaseMap)
        this.settings = resolvedSettings
        this.isCurrentService = isCurrentService
        if let initial = initialOverrides {
            MergeOverridesLocked(initial)
        }
        currentSnapshot = FeatureFlagResolver.Resolve(
            this.runtimeGates,
            this.isExperimentalMode,
            this.hostBaseMap,
            this.settings,
            sessionOverrides,
            revision
        )
    }

    public prop Revision int64 {
        get {
            lock gate {
                return revision
            }
        }
    }

    public prop RuntimeGates RuntimeProviderGates -> runtimeGates

    public func IsEnabled(nameOrAlias string?) bool {
        return CaptureModelRunSnapshot().IsEnabled(nameOrAlias)
    }

    public func TryGetValue(nameOrAlias string?, out value bool) bool {
        return CaptureModelRunSnapshot().TryGetValue(nameOrAlias, out value)
    }

    // Returns the current immutable snapshot; subsequent per-session overrides never mutate it.
    public func CaptureModelRunSnapshot() FeatureFlagSnapshot {
        lock gate {
            return currentSnapshot
        }
    }

    public func Subscribe(observer Action[FeatureFlagSnapshot]) IDisposable {
        ArgumentNullException.ThrowIfNull(observer, "observer")
        let sub = ObserverSubscription(this, observer)
        lock gate {
            if !disposed {
                observers.Add(sub)
            }
        }
        return sub
    }

    public func SetOverride(nameOrAlias string, enabled bool) FeatureFlagSnapshot {
        ArgumentNullException.ThrowIfNull(nameOrAlias, "nameOrAlias")
        let batch = Dictionary[string, bool](1, StringComparer.OrdinalIgnoreCase)
        batch[nameOrAlias] = enabled
        return ApplyOverrides(batch)
    }

    public func ApplyOverrides(overrides IReadOnlyDictionary[string, bool]) FeatureFlagSnapshot {
        ArgumentNullException.ThrowIfNull(overrides, "overrides")
        var snapshot FeatureFlagSnapshot? = nil
        var shouldDrain = false
        lock gate {
            if disposed {
                throw ObjectDisposedException("FeatureFlagService")
            }
            let changed = MergeOverridesLocked(overrides)
            if !changed {
                return currentSnapshot
            }
            revision += 1L
            currentSnapshot = FeatureFlagResolver.Resolve(
                runtimeGates,
                isExperimentalMode,
                hostBaseMap,
                settings,
                sessionOverrides,
                revision
            )
            snapshot = currentSnapshot
            if observers.Count > 0 {
                pendingNotifications.Enqueue(currentSnapshot)
                if !drainingNotifications {
                    drainingNotifications = true
                    shouldDrain = true
                }
            }
        }
        if shouldDrain {
            DrainNotifications()
        }
        return snapshot!!
    }

    public func UpdateSettings(updatedSettings FeatureFlagSettingsInput) FeatureFlagSnapshot {
        ArgumentNullException.ThrowIfNull(updatedSettings, "updatedSettings")
        var snapshot FeatureFlagSnapshot? = nil
        var shouldDrain = false
        lock gate {
            if disposed {
                throw ObjectDisposedException("FeatureFlagService")
            }
            settings = updatedSettings
            revision += 1L
            currentSnapshot = FeatureFlagResolver.Resolve(
                runtimeGates,
                isExperimentalMode,
                hostBaseMap,
                settings,
                sessionOverrides,
                revision
            )
            snapshot = currentSnapshot
            if observers.Count > 0 {
                pendingNotifications.Enqueue(currentSnapshot)
                if !drainingNotifications {
                    drainingNotifications = true
                    shouldDrain = true
                }
            }
        }
        if shouldDrain {
            DrainNotifications()
        }
        return snapshot!!
    }

    public func Dispose() {
        lock gate {
            if disposed {
                return
            }
            disposed = true
            observers.Clear()
            pendingNotifications.Clear()
        }
    }

    private func RemoveObserver(subscription ObserverSubscription) {
        lock gate {
            let _ = observers.Remove(subscription)
        }
    }

    private func IsDisposed() bool {
        lock gate {
            return disposed
        }
    }

    // Drains queued snapshots strictly in commit revision order outside the state lock,
    // preventing both concurrent and reentrant updates from inverting observer notifications.
    private func DrainNotifications() {
        var released = false
        try {
            while true {
                var nextSnapshot FeatureFlagSnapshot? = nil
                var listeners []ObserverSubscription = Array.Empty[ObserverSubscription]()
                lock gate {
                    if disposed || pendingNotifications.Count == 0 {
                        pendingNotifications.Clear()
                        drainingNotifications = false
                        released = true
                        return
                    }
                    nextSnapshot = pendingNotifications.Dequeue()
                    if observers.Count > 0 {
                        listeners = observers.ToArray()
                    }
                }
                if let snap = nextSnapshot {
                    PublishIfCurrent(snap, listeners)
                }
            }
        } finally {
            if !released {
                lock gate {
                    if disposed {
                        pendingNotifications.Clear()
                    }
                    drainingNotifications = false
                }
            }
        }
    }

    private func PublishIfCurrent(snapshot FeatureFlagSnapshot, listeners []ObserverSubscription) {
        if listeners.Length == 0 || IsDisposed() {
            return
        }
        if let check = isCurrentService {
            if !check() {
                return
            }
        }
        for listener in listeners {
            if !listener.IsActive || IsDisposed() {
                continue
            }
            if let check = isCurrentService {
                if !check() {
                    return
                }
            }
            listener.Callback(snapshot)
        }
    }

    private func MergeOverridesLocked(overrides IReadOnlyDictionary[string, bool]) bool {
        var changed = false
        var canonicalOverrides List[(FeatureFlagEntry, bool)]? = nil
        for kv in overrides {
            if !FeatureFlagCatalog.TryGet(kv.Key, out let entry) || entry == nil || entry.IsRuntimeScope {
                continue
            }
            if string.Equals(kv.Key, entry.Name, StringComparison.OrdinalIgnoreCase) {
                if canonicalOverrides == nil {
                    canonicalOverrides = List[(FeatureFlagEntry, bool)]()
                }
                canonicalOverrides.Add((entry, kv.Value))
            } else {
                if !sessionOverrides.TryGetValue(entry.Name, out let existing) || existing != kv.Value {
                    sessionOverrides[entry.Name] = kv.Value
                    changed = true
                }
            }
        }
        if let canonical = canonicalOverrides {
            for item in canonical {
                if !sessionOverrides.TryGetValue(item.Item1.Name, out let existing) || existing != item.Item2 {
                    sessionOverrides[item.Item1.Name] = item.Item2
                    changed = true
                }
            }
        }
        return changed
    }

    private func CopyOptionalMap(source IReadOnlyDictionary[string, bool]?) IReadOnlyDictionary[string, bool]? {
        if source == nil {
            return nil
        }
        let copy = Dictionary[string, bool](source.Count, StringComparer.OrdinalIgnoreCase)
        for kv in source {
            if kv.Key != nil {
                copy[kv.Key] = kv.Value
            }
        }
        return copy
    }
}
