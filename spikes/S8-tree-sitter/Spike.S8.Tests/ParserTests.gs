package Spike.S8.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class ParserTests : IClassFixture[ParserFixture] {
    private let cli ParserFixture

    public init(cli ParserFixture) {
        this.cli = cli
    }

    @Theory
    @InlineData(false, "bash", "ls", "&&", "rm x")
    @InlineData(true, "bash", "ls", "&&", "rm x")
    @InlineData(false, "powershell", "Get-ChildItem", "|", "Select-Object Name")
    @InlineData(true, "powershell", "Get-ChildItem", "|", "Select-Object Name")
    public async func CommandsAndAnonymousOperatorsHaveExactSpans(
        aot bool, grammar string, first string, op string, second string
    ) Task {
        let source = "$first $op $second"
        using let doc = await ParseAsync(aot, grammar, source)
        let nodes = doc.RootElement.GetProperty("nodes")
        Assert.False(nodes[0].GetProperty("hasError").GetBoolean())
        let raw = List[JsonElement]()
        var sawOperator = false
        var sawPipeline = false
        for node in nodes.EnumerateArray() {
            let kind = node.GetProperty("kind").GetString()
            if kind == "command" {
                Assert.True(node.GetProperty("isNamed").GetBoolean())
                raw.Add(node)
            } else if kind == op {
                Assert.False(node.GetProperty("isNamed").GetBoolean())
                AssertSpan(node, source, op)
                sawOperator = true
            } else if kind == "pipeline" {
                sawPipeline = true
            }
        }
        Assert.True(sawOperator)
        Assert.True(grammar != "powershell" || sawPipeline)
        Assert.Equal(2, raw.Count)
        AssertSpan(raw[0], source, if grammar == "powershell" { first + " " } else { first })
        AssertSpan(raw[1], source, second)
        let commands = doc.RootElement.GetProperty("commands")
        Assert.Equal(2, commands.GetArrayLength())
        AssertCommand(commands[0], source, first)
        AssertCommand(commands[1], source, second)
    }

    @Theory
    @InlineData(false, "bash", "echo \"unclosed", "ERROR")
    @InlineData(true, "bash", "echo \"unclosed", "ERROR")
    @InlineData(false, "powershell", "Write-Host \"unclosed", "ERROR")
    @InlineData(true, "powershell", "Write-Host \"unclosed", "ERROR")
    @InlineData(false, "bash", "(ls", ")")
    @InlineData(true, "bash", "(ls", ")")
    @InlineData(false, "powershell", "function Foo { \"x\"", "}")
    @InlineData(true, "powershell", "function Foo { \"x\"", "}")
    public async func MalformedInputReturnsErrorOrMissingToken(
        aot bool, grammar string, source string, expectedKind string
    ) Task {
        using let doc = await ParseAsync(aot, grammar, source)
        let nodes = doc.RootElement.GetProperty("nodes")
        Assert.True(nodes[0].GetProperty("hasError").GetBoolean())
        var reported = false
        for node in nodes.EnumerateArray() {
            if node.GetProperty("kind").GetString() != expectedKind {
                continue
            }
            Assert.Equal(expectedKind == "ERROR", node.GetProperty("isError").GetBoolean())
            Assert.Equal(expectedKind != "ERROR", node.GetProperty("isMissing").GetBoolean())
            if expectedKind != "ERROR" {
                Assert.Equal(source.Length, node.GetProperty("start").GetInt32())
                Assert.Equal(source.Length, node.GetProperty("end").GetInt32())
            }
            reported = true
        }
        Assert.True(reported)
    }

    @Theory
    @InlineData(false, "bash", "echo \"🚀\"; ", "rm x")
    @InlineData(true, "bash", "echo \"🚀\"; ", "rm x")
    @InlineData(false, "powershell", "Write-Host \"🚀\"; ", "Select-Object Name")
    @InlineData(true, "powershell", "Write-Host \"🚀\"; ", "Select-Object Name")
    public async func OffsetsAfterNonBmpMatchStringIndexOf(
        aot bool, grammar string, prefix string, expected string
    ) Task {
        let source = prefix + expected
        using let doc = await ParseAsync(aot, grammar, source)
        let commands = doc.RootElement.GetProperty("commands")
        Assert.Equal(2, commands.GetArrayLength())
        AssertCommand(commands[1], source, expected)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SharedParsersBalanceAllNativeAllocations(aot bool) Task {
        let output = await cli.InvokeAsync(aot, []string{"stress"})
        Assert.Equal("threads=8 parses=8000 liveBlocks=0 dynamicCode=${!aot}", output.Trim())
    }

    @Theory
    @InlineData(false, "bash")
    @InlineData(true, "bash")
    @InlineData(false, "powershell")
    @InlineData(true, "powershell")
    public async func CompleteSymbolInventoryMatchesGolden(aot bool, grammar string) Task {
        let output = await cli.InvokeAsync(aot, []string{"kinds", grammar})
        GoldenAssert.MatchesFile(Path.Combine(cli.SpikeDir, "goldens", "$grammar-node-kinds.txt"), output)
    }

    private async func ParseAsync(aot bool, grammar string, source string) Task[JsonDocument] {
        let output = await cli.InvokeAsync(aot, []string{"parse", grammar, source})
        return JsonDocument.Parse(output)
    }

    private func AssertCommand(command JsonElement, source string, expected string) {
        AssertSpan(command, source, expected)
        Assert.Equal(expected, command.GetProperty("text").GetString())
    }

    private func AssertSpan(node JsonElement, source string, expected string) {
        let start = source.IndexOf(expected, StringComparison.Ordinal)
        Assert.Equal(start, node.GetProperty("start").GetInt32())
        Assert.Equal(start + expected.Length, node.GetProperty("end").GetInt32())
    }
}
