package Galaxy.Runtime.Core

import Galaxy.Base.FeatureFlags
import System
import System.Collections.Generic

public class MissingRequiredSeamException : InvalidOperationException {
    internal init(missing List[string]) : base("Missing required seams: ${string.Join(", ", missing)}") { }
}

internal class RegistrationState {
    internal let Missing List[string] = List[string]()
    internal let Registrations List[string] = List[string]()
    private let markedFlags List[string] = List[string]()
    private var featureFlags FeatureFlagRegistry = FeatureFlagRegistry.Empty
    private var built bool = false

    internal prop FeatureFlags FeatureFlagRegistry {
        get {
            RequireBuilt()
            return featureFlags
        }
    }

    internal func Record(name string, provider IFeatureHook) {
        if built {
            throw InvalidOperationException("Cannot register $name after startup.")
        }
        ArgumentNullException.ThrowIfNull(provider)
        ArgumentException.ThrowIfNullOrWhiteSpace(provider.FeatureId)
        let pendingFlags = List[string]()
        if provider is IFeatureFlagConsumer consumer {
            let consumed = consumer.ConsumedFeatureFlags
            if consumed != nil {
                for flagName in consumed {
                    let entry = FeatureFlagCatalog.GetRequired(flagName)
                    pendingFlags.Add(entry.Name)
                }
            }
        }
        Registrations.Add("$name:${provider.FeatureId}")
        markedFlags.AddRange(pendingFlags)
        let _ = Missing.Remove(name)
    }

    internal func Build() {
        if Missing.Count != 0 {
            throw MissingRequiredSeamException(Missing)
        }
        featureFlags = FeatureFlagRegistry.Create(markedFlags)
        built = true
    }

    internal func RequireBuilt() {
        if !built {
            throw InvalidOperationException("Build the seam registry before lookup.")
        }
    }
}

internal class Binding[T] {
    internal let Value T

    internal init(value T) {
        Value = value
    }
}

public class SeamLookupResult[T] {
    private let binding Binding[T]?
    public let SeamName string
    public let ErrorCode int32?
    public prop IsCompiledOut bool -> binding == nil

    internal init(name string, binding Binding[T]?, errorCode int32? = nil) {
        SeamName = name
        this.binding = binding
        ErrorCode = errorCode
    }

    public prop Provider T {
        get {
            if let found = binding {
                return found.Value
            }
            throw InvalidOperationException("$SeamName is compiled out.")
        }
    }
}

internal class SingleSlot[T IFeatureHook] {
    private let state RegistrationState
    private let name string
    private var binding Binding[T]? = nil

    internal init(state RegistrationState, name string) {
        this.state = state
        this.name = name
    }

    internal func Register(value T) {
        if binding != nil {
            throw InvalidOperationException("Duplicate registration for $name.")
        }
        state.Record(name, value)
        binding = Binding[T](value)
    }

    internal func Lookup() SeamLookupResult[T] {
        state.RequireBuilt()
        return SeamLookupResult[T](name, binding)
    }
}

public class SingleRequired[T IFeatureHook] {
    private let slot SingleSlot[T]

    internal init(state RegistrationState, name string) {
        state.Missing.Add(name)
        slot = SingleSlot[T](state, name)
    }

    public func Register(value T) -> slot.Register(value)
    public func Lookup() T -> slot.Lookup().Provider
}

public class SingleOptional[T IFeatureHook] {
    private let slot SingleSlot[T]

    internal init(state RegistrationState, name string) {
        slot = SingleSlot[T](state, name)
    }

    public func Register(value T) -> slot.Register(value)
    public func Lookup() SeamLookupResult[T] -> slot.Lookup()
}

public class Many[T IFeatureHook] {
    private let state RegistrationState
    private let name string
    private let providers List[T] = List[T]()
    private let key Func[T, string]?

    internal init(state RegistrationState, name string, key Func[T, string]?) {
        this.state = state
        this.name = name
        this.key = key
    }

    public func Register(value T) {
        ArgumentNullException.ThrowIfNull(value)
        if let selector = key {
            let id = selector(value)
            ArgumentException.ThrowIfNullOrWhiteSpace(id)
            for existing in providers {
                if selector(existing) == id {
                    throw InvalidOperationException("Duplicate registration for $name '$id'.")
                }
            }
        }
        state.Record(name, value)
        providers.Add(value)
    }

    public func Lookup() IReadOnlyList[T] {
        state.RequireBuilt()
        return providers.AsReadOnly()
    }
}
