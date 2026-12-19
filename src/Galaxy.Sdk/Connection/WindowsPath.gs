package Galaxy.Sdk

import System

internal shared class WindowsPath {
    internal func HasAbsoluteRoot(path string) bool {
        if HasDriveRoot(path, 0) {
            return true
        }
        if path.Length < 3 || !IsSeparator(path[0]) || !IsSeparator(path[1]) {
            return false
        }
        if path.StartsWith("\\\\?\\", StringComparison.Ordinal) {
            // Extended paths do not support forward-slash normalization.
            if path.IndexOf('/') >= 0 {
                return false
            }
            if path.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase) {
                return HasUncRoot(path, 8)
            }
            return HasDriveRoot(path, 4) || HasVolumeRoot(path)
        }
        if path.Length >= 4 && (path[2] == '?' || path[2] == '.') && IsSeparator(path[3]) {
            return false
        }
        return HasUncRoot(path, 2)
    }

    private func HasVolumeRoot(path string) bool {
        let prefix = "\\\\?\\Volume"
        let guidLength = 38
        let rootEnd = prefix.Length + guidLength
        if path.Length <= rootEnd || path[rootEnd] != '\\' ||
            !path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) {
            return false
        }
        let text = path.Substring(prefix.Length, guidLength)
        return Guid.TryParseExact(text, "B", out let guid) &&
            string.Equals(text, guid.ToString("B"), StringComparison.OrdinalIgnoreCase)
    }

    private func HasDriveRoot(path string, start int32) bool {
        if path.Length < start + 3 || path[start + 1] != ':' || !IsSeparator(path[start + 2]) {
            return false
        }
        let drive = path[start]
        return (drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z')
    }

    private func HasUncRoot(path string, start int32) bool {
        for var end = start; end < path.Length; end++ {
            if IsSeparator(path[end]) {
                return end > start && end + 1 < path.Length && !IsSeparator(path[end + 1])
            }
        }
        return false
    }

    private func IsSeparator(value char) bool -> value == '\\' || value == '/'
}
