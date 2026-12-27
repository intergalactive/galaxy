package Galaxy.Runtime.Core.Prompts

internal shared class PromptXml {
    internal func Text(value string) string -> value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;")

    internal func Attribute(value string) string -> Text(value).Replace("\"", "&quot;").Replace("'", "&apos;")
}
