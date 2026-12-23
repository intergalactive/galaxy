package Galaxy.Runtime.Tools

import System.Collections.Generic

public enum ToolNameValidation {
    Valid, TooLong, InvalidCharacters
}

public shared class ToolNames {
    public func Validate(name string) ToolNameValidation {
        if name.Length > 64 { return ToolNameValidation.TooLong }
        if name.Length == 0 { return ToolNameValidation.InvalidCharacters }
        for character in name {
            if !(character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' ||
                character >= '0' && character <= '9' || character == '_' || character == '-') {
                return ToolNameValidation.InvalidCharacters
            }
        }
        return ToolNameValidation.Valid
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
