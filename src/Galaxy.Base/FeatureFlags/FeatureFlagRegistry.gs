package Galaxy.Base.FeatureFlags

import System
import System.Collections.Generic
import System.Collections.Immutable

// Immutable process-scope view of built-feature flag marks.
// User-facing flag lists return ONLY marked entries; unmarked catalog rows remain internal
// while still resolving normally through FeatureFlagResolver.
public class FeatureFlagRegistry {
    private let markedMask []bool
    private let markedEntries ImmutableArray[FeatureFlagEntry]
    private let markedExperimentalEntries ImmutableArray[FeatureFlagEntry]

    private init(
        markedMask []bool,
        markedEntries ImmutableArray[FeatureFlagEntry],
        markedExperimentalEntries ImmutableArray[FeatureFlagEntry]
    ) {
        this.markedMask = markedMask
        this.markedEntries = markedEntries
        this.markedExperimentalEntries = markedExperimentalEntries
    }

    public func IsMarked(nameOrAlias string?) bool {
        if FeatureFlagCatalog.TryGet(nameOrAlias, out let entry) && entry != nil {
            return markedMask[entry.Ordinal]
        }
        return false
    }

    public func MarkedFlags() IReadOnlyList[FeatureFlagEntry] -> markedEntries

    public func UserFacingFlags() IReadOnlyList[FeatureFlagEntry] -> markedEntries

    public func UserFacingExperimentalFlags() IReadOnlyList[FeatureFlagEntry] -> markedExperimentalEntries

    // Internal catalog resolution covers every known flag regardless of mark state.
    public func TryGetCatalogEntry(nameOrAlias string?, out entry FeatureFlagEntry?) bool {
        return FeatureFlagCatalog.TryGet(nameOrAlias, out entry)
    }

    shared {
        public let Empty FeatureFlagRegistry = Create(Array.Empty[string]())

        public func Create(markedFlagNames IEnumerable[string]) FeatureFlagRegistry {
            ArgumentNullException.ThrowIfNull(markedFlagNames, "markedFlagNames")
            let mask = [FeatureFlagCatalog.Count]bool
            for raw in markedFlagNames {
                let entry = FeatureFlagCatalog.GetRequired(raw)
                mask[entry.Ordinal] = true
            }
            let marked = ImmutableArray.CreateBuilder[FeatureFlagEntry]()
            let experimental = ImmutableArray.CreateBuilder[FeatureFlagEntry]()
            for entry in FeatureFlagCatalog.Entries {
                if mask[entry.Ordinal] {
                    marked.Add(entry)
                    if entry.Availability == FeatureFlagAvailability.Experimental {
                        experimental.Add(entry)
                    }
                }
            }
            return FeatureFlagRegistry(mask, marked.ToImmutable(), experimental.ToImmutable())
        }
    }
}
