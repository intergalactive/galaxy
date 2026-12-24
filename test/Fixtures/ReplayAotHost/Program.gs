package ReplayAotHost

import Galaxy.Base.Strings
import Galaxy.Base.Tokens
import Galaxy.Runtime.Replay
import System
import System.Text.Json.Nodes

func Main() {
    let options = ReplayNormalizationOptions(
        workingDirectory: "C:\\Users\\Dev\\Repo",
        sessionDirectory: "/data/session-state/sess-1",
        extraToolNormalizers: []ReplayToolResultNormalizer{
            ReplayToolResultNormalizer.ForAllTools("mask-id", s -> s.Replace("rid=77", "rid=FIXED"))
        }
    )
    let unknownTool = JsonValue.Create(InterfaceStrings.Format(StringKeys.S08_001, []StringSlot{
        StringSlot("name value", "missing"),
        StringSlot("joined names", "bash, view")
    })).ToJsonString()
    let notification = JsonValue.Create(InterfaceStrings.Format(StringKeys.S11_027, 0, []StringSlot{
        StringSlot("display name", "worker"),
        StringSlot("agent type", "explore")
    })).ToJsonString()
    let request = "{" +
        "\"model\":\"gpt-5.4\"," +
        "\"stream\":true," +
        "\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"strict\":true,\"name\":\"out\",\"schema\":{\"type\":\"object\"}}}," +
        "\"messages\":[" +
            "{\"role\":\"system\",\"content\":\"secret prompt\"}," +
            "{\"role\":\"user\",\"content\":\"<reminder>drop</reminder>\\nInspect C:\\\\Users\\\\Dev\\\\Repo\\\\src\\\\App.gs\"}," +
            "{\"role\":\"user\",\"content\":$notification,\"__galaxyNativeCompaction\":{\"b\":2,\"a\":1}}," +
            "{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"c2\",\"type\":\"function\",\"function\":{\"name\":\"powershell\",\"arguments\":\"{ \\\"cmd\\\" : \\\"echo\\\" }\"}},{\"id\":\"c1\",\"type\":\"function\",\"function\":{\"name\":\"missing\",\"arguments\":\"\"}}]}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c1\",\"content\":$unknownTool}," +
            "{\"role\":\"tool\",\"tool_call_id\":\"c2\",\"content\":\"rid=77\\n<shellId: 3 completed with exit code 0>\"}" +
        "]}"
    for root in []string{"/", "/repo"} {
        let builtIns = ReplayNormalizationOptions(workingDirectory: root, sessionDirectory: options.SessionDirectory)
        let first = ReplayRequestNormalizer.NormalizeJson(request, builtIns)
        if first.ToJson() != ReplayRequestNormalizer.Normalize(first.ToReplayInput(), builtIns).ToJson() {
            throw InvalidOperationException("Native replay fixture is not idempotent for workdir $root.")
        }
    }
    let normalized = ReplayRequestNormalizer.NormalizeJson(request, options)
    let cmp = ReplayRequestComparer.Compare(normalized, normalized)
    Console.WriteLine("rules=${ReplayRequestNormalizer.Rules.Count};equal=${cmp.IsEqual}")
    let tokens = O200kTokenizer.Count("Hello, 世界! 𐐀𐐨")
    Console.WriteLine("tokens=$tokens")
    Console.WriteLine(normalized.ToJson())
}
