package Spike.S8.Tests

import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import TreeSitter
import Xunit

public class PackagedGrammarFactAttribute : FactAttribute {
    public init() {
        if RepoPaths.GetCurrentPortableRid().StartsWith("linux-musl-", StringComparison.Ordinal) {
            Skip = "TreeSitter.DotNet 1.3.0 has no musl native assets. Only the JIT code-index helper is unavailable."
        }
    }
}

public class TagQueryTests {
    @PackagedGrammarFact
    public func JitQueryCapturesJavaScriptSymbolTags() {
        let fixtures = Path.Combine(AppContext.BaseDirectory, "fixtures")
        let source = File.ReadAllText(Path.Combine(fixtures, "symbols.js"))
        using let language = Language("JavaScript")
        using let parser = Parser(language)
        using let tree = parser.Parse(source) ?? throw InvalidOperationException("No JavaScript tree.")
        using let query = Query(language, File.ReadAllText(Path.Combine(fixtures, "tags.scm")))
        using let cursor = query.Execute(tree.RootNode)
        let tags = List[string]()
        for match in cursor.Matches {
            var definition = ""
            var name = ""
            for capture in match.Captures {
                if capture.Name == "name" {
                    name = capture.Node.Text
                } else {
                    definition = capture.Name
                }
            }
            tags.Add("$definition:$name")
        }
        Assert.Equal(2, tags.Count)
        Assert.Equal("definition.function:launch", tags[0])
        Assert.Equal("definition.class:Rocket", tags[1])
    }
}
