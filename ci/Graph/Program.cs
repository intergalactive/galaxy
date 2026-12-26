using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Graph;

var sdk = Assembly.GetExecutingAssembly().GetCustomAttributes<AssemblyMetadataAttribute>()
    .Single(attribute => attribute.Key == "SdkDirectory").Value!;
Environment.SetEnvironmentVariable("MSBUILD_EXE_PATH", Path.Combine(sdk, "MSBuild.dll"));
Environment.SetEnvironmentVariable("MSBuildSDKsPath", Path.Combine(sdk, "Sdks"));
AssemblyLoadContext.Default.Resolving += (context, name) =>
    File.Exists(Path.Combine(sdk, name.Name + ".dll"))
        ? context.LoadFromAssemblyPath(Path.Combine(sdk, name.Name + ".dll"))
        : null;
Evaluate(args[0], args[1], args[2]);

[MethodImpl(MethodImplOptions.NoInlining)]
static void Evaluate(string root, string manifest, string destination)
{
    var lines = File.ReadAllLines(manifest);
    var roots = lines.Skip(1).ToArray();
    var contexts = new List<(string Configuration, string Rid, string Form)> {
        ("Debug", "", ""), ("Release", "", "")
    };
    foreach (var rid in lines[0].Split(','))
        foreach (var form in new[] { "", "PublishAot", "PublishReadyToRun" })
            contexts.Add(("Release", rid, form));

    string Relative(string path)
    {
        var value = Path.GetRelativePath(root, path).Replace('\\', '/');
        if (value.StartsWith("../", StringComparison.Ordinal) || value.Contains('\t') || value.Contains('\n'))
            throw new InvalidDataException("Project outside the tracked graph: " + value);
        return value;
    }

    var result = new SortedSet<string>(StringComparer.Ordinal);
    foreach (var (configuration, rid, form) in contexts)
    {
        using var collection = new ProjectCollection();
        var properties = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
            ["Configuration"] = configuration
        };
        if (rid.Length != 0) properties["RuntimeIdentifier"] = rid;
        if (form.Length != 0) properties[form] = "true";
        var entries = roots.Select(path => new ProjectGraphEntryPoint(Path.Combine(root, path), properties));
        var graph = new ProjectGraph(entries, collection, null, 4, CancellationToken.None);
        foreach (var node in graph.ProjectNodes)
        {
            var project = node.ProjectInstance;
            var path = Relative(project.FullPath);
            foreach (var import in project.ImportPaths)
            {
                var local = Path.GetRelativePath(root, import);
                if (!local.StartsWith("../", StringComparison.Ordinal) && !Path.IsPathRooted(local))
                    result.Add("import\t" + Relative(import));
            }
            if (project.GetPropertyValue("IsTestProject") == "true")
                result.Add("test\t" + path);
            foreach (var reference in node.ProjectReferences)
            {
                var dependency = Relative(reference.ProjectInstance.FullPath);
                if (dependency != path)
                    result.Add("edge\t" + path + "\t" + dependency);
            }
        }
    }
    File.WriteAllLines(destination, result);
}
