package ToolSurfaceProbe

import Galaxy.Base.Tools
import System
import System.Collections.Immutable
import System.Linq
import System.Text

func Main() {
    let builtins = BuiltinToolPlan.Assemble(BuiltinToolFacts(false, false, "split", "grep", false,
        ImmutableArray.Create("*"))).Tools.Add(BuiltinToolDefinition("task", "Start an agent task."))
    let ordered = ToolOrder.Builtins[BuiltinToolDefinition](builtins.Reverse(), (tool BuiltinToolDefinition) -> tool.Name)
    let bytes = Encoding.UTF8.GetBytes(BuiltinToolPlan.Serialize(ordered).GetRawText())
    using let stdout = Console.OpenStandardOutput()
    stdout.Write(bytes)
}
