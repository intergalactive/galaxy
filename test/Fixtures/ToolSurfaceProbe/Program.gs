package ToolSurfaceProbe

import Galaxy.Runtime.Tools
import System
import System.Collections.Immutable
import System.Linq
import System.Text

func Main() {
    let builtins = BuiltinToolPlan.Assemble(BuiltinToolFacts(false, false, "split", "grep", false,
        ImmutableArray.Create("*"))).Tools.Add(BuiltinToolDescriptor("task", "Start an agent task.", false, false))
    let ordered = ToolOrder.Builtins[BuiltinToolDescriptor](builtins.Reverse(), (tool BuiltinToolDescriptor) -> tool.Name)
    let bytes = Encoding.UTF8.GetBytes(BuiltinToolPlan.Serialize(ordered).GetRawText())
    using let stdout = Console.OpenStandardOutput()
    stdout.Write(bytes)
}
