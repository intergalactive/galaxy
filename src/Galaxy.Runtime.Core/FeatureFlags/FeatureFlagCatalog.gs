package Galaxy.Runtime.Core

import System
import System.Collections.Immutable
import System.IO

public enum FeatureFlagAvailability { Off, On, Experimental }

public sealed class FeatureFlagDefinition {
    public let Name string
    public let Aliases ImmutableArray[string]
    public let Availability FeatureFlagAvailability
    public let ExperimentalDescription string?

    internal init(name string, aliases ImmutableArray[string], availability FeatureFlagAvailability, description string?) {
        Name = name
        Aliases = aliases
        Availability = availability
        ExperimentalDescription = description
    }
}

internal shared class FeatureFlagCatalog {
    internal let Entries ImmutableArray[FeatureFlagDefinition] = Load()
    private let names ImmutableDictionary[string, FeatureFlagDefinition] = Index()

    internal func Find(name string) FeatureFlagDefinition? {
        return if names.TryGetValue(name, out let flag) { flag } else { nil }
    }

    private func Load() ImmutableArray[FeatureFlagDefinition] {
        using let stream = typeof(FeatureFlagDefinition).Assembly.GetManifestResourceStream("Galaxy.FeatureFlags.catalog")
            ?? throw InvalidOperationException("The feature-flag catalog resource is missing.")
        using let reader = StreamReader(stream)
        let entries = ImmutableArray.CreateBuilder[FeatureFlagDefinition]()
        while let line = reader.ReadLine() {
            if line.Length == 0 || line.StartsWith('#') {
                continue
            }
            let columns = line.Split('|')
            if columns.Length != 4 || columns[0].Length == 0 {
                throw InvalidDataException("Invalid feature-flag catalog row: $line")
            }
            let availability = switch columns[2] {
                case "off": FeatureFlagAvailability.Off
                case "on": FeatureFlagAvailability.On
                case "experimental": FeatureFlagAvailability.Experimental
                default: throw InvalidDataException("Invalid feature-flag availability: ${columns[2]}")
            }
            let aliases = if columns[1].Length == 0 { ImmutableArray[string].Empty }
                          else { ImmutableArray.CreateRange(columns[1].Split(',')) }
            let description = if columns[3].Length == 0 { nil } else { columns[3] }
            entries.Add(FeatureFlagDefinition(columns[0], aliases, availability, description))
        }
        return entries.ToImmutable()
    }

    private func Index() ImmutableDictionary[string, FeatureFlagDefinition] {
        let index = ImmutableDictionary.CreateBuilder[string, FeatureFlagDefinition](StringComparer.OrdinalIgnoreCase)
        for flag in Entries {
            index.Add(flag.Name, flag)
            for alias in flag.Aliases {
                index.Add(alias, flag)
            }
        }
        return index.ToImmutable()
    }
}
