package Galaxy.Sdk

internal class ClientIdentity {
    internal prop EditorName string? { get; }
    internal prop EditorVersion string? { get; }
    internal prop ExtensionName string? { get; }
    internal prop ExtensionVersion string? { get; }

    private init(editorName string?, editorVersion string?, extensionName string?, extensionVersion string?) {
        EditorName = editorName
        EditorVersion = editorVersion
        ExtensionName = extensionName
        ExtensionVersion = extensionVersion
    }

    shared {
        internal func FromOptions(options GalaxyClientOptions) ClientIdentity? {
            let editorName = OmitEmpty(options.ApplicationName)
            let editorVersion = OmitEmpty(options.ApplicationVersion)
            let extensionName = OmitEmpty(options.IntegrationName)
            let extensionVersion = OmitEmpty(options.IntegrationVersion)
            if editorName == nil && editorVersion == nil && extensionName == nil && extensionVersion == nil {
                return nil
            }
            return ClientIdentity(editorName, editorVersion, extensionName, extensionVersion)
        }

        private func OmitEmpty(value string?) string? -> value == "" ? nil : value
    }
}
