package ToolSurfaceProbe

import Galaxy.Base.Tools
import System
import System.Collections.Immutable
import System.Linq
import System.Text

func Main(args []string) {
    let text = if args.Length == 1 && args[0] == "--shell-descriptions" { ShellDescriptionGolden.Render() }
        else { RenderBuiltinTools() }
    let bytes = Encoding.UTF8.GetBytes(text)
    using let stdout = Console.OpenStandardOutput()
    stdout.Write(bytes)
}

func RenderBuiltinTools() string {
    let builtins = BuiltinToolPlan.Assemble(BuiltinToolFacts(false, false, "split", "grep", false,
        ImmutableArray.Create("*"))).Tools.Add(BuiltinToolDefinition("task", "Start an agent task."))
    let ordered = ToolOrder.Builtins[BuiltinToolDefinition](builtins.Reverse(), (tool BuiltinToolDefinition) -> tool.Name)
    return BuiltinToolPlan.Serialize(ordered).GetRawText()
}

public shared class ShellDescriptionGolden {
    public func Render() string {
        let text = StringBuilder()
        for os in []string{"linux", "other-unix", "windows"} {
            for notifications in []bool{false, true} {
                let family = BuiltinToolPlan.ShellName(os == "windows")
                let tools = BuiltinToolPlan.Assemble(BuiltinToolFacts(os == "windows", false, "split", "grep", false,
                    ImmutableArray.Create(family, "read_" + family, "stop_" + family, "list_" + family),
                    IsLinux: os == "linux", ShellNotifications: notifications)).Tools
                let capability = if notifications { "on" } else { "off" }
                let _ = text.Append("=== $os / system-notifications: $capability ===\n")
                for tool in tools {
                    let _ = text.Append("\n[" + tool.Name + "]\n" + tool.Description + "\n")
                    for field in tool.InputSchema.Value.GetProperty("properties").EnumerateObject() {
                        let description = field.Value.GetProperty("description").GetString()
                        let _ = text.Append("${field.Name}: $description\n")
                    }
                    if let instructions = tool.Instructions { let _ = text.Append("\n$instructions\n") }
                }
                let _ = text.Append('\n')
            }
        }
        return text.ToString().TrimEnd('\n') + "\n"
    }
}
