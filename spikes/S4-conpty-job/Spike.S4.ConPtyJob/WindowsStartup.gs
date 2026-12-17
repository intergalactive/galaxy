package Spike.S4.ConPtyJob

import System
import System.Collections.Generic
import System.Runtime.InteropServices
import System.Text

public shared class WindowsStartup {
    public func StartupInfo(attributeList nint) StartupInfoExW {
        var startup = default(StartupInfoExW)
        startup.StartupInfo.Cb = uint32(Marshal.SizeOf[StartupInfoExW]())
        startup.AttributeList = attributeList
        // Even with inheritance disabled, Windows can duplicate the host's
        // redirected stdio into a console child. Explicit INVALID_HANDLE_VALUE
        // lets ConPTY supply all three streams; piped launches replace them.
        startup.StartupInfo.Flags = Native.StartfUseStdHandles
        startup.StartupInfo.StdInput = IntPtr(-1)
        startup.StartupInfo.StdOutput = IntPtr(-1)
        startup.StartupInfo.StdError = IntPtr(-1)
        return startup
    }

    public func Size(width int32, height int32) Coord {
        var size = default(Coord)
        size.X = int16(width)
        size.Y = int16(height)
        return size
    }

    public func CommandLine(executable string, arguments []string) string {
        ArgumentException.ThrowIfNullOrWhiteSpace(executable)
        let text = StringBuilder()
        AppendArgument(text, executable)
        for arg in arguments {
            let _ = text.Append(' ')
            AppendArgument(text, arg)
        }
        return text.ToString()
    }

    private func AppendArgument(text StringBuilder, arg string) {
        if arg.Contains('\0') {
            throw ArgumentException("A Windows command line cannot contain NUL.")
        }
        if arg.Length > 0 && arg.IndexOfAny([]char{' ', '\t', '\n', '\r', '\v', '"'}) < 0 {
            let _ = text.Append(arg)
            return
        }
        let _ = text.Append('"')
        var slashes = 0
        for ch in arg {
            if ch == '\\' {
                slashes += 1
                continue
            }
            // Double runs before a quote (including the closing delimiter) only.
            let count = if ch == '"' { 2 * slashes + 1 } else { slashes }
            let _ = text.Append('\\', count).Append(ch)
            slashes = 0
        }
        let _ = text.Append('\\', 2 * slashes).Append('"')
    }

    public func EnvironmentBlock(environment IDictionary[string, string]) string {
        let keys = List[string](environment.Keys)
        keys.Sort(StringComparer.OrdinalIgnoreCase)
        let text = StringBuilder()
        var previous = ""
        for key in keys {
            let value = environment[key]
            if key.Length == 0 || key.Contains('=') || key.Contains('\0') || value.Contains('\0') ||
               StringComparer.OrdinalIgnoreCase.Equals(previous, key) {
                throw ArgumentException("Invalid or duplicate Windows environment key or embedded NUL.")
            }
            let _ = text.Append(key).Append('=').Append(value).Append('\0')
            previous = key
        }
        if keys.Count == 0 {
            return "\0\0"
        }
        return text.Append('\0').ToString()
    }
}
