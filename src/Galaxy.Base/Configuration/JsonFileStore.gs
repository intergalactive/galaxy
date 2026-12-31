package Galaxy.Base.Configuration

import Galaxy.Base.IO
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.ObjectModel
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public sealed class StaleConfigurationException(path string)
    : IOException("Configuration changed since it was read: '$path'.") {}

public sealed class InvalidConfigurationException(path string)
    : IOException("Cannot save invalid configuration: '$path'. Fix the file in an editor before saving.") {}

public sealed class JsonFileSnapshot : IConfigSection {
    public let Values IReadOnlyDictionary[string, JsonElement]
    public let Problems IReadOnlyList[ConfigurationProblem]
    internal let BaselineRevision int64
    internal let Owner object
    internal let Revisions IReadOnlyDictionary[string, int64]
    internal let CanWrite bool
    private let global bool

    internal init(values OrderedDictionary[string, JsonElement], problems List[ConfigurationProblem], owner object,
                  baselineRevision int64, revisions Dictionary[string, int64], canWrite bool, global bool) {
        Values = ReadOnlyDictionary[string, JsonElement](values)
        Problems = problems.AsReadOnly()
        Owner = owner
        BaselineRevision = baselineRevision
        Revisions = revisions
        CanWrite = canWrite
        this.global = global
    }

    public func Get(key string) JsonElement? {
        let name = if global { GlobalStateSchema.Normalize(key) ?? key } else { key }
        return if Values.TryGetValue(name, out let value) { value } else { nil }
    }
}

internal sealed class FileState {
    internal var Bytes ReadOnlyMemory[uint8]? = nil
    internal var Snapshot JsonFileSnapshot? = nil
    internal var Revision int64 = 0L
    internal var LeaseRevision Guid? = nil
    internal var LegacyIdentity (int64, int64, int64)? = nil
}

internal shared class FileStateRegistry {
    internal let Shared ConcurrentDictionary[string, FileState] =
        ConcurrentDictionary[string, FileState](AdvisoryFileLock.PathComparer)
    internal let Global ConcurrentDictionary[string, FileState] =
        ConcurrentDictionary[string, FileState](AdvisoryFileLock.PathComparer)
}

public sealed class JsonFileStore {
    private let path string
    private let clock TimeProvider
    private let global bool
    private let afterRead Action?
    private let settings SettingsNode?

    public init(path string, clock TimeProvider) {
        this.path = path
        this.clock = clock
        global = false
        afterRead = nil
        settings = nil
    }

    internal init(path string, clock TimeProvider, global bool, afterRead Action? = nil, settings SettingsNode? = nil) {
        this.path = path
        this.clock = clock
        this.global = global
        this.afterRead = afterRead
        this.settings = settings
    }

    public async func ReadAsync(cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        using let lease = await AdvisoryFileLock.AcquireObservationAsync(path, clock, cancellationToken).ConfigureAwait(false)
        let state = State(lease.TargetPath)
        let baseline = await AtomicFileRead.CaptureAsync(lease.TargetPath, clock, cancellationToken).ConfigureAwait(false)
        return Observe(lease.TargetPath, state, baseline, lease.ReadRevision())
    }

    // A nil argument removes a key; a JsonElement of kind Null stores JSON null.
    public func WriteKeyAsync(key string, value JsonElement?, cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        let edits = Dictionary[string, JsonElement?](StringComparer.Ordinal)
        edits.Add(key, value)
        return WriteKeysAsync(edits, cancellationToken)
    }

    public func WriteKeysAsync(edits IReadOnlyDictionary[string, JsonElement?],
                               cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        return MutateAsync((current, values) -> {
            let touched = HashSet[string](StringComparer.Ordinal)
            for entry in edits {
                let name = Canonical(entry.Key)
                if !touched.Add(name) { throw ArgumentException("Multiple edits name the same configuration key.") }
                Set(values, name, entry.Value)
            }
            return touched
        }, cancellationToken)
    }

    public func UpdateNestedEntryAsync(key string, entry string, value JsonElement?,
                                      cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        let name = Canonical(key)
        return MutateAsync((current, values) -> {
            let nested = if values.TryGetValue(name, out let old) { PersistenceJson.CopyObject(old) }
                else { OrderedDictionary[string, JsonElement](StringComparer.Ordinal) }
            Set(nested, entry, value)
            values[name] = PersistenceJson.EncodeElement(nested, settings?.Find(name))
            return []string{name}
        }, cancellationToken)
    }

    public func DeleteKeyIfUnchangedAsync(key string, expected JsonFileSnapshot,
                                          cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        let name = Canonical(key)
        return MutateAsync((current, values) -> {
            let old = expected.Get(name)
            let actual = current.Get(name)
            if !expected.CanWrite || !Object.ReferenceEquals(expected.Owner, current.Owner) ||
                KeyRevision(expected, name) != KeyRevision(current, name) ||
                (if old == nil || actual == nil { old != nil || actual != nil }
                 else { !JsonElement.DeepEquals(old.Value, actual.Value) }) {
                throw StaleConfigurationException(path)
            }
            let _ = values.Remove(name)
            return []string{name}
        }, cancellationToken)
    }

    public func ReplaceAsync(expected JsonFileSnapshot, replacement JsonElement,
                             cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        return MutateAsync((current, values) -> {
            if !Object.ReferenceEquals(current, expected) { throw StaleConfigurationException(path) }
            let touched = HashSet[string](values.Keys, StringComparer.Ordinal)
            let replacements = HashSet[string](StringComparer.Ordinal)
            values.Clear()
            for entry in PersistenceJson.CopyObject(replacement) {
                let name = Canonical(entry.Key)
                if !replacements.Add(name) { throw ArgumentException("Multiple members name the same configuration key.") }
                values.Add(name, entry.Value)
                let _ = touched.Add(name)
            }
            return touched
        }, cancellationToken)
    }

    internal async func MutateAsync(apply Func[JsonFileSnapshot, OrderedDictionary[string, JsonElement], IEnumerable[string]],
                                   cancellationToken CancellationToken) Task[JsonFileSnapshot] {
        using let lease = await AdvisoryFileLock.AcquireAsync(path, clock, cancellationToken).ConfigureAwait(false)
        let file = lease.TargetPath
        let state = State(file)
        let baseline = await AtomicFileRead.CaptureAsync(file, clock, cancellationToken).ConfigureAwait(false)
        let current = Observe(file, state, baseline, lease.ReadRevision())
        if !current.CanWrite { throw InvalidConfigurationException(file) }
        afterRead?.Invoke()
        let values = OrderedDictionary[string, JsonElement](current.Values, StringComparer.Ordinal)
        let touched = apply(current, values)
        if global {
            for entry in values.ToArray() {
                let normalized = GlobalStateSchema.Validate(entry.Key, entry.Value)
                if normalized == nil { throw InvalidConfigurationException(file) }
                values[entry.Key] = normalized.Value
            }
        }
        let bytes = ReadOnlyMemory[uint8](PersistenceJson.Encode(values, settings))
        let revisions = Dictionary[string, int64](current.Revisions, StringComparer.Ordinal)
        let revision = state.Revision + 1L
        for key in touched { revisions[key] = revision }
        let committed = Parse(file, state, bytes, current.BaselineRevision, revisions)
        if !committed.CanWrite { throw InvalidConfigurationException(file) }
        cancellationToken.ThrowIfCancellationRequested()
        // Persist the token first: an interrupted write may invalidate a receipt,
        // but must not publish the data while leaving the old token in place.
        let leaseRevision = lease.AdvanceRevision()
        AtomicFileWriter.WriteObserved(path, file, baseline, bytes)
        // After publication there is no cancellation point before refreshing the cache.
        state.Bytes = bytes
        state.Revision = revision
        state.LeaseRevision = leaseRevision
        state.LegacyIdentity = nil
        state.Snapshot = committed
        return committed
    }

    private func Observe(file string, state FileState, baseline AtomicFileBaseline?, leaseRevision Guid?) JsonFileSnapshot {
        let bytes = baseline?.Bytes
        // Until the first revision-aware write, an atomic replacement can still
        // be detected by its changed identity even if the bytes are the same.
        let legacyIdentity = if leaseRevision != nil && leaseRevision.Value == Guid.Empty { baseline?.Identity } else { nil }
        let cachedIdentity = state.LegacyIdentity
        let sameIdentity = if legacyIdentity == nil || cachedIdentity == nil {
            legacyIdentity == nil && cachedIdentity == nil
        } else { legacyIdentity.Value == cachedIdentity.Value }
        let cachedRevision = state.LeaseRevision
        let previous = state.Snapshot
        if previous != nil && leaseRevision != nil && cachedRevision != nil && cachedRevision.Value == leaseRevision.Value &&
            sameIdentity && SameBytes(bytes, state.Bytes) { return previous }
        let revision = state.Revision + 1L
        let revisions = Dictionary[string, int64](StringComparer.Ordinal)
        let snapshot = Parse(file, state, bytes, revision, revisions)
        state.Bytes = bytes
        state.Revision = revision
        state.LeaseRevision = leaseRevision
        state.LegacyIdentity = legacyIdentity
        state.Snapshot = snapshot
        return snapshot
    }

    private func Parse(file string, state FileState, bytes ReadOnlyMemory[uint8]?, revision int64,
                       revisions Dictionary[string, int64]) JsonFileSnapshot {
        let values = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        let problems = List[ConfigurationProblem]()
        let source = if global { ConfigurationSource.Local } else { ConfigurationSource.User }
        var valid = true
        if bytes != nil {
            let payload = PersistenceJson.WithoutBom(bytes.Value)
            try {
                using let json = PersistenceJson.ParseJsonc(payload)
                let root = json.RootElement.Clone()
                if root.ValueKind != JsonValueKind.Object { throw JsonException("Expected a JSON object.") }
                let seen = if global { HashSet[string](StringComparer.Ordinal) } else { nil }
                for entry in root.EnumerateObject() {
                    let key = PersistenceJson.DecodeName(entry)
                    let name = if global { GlobalStateSchema.Normalize(key) } else { nil }
                    if name == nil {
                        if global { problems.Add(ConfigurationProblem(ConfigurationProblemCodes.UnknownKey, source, file, key)) }
                        values[key] = entry.Value
                    } else {
                        let normalized = GlobalStateSchema.Validate(name, entry.Value)
                        if !seen!!.Add(name) || normalized == nil {
                            let _ = values.Remove(name)
                            problems.Add(ConfigurationProblem(ConfigurationProblemCodes.InvalidValue, source, file, name))
                            valid = false
                        } else {
                            values.Add(name, normalized.Value)
                        }
                    }
                }
            } catch (e JsonException) {
                values.Clear()
                if global || !PersistenceJson.IsTriviaOnly(payload.Span) {
                    problems.Add(ConfigurationProblem(ConfigurationProblemCodes.MalformedFile, source, file, nil, e.LineNumber, e.BytePositionInLine))
                    valid = false
                }
            } catch (InvalidOperationException) {
                values.Clear()
                problems.Add(ConfigurationProblem(ConfigurationProblemCodes.MalformedFile, source, file, nil))
                valid = false
            }
        }
        return JsonFileSnapshot(values, problems, state, revision, revisions, valid, global)
    }

    private func State(file string) FileState ->
        (if global { FileStateRegistry.Global } else { FileStateRegistry.Shared }).GetOrAdd(file, (_) -> FileState())

    private func Canonical(key string) string -> if global { GlobalStateSchema.Normalize(key) ?? key } else { key }

    private func Set(values OrderedDictionary[string, JsonElement], key string, value JsonElement?) {
        if value == nil { let _ = values.Remove(key) }
        else { values[key] = value.Value.Clone() }
    }

    private func SameBytes(a ReadOnlyMemory[uint8]?, b ReadOnlyMemory[uint8]?) bool ->
        if a == nil || b == nil { a == nil && b == nil } else { a.Value.Span.SequenceEqual(b.Value.Span) }

    private func KeyRevision(snapshot JsonFileSnapshot, key string) int64 ->
        if snapshot.Revisions.TryGetValue(key, out let revision) { revision } else { snapshot.BaselineRevision }
}
