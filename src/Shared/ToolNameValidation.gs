package Galaxy.Shared

internal enum ToolNameValidation {
    Valid, TooLong, InvalidCharacters
}

internal shared class ToolNames {
    internal func Validate(name string) ToolNameValidation {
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
}
