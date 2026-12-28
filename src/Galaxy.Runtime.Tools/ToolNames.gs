package Galaxy.Runtime.Tools

import SharedToolNames = Galaxy.Shared.ToolNames
import SharedToolNameValidation = Galaxy.Shared.ToolNameValidation
import System.Collections.Generic

public enum ToolNameValidation {
    Valid, TooLong, InvalidCharacters
}

public shared class ToolNames {
    public func Validate(name string) ToolNameValidation ->
        switch SharedToolNames.Validate(name) {
            case SharedToolNameValidation.Valid: ToolNameValidation.Valid
            case SharedToolNameValidation.TooLong: ToolNameValidation.TooLong
            default: ToolNameValidation.InvalidCharacters
        }

    public func BuiltinNamesMatch(first string, second string) bool -> first == second || SearchAlias(first) == second

    public func ResolveOffered(name string, offered IReadOnlyList[ToolMetadataEntry]) ToolMetadataEntry? {
        var alias ToolMetadataEntry? = nil
        for entry in offered {
            if entry.Name == name { return entry }
            if entry.Source == ToolSource.Builtin && BuiltinNamesMatch(name, entry.Name) { alias = entry }
        }
        return alias
    }

    private func SearchAlias(name string) string? -> switch name {
        case "grep": "rg"
        case "rg": "grep"
        default: nil
    }
}
