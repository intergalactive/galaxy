package Galaxy.Base.Strings

public shared class ShellDiagnosticStrings {
    public func EnvironmentCollision(key string) string ->
        "Several process environment names map to $key; the first in ordinal order is kept."
    public prop DrainCutoff string -> "Shell output may be incomplete: the post-exit drain reached its deadline."
    public prop LogUnavailable string -> "Could not open the shell log."
    public prop PublicationFailed string -> "Could not publish shell output."
    public prop LifecyclePublicationFailed string -> "Could not publish a shell lifecycle change."
    public prop UntilTooLong string -> "The pattern exceeds 200 characters."
    public prop UnsafeKill string -> "Shell termination commands must target explicit PIDs and cannot target the runtime or its ancestors."
}
