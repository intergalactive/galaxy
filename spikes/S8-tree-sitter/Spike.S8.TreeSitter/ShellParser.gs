package Spike.S8.TreeSitter

import System
import System.Collections.Generic
import System.Runtime.InteropServices

public data class SyntaxNode(
    Kind string, Depth int32, Start int32, End int32,
    IsNamed bool, IsError bool, IsMissing bool, HasError bool
)

public data class Command(Start int32, End int32, Text string)
public data class ParsedScript(Nodes []SyntaxNode, Commands []Command)

public shared class ShellParser {
    private let bash Grammar = Grammar(Native.Bash())
    private let powershell Grammar = Grammar(Native.PowerShell())

    private func Select(grammar string) Grammar {
        return switch grammar {
            case "bash": bash
            case "powershell": powershell
            default: throw ArgumentException("Expected bash or powershell.", "grammar")
        }
    }

    public func NodeKinds(grammar string) []string {
        let language = Select(grammar).Language
        let kinds = List[string]()
        let count = int32(Native.SymbolCount(language))
        for i in 0 ... count {
            kinds.Add(Name(Native.SymbolName(language, uint16(i))))
        }
        kinds.Sort(StringComparer.Ordinal)
        return kinds.ToArray()
    }

    public func Parse(grammar string, source string) ParsedScript {
        ArgumentNullException.ThrowIfNull(source)
        if !BitConverter.IsLittleEndian {
            throw PlatformNotSupportedException("The input is UTF-16LE.")
        }
        let tree = Select(grammar).ParseTree(source)
        try {
            let nodes = Walk(tree)
            return ParsedScript(nodes, Commands(nodes, source, grammar))
        } finally {
            Native.TreeDelete(tree)
        }
    }

    public func ReleaseParsers() {
        bash.Release()
        powershell.Release()
    }

    private func Name(pointer nint) string {
        return Marshal.PtrToStringUTF8(pointer) ?? throw InvalidOperationException("Null tree-sitter symbol name.")
    }

    // Iterative preorder keeps anonymous punctuation and avoids recursion on deeply nested scripts.
    private func Walk(tree nint) []SyntaxNode {
        let nodes = List[SyntaxNode]()
        var cursor = Native.CursorNew(Native.Root(tree))
        try {
            var depth = 0
            while true {
                let node = Native.Current(ref cursor)
                nodes.Add(SyntaxNode(
                    Name(Native.Kind(node)), depth,
                    int32(Native.StartByte(node) / 2), int32(Native.EndByte(node) / 2),
                    Native.IsNamed(node) != 0, Native.IsError(node) != 0,
                    Native.IsMissing(node) != 0, Native.HasError(node) != 0
                ))
                if Native.FirstChild(ref cursor) != 0 {
                    depth++
                    continue
                }
                while Native.NextSibling(ref cursor) == 0 {
                    if Native.Parent(ref cursor) == 0 {
                        return nodes.ToArray()
                    }
                    depth--
                }
            }
        } finally {
            Native.CursorDelete(ref cursor)
        }
    }

    private func Commands(nodes []SyntaxNode, source string, grammar string) []Command {
        let commands = List[Command]()
        for i, node in nodes {
            if node.Kind != "command" {
                continue
            }
            var stop = node.End
            // PowerShell can consume a trailing space before "|" as a
            // command_argument_sep. Leave the raw CST untouched.
            if grammar == "powershell" {
                var j = i + 1
                while j < nodes.Length && nodes[j].Depth > node.Depth {
                    let part = nodes[j]
                    if part.Kind == "command_argument_sep" && part.End == stop && part.Start < stop &&
                       source[part.Start] == ' ' {
                        stop = part.Start
                        break
                    }
                    j++
                }
            }
            commands.Add(Command(node.Start, stop, source.Substring(node.Start, stop - node.Start)))
        }
        return commands.ToArray()
    }
}

internal class Grammar {
    private let gate object = Object()
    private var parser nint = 0
    internal let Language nint

    internal init(language nint) {
        Language = language
    }

    internal func ParseTree(source string) nint {
        lock gate {
            if parser == 0 {
                parser = Native.ParserNew()
                if parser == 0 {
                    throw OutOfMemoryException()
                }
                if Native.SetLanguage(parser, Language) == 0 {
                    Native.ParserDelete(parser)
                    parser = 0
                    throw InvalidOperationException("Incompatible grammar ABI.")
                }
            }
            let tree = Native.Parse(parser, 0, source, uint32(source.Length) * 2, Native.TSInputEncodingUTF16LE)
            if tree == 0 {
                throw InvalidOperationException("tree-sitter returned no tree.")
            }
            return tree
        }
    }

    internal func Release() {
        lock gate {
            if parser != 0 {
                Native.ParserDelete(parser)
                parser = 0
            }
        }
    }
}
