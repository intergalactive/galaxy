package Galaxy.Base.IO

import System
import System.Diagnostics

// Paths, not patterns, use backslash as an alternative separator.
public shared class GlobPath {
    public func Normalize(path string) string {
        let normalized = path.Replace('\\', '/')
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
    public func IsMatch(path string) bool {
        if let compiled = program {
            let normalized = GlobPath.Normalize(path)
            let slash = normalized.LastIndexOf('/')
            let matched = compiled.Matches(normalized.AsSpan()) ||
                (slash >= 0 && compiled.Matches(normalized.AsSpan(slash + 1)))
            return matched != IsNegated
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
