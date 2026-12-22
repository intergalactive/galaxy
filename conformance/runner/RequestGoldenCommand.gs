package Galaxy.Conformance

import System
import System.IO
import System.Text.Json

func UpdateRequestGolden(args []string) int32 {
    if args.Length != 4 || args[1] != "--update" ||
       !args[3].EndsWith(".request.golden.json", StringComparison.Ordinal) {
        return Usage()
    }
    let environment = Environment.GetEnvironmentVariables()
    for variable in []string{"CI", "GITHUB_ACTIONS", "TF_BUILD", "JENKINS_URL", "BUILDKITE", "GITLAB_CI", "TEAMCITY_VERSION"} {
        if environment.Contains(variable) || Environment.GetEnvironmentVariable(variable) != nil {
            Console.Error.WriteLine("Request goldens can only be updated locally; $variable is set.")
            return 1
        }
    }
    try {
        let bytes = File.ReadAllBytes(args[2])
        using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](bytes))
        if document.RootElement.ValueKind != JsonValueKind.Object ||
           !document.RootElement.TryGetProperty("messages", out let messages) ||
           messages.ValueKind != JsonValueKind.Array {
            Console.Error.WriteLine("The capture must be a canonical request JSON object with a messages array.")
            return 1
        }
        File.WriteAllBytes(args[3], bytes)
        Console.WriteLine("Updated request golden: ${args[3]}")
        return 0
    } catch (e Exception) {
        Console.Error.WriteLine(e.Message)
        return 1
    }
}
