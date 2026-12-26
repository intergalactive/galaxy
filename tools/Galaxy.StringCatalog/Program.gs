package Galaxy.Tools.StringCatalog

import Galaxy.Architecture.Metadata
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Xml.Linq

func Main(args []string) int32 {
    try {
        if (args.Length == 5 || args.Length == 7) && args[0] == "parse" && args[1] == "--source" && args[3] == "--out" {
            let index = MarkdownCatalog.Parse(File.ReadAllText(args[2]))
            if args.Length == 7 {
                if args[5] != "--intent-from" {
                    return Usage()
                }
                let old = CatalogIndex.Read(File.ReadAllText(args[6]))
                for row in index.Entries.Values {
                    if old.Entries.TryGetValue(row.Id, out let previous) {
                        for slot in previous.Slots {
                            row.Slots.Add(slot.Key, slot.Value)
                        }
                        row.Literals.UnionWith(previous.Literals)
                    }
                }
            } else if File.Exists(args[4]) {
                throw InvalidOperationException("Use --intent-from to preserve reviewed classifications when replacing an index.")
            }
            File.WriteAllText(args[4], index.ToJson())
            Console.WriteLine("${index.Entries.Count} entries, ${index.WithdrawnIds.Count} withdrawn.")
            return 0
        }
        if args.Length > 0 && args[0] == "verify" {
            var root = Directory.GetCurrentDirectory()
            var configuration = "Release"
            var source string? = nil
            var i = 1
            while i < args.Length {
                if i + 1 >= args.Length {
                    return Usage()
                }
                if args[i] == "--root" {
                    root = args[i + 1]
                } else if args[i] == "--configuration" {
                    configuration = args[i + 1]
                } else if args[i] == "--source" {
                    source = args[i + 1]
                } else {
                    return Usage()
                }
                i += 2
            }
            VerifyRepository(root, configuration, source)
            return 0
        }
        return Usage()
    } catch (e Exception) {
        Console.Error.WriteLine("galaxy-stringcatalog: ${e.Message}")
        return 1
    }
}

func Usage() int32 {
    Console.Error.WriteLine("Usage: galaxy-stringcatalog parse --source <markdown-file> --out <index-file> [--intent-from <index-file>]\n" +
        "       galaxy-stringcatalog verify [--root <repo>] [--configuration <Release|Debug>] [--source <markdown-file>]")
    return 2
}

func VerifyRepository(root string, configuration string, source string?) {
    let directory = Path.Combine(root, "strings")
    let json = File.ReadAllText(Path.Combine(directory, "strings.index.json"))
    let markdown string? = if source == nil { nil } else { File.ReadAllText(source) }
    let index = CatalogChecks.CheckIndex(json, markdown)
    let pending = File.ReadAllLines(Path.Combine(directory, "pending-ids.txt"))
    let active = InterfaceStrings.Entries
    CatalogChecks.CheckResources(index, active, pending)
    let lint = LiteralLint(index, active, File.ReadLines(Path.Combine(directory, "literal-lint-allowlist.txt")))
    let outputs = SolutionAssemblies(root, configuration)
    for product in outputs.Products {
        using let assembly = ManagedAssembly(product.Value)
        if assembly.Name != product.Key {
            throw InvalidDataException("${product.Value}: expected '${product.Key}', found '${assembly.Name}'.")
        }
        lint.Check(assembly)
    }
    CatalogChecks.CheckMap(File.ReadAllText(Path.Combine(directory, "strings.map.json")), active, outputs.Tests)
    CatalogChecks.CheckMap(File.ReadAllText(Path.Combine(directory, "prompt-strings.map.json")), PromptStrings.Keys(), outputs.Tests)
    Console.WriteLine("Verified ${active.Count} active, ${pending.Length} pending, ${index.WithdrawnIds.Count} withdrawn; ${outputs.Products.Count} products.")
}

public class SolutionAssemblies {
    public let Products Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    public let Tests Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

    public init(root string, configuration string) {
        let framework = XDocument.Load(Path.Combine(root, "Directory.Build.props")).Descendants("TargetFramework").First().Value
        let solution = XDocument.Load(Path.Combine(root, "Galaxy.slnx"))
        for project in solution.Descendants("Project") {
            let relative = project.Attribute("Path")!!.Value.Replace('\\', '/')
            let product = relative.StartsWith("src/", StringComparison.Ordinal)
            if !product && !relative.StartsWith("test/", StringComparison.Ordinal) {
                continue
            }
            let path = Path.Combine(root, relative)
            let doc = XDocument.Load(path)
            let name = doc.Descendants("AssemblyName").FirstOrDefault()?.Value ?? Path.GetFileNameWithoutExtension(path)
            let binary = Path.Combine(Path.GetDirectoryName(path)!!, "bin", configuration, framework, "$name.dll")
            if product {
                Products.Add(name, binary)
            } else if doc.Descendants("IsTestProject").Any(e -> e.Value == "true") {
                Tests.Add(name, binary)
            }
        }
    }
}
