package Spike.S8.TreeSitter

import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Text.Json
import System.Threading

func Main(args []string) int32 {
    try {
        if args.Length == 3 && args[0] == "parse" {
            WriteTree(ShellParser.Parse(args[1], args[2]))
        } else if args.Length == 2 && args[0] == "kinds" {
            for kind in ShellParser.NodeKinds(args[1]) {
                // Make the PowerShell literal space token visible on its own line.
                Console.Write(if kind == " " { "\\u0020\n" } else { kind + "\n" })
            }
        } else if args.Length == 1 && args[0] == "stress" {
            Stress()
        } else {
            Console.Error.WriteLine("Usage: parse <bash|powershell> <script> | kinds <bash|powershell> | stress")
            return 2
        }
        return 0
    } finally {
        ShellParser.ReleaseParsers()
        if Native.LiveBlocks() != 0 {
            throw InvalidOperationException("Unreleased native blocks: ${Native.LiveBlocks()}")
        }
    }
}

private func WriteTree(script ParsedScript) {
    using let writer = Utf8JsonWriter(Console.OpenStandardOutput())
    writer.WriteStartObject()
    writer.WriteStartArray("nodes")
    for node in script.Nodes {
        writer.WriteStartObject()
        writer.WriteString("kind", node.Kind)
        writer.WriteNumber("depth", node.Depth)
        writer.WriteNumber("start", node.Start)
        writer.WriteNumber("end", node.End)
        writer.WriteBoolean("isNamed", node.IsNamed)
        writer.WriteBoolean("isError", node.IsError)
        writer.WriteBoolean("isMissing", node.IsMissing)
        writer.WriteBoolean("hasError", node.HasError)
        writer.WriteEndObject()
    }
    writer.WriteEndArray()
    writer.WriteStartArray("commands")
    for command in script.Commands {
        writer.WriteStartObject()
        writer.WriteNumber("start", command.Start)
        writer.WriteNumber("end", command.End)
        writer.WriteString("text", command.Text)
        writer.WriteEndObject()
    }
    writer.WriteEndArray()
    writer.WriteEndObject()
}

private func Stress() {
    let threads = List[Thread]()
    let errors = ConcurrentQueue[Exception]()
    using let ready = CountdownEvent(8)
    using let start = ManualResetEventSlim(false)
    var completed = 0
    for i in 0 ... 8 {
        let worker = i
        let thread = Thread(() -> {
            try {
                let _ = ready.Signal()
                start.Wait()
                for j in 0 ... 1000 {
                    let isBash = (worker + j) % 2 == 0
                    let grammar = if isBash { "bash" } else { "powershell" }
                    let expected = if isBash { "rm x" } else { "Select-Object Name" }
                    let input = if isBash { "ls && rm x" } else { "Get-ChildItem | Select-Object Name" }
                    let parsed = ShellParser.Parse(grammar, input)
                    if parsed.Nodes[0].HasError || parsed.Commands.Length != 2 ||
                       parsed.Commands[1].Text != expected {
                        throw InvalidOperationException("Unexpected $grammar tree on worker $worker, iteration $j.")
                    }
                    let _ = Interlocked.Increment(ref completed)
                }
            } catch (ex Exception) {
                errors.Enqueue(ex)
            }
        })
        threads.Add(thread)
        thread.Start()
    }
    ready.Wait()
    start.Set()
    for thread in threads {
        thread.Join()
    }
    if !errors.IsEmpty {
        throw AggregateException(errors)
    }
    if Native.LiveBlocks() <= 0 {
        throw InvalidOperationException("Expected live parser allocations before teardown.")
    }
    ShellParser.ReleaseParsers()
    Console.WriteLine("threads=${threads.Count} parses=$completed liveBlocks=${Native.LiveBlocks()} dynamicCode=${RuntimeFeature.IsDynamicCodeSupported}")
}
