package Galaxy.Base.IO

import System

public shared class GitWildMatch {
    // Callers apply their rule grammar; this only matches a slash-separated path.
    public func Matches(pattern string, path string) bool {
        let anchored = pattern.StartsWith('/')
        let rule = if anchored { pattern.Substring(1) } else { pattern }
        if rule.Length == 0 { return false }
        let candidate = if anchored || rule.Contains('/') { path } else { path.Substring(path.LastIndexOf('/') + 1) }
        if let compiled = GlobProgram.Compile(GlobProgram.Utf8Units(rule), git: true) {
            return compiled.Matches(GlobProgram.Utf8Units(candidate).AsSpan())
                ?? throw GlobMatchBudgetExceededException()
        }
        return false
    }
}
