package Galaxy.Base.Strings

public shared class ShellDiagnosticStrings {
    public func EnvironmentCollision(key string) string ->
        "Several process environment names map to $key; the first in ordinal order is kept."
    public prop DrainCutoff string -> "Shell output may be incomplete: the post-exit drain reached its deadline."
    public prop LogUnavailable string -> "Could not open the shell log."
    public prop PublicationFailed string -> "Could not publish shell output."
}
