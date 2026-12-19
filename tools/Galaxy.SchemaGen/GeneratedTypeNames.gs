package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO

internal class GeneratedTypeNames {
    private let owner string
    private let members HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private let parameters Dictionary[string, HashSet[string]] = Dictionary[string, HashSet[string]](StringComparer.Ordinal)

    internal init(owner string) {
        this.owner = owner
        let _ = members.Add(owner)
    }

    internal func Member(name string) string {
        if !members.Add(name) {
            throw InvalidDataException("Duplicate generated member '$owner.$name'.")
        }
        return name
    }

    internal func ReserveMembers(names []string) {
        for name in names { let _ = Member(name) }
    }

    internal func Parameter(callable string, name string) string {
        let names = parameters.GetValueOrDefault(callable) ?? HashSet[string](StringComparer.Ordinal)
        let _ = parameters.TryAdd(callable, names)
        if !names.Add(name) {
            throw InvalidDataException("Duplicate generated parameter '$name' in '$owner.$callable'.")
        }
        return name
    }

    internal func ReserveParameters(callable string, names []string) {
        for name in names { let _ = Parameter(callable, name) }
    }
}
