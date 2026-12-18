package Galaxy.Bench

import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json

public data class TargetAdapter(
    Path string,
    Argv []string,
    ProbeFrame string,
    ReplyPredicate Func[string, bool],
    ShutdownTrigger string?,
    WorkingDirectory string?,
    Env Dictionary[string, string],
    ContentLength bool = false
) {
    shared {
        public func FromFile(path string) TargetAdapter {
            using let doc = JsonDocument.Parse(File.ReadAllText(path))
            let root = doc.RootElement
            let args = List[string]()
            if root.TryGetProperty("argv", out let argv) {
                for arg in argv.EnumerateArray() {
                    args.Add(arg.GetString()!!)
                }
            }
            let env = Dictionary[string, string]()
            if root.TryGetProperty("env", out let vars) {
                for item in vars.EnumerateObject() {
                    env.Add(item.Name, item.Value.GetString()!!)
                }
            }
            let frame = root.GetProperty("probeFrame").GetString()!!
            let reply = if root.TryGetProperty("replyPredicate", out let predicate) { predicate.GetString()!! } else { frame }
            let trigger = if root.TryGetProperty("shutdownTrigger", out let shutdown) { shutdown.GetString() } else { nil }
            let cwd = if root.TryGetProperty("workingDirectory", out let dir) { dir.GetString() } else { nil }
            let framing = if root.TryGetProperty("framing", out let mode) { mode.GetString() } else { "line" }
            if framing != "line" && framing != "content-length" {
                throw ArgumentException("Expected framing 'line' or 'content-length'.")
            }
            return TargetAdapter(root.GetProperty("path").GetString()!!, args.ToArray(), frame,
                (line string) -> line == reply, trigger, cwd, env, framing == "content-length")
        }
    }

    public func CreateStartInfo() ProcessStartInfo {
        let info = ProcessStartInfo(Path)
        info.UseShellExecute = false
        info.RedirectStandardInput = true
        info.RedirectStandardOutput = true
        info.RedirectStandardError = true
        info.StandardInputEncoding = UTF8Encoding(false)
        info.StandardOutputEncoding = UTF8Encoding(false)
        if let dir = WorkingDirectory {
            info.WorkingDirectory = dir
        }
        for arg in Argv {
            info.ArgumentList.Add(arg)
        }
        for item in Env {
            info.Environment[item.Key] = item.Value
        }
        return info
    }
}
