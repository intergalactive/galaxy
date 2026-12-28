package Galaxy.Base.IO

import System
import System.Diagnostics

public class GlobMatchBudgetExceededException : InvalidOperationException {
    public init() : base("The glob match exceeded its work budget.") {}
}

// Only paths explicitly identified as Windows spellings use backslash as a separator.
public shared class GlobPath {
    public func Normalize(path string, windowsSeparators bool = false) string {
        let normalized = windowsSeparators ? path.Replace('\\', '/') : path
        return normalized.StartsWith("./", StringComparison.Ordinal) ? normalized.Substring(2) : normalized
    }
}

public class GlobPattern {
    private let program GlobProgram?
    public prop IsNegated bool
    public prop IsValid bool -> program != nil

    private init(program GlobProgram?, negated bool) {
        this.program = program
        IsNegated = negated
    }

    // A negated pattern inverts the combined path/basename result, but never an invalid pattern.
    // Throws GlobMatchBudgetExceededException if the combined result cannot be decided.
    public func IsMatch(path string, windowsSeparators bool = false) bool ->
        Match(path, windowsSeparators, true)

    // Used for rules anchored to the path relative to their declaring directory.
    public func IsPathMatch(path string, windowsSeparators bool = false) bool ->
        Match(path, windowsSeparators, false)

    private func Match(path string, windowsSeparators bool, matchBasename bool) bool {
        if let compiled = program {
            let normalized = GlobPath.Normalize(path, windowsSeparators)
            let full = compiled.Matches(normalized.AsSpan())
            if full == true { return !IsNegated }
            let slash = if matchBasename { normalized.LastIndexOf('/') } else { -1 }
            let basename = slash < 0 ? false : compiled.Matches(normalized.AsSpan(slash + 1))
            if basename == true { return !IsNegated }
            if full == nil || basename == nil { throw GlobMatchBudgetExceededException() }
            return IsNegated
        }
        return false
    }

    shared {
        public func Compile(pattern string, warn Action[string]? = nil) GlobPattern {
            let leadingDot = pattern.StartsWith("./", StringComparison.Ordinal)
            let normalized = leadingDot ? pattern.Substring(2) : pattern
            var start = 0
            while start < normalized.Length && normalized[start] == '!' { start++ }
            let body = normalized.Substring(start)
            let compiled = GlobProgram.Compile(
                !leadingDot && body.StartsWith("./", StringComparison.Ordinal) ? body.Substring(2) : body, false)
            if compiled == nil { Warn("Malformed glob pattern; it will not match.", warn) }
            return GlobPattern(compiled, start % 2 != 0)
        }

        internal func Warn(message string, warn Action[string]?) {
            if warn != nil { warn(message) }
            else { Trace.TraceWarning(message) }
        }
    }
}
