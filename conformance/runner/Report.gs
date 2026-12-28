package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import System.Xml

public class ScenarioError {
    public let Kind string
    public let Message string

    public init(kind string, message string) {
        Kind = kind
        Message = message
    }
}

public class ScenarioResult {
    public let Id string
    public let Title string
    public let Duration TimeSpan
    public let Failure string?
    public let Skip string?
    public let Error ScenarioError?
    internal let RuntimeEvents IReadOnlyList[JsonElement]?

    public init(id string, title string, duration TimeSpan, failure string?, skip string?, error ScenarioError? = nil,
                runtimeEvents IReadOnlyList[JsonElement]? = nil) {
        Id = id
        Title = title
        Duration = duration
        Failure = failure
        Skip = skip
        Error = error
        RuntimeEvents = runtimeEvents
    }
}

public shared class JUnit {
    public prop CleanupScope string -> if OperatingSystem.IsLinux() { "tree" }
        else if OperatingSystem.IsWindows() { "job" } else { "group-and-observed" }

    public func Write(file string, sdk string, cases List[ScenarioResult]) int32 {
        var failures = 0
        var errors = 0
        var skipped = 0
        var total = TimeSpan.Zero
        for result in cases {
            total += result.Duration
            if result.Error != nil {
                errors++
            } else if result.Failure != nil {
                failures++
            } else if result.Skip != nil {
                skipped++
            }
        }
        if let parent = Path.GetDirectoryName(Path.GetFullPath(file)) {
            let _ = Directory.CreateDirectory(parent)
        }
        using let xml = XmlWriter.Create(file, XmlWriterSettings{Indent: true, Encoding: UTF8Encoding(false)})
        for element in []string{"testsuites", "testsuite"} {
            xml.WriteStartElement(element)
            xml.WriteAttributeString("name", "conformance.$sdk")
            xml.WriteAttributeString("tests", XmlConvert.ToString(cases.Count))
            xml.WriteAttributeString("failures", XmlConvert.ToString(failures))
            xml.WriteAttributeString("errors", XmlConvert.ToString(errors))
            xml.WriteAttributeString("skipped", XmlConvert.ToString(skipped))
            xml.WriteAttributeString("time", Seconds(total))
        }
        xml.WriteStartElement("properties")
        Property(xml, "galaxy.cleanupScope", CleanupScope)
        if OperatingSystem.IsMacOS() {
            Property(xml, "galaxy.cleanupLimit", "A descendant that left the original process group before it was observed is outside the cleanup proof.")
        }
        xml.WriteEndElement()
        for result in cases {
            xml.WriteStartElement("testcase")
            xml.WriteAttributeString("classname", sdk)
            xml.WriteAttributeString("name", Clean(result.Id + ": " + result.Title))
            xml.WriteAttributeString("time", Seconds(result.Duration))
            if let error = result.Error {
                let detail = DriverProcess.Combine(error.Message, result.Failure)!!
                xml.WriteStartElement("error")
                xml.WriteAttributeString("type", error.Kind)
                xml.WriteAttributeString("message", Clean(detail))
                xml.WriteString(Clean(detail))
                xml.WriteEndElement()
            } else if let detail = result.Failure {
                xml.WriteStartElement("failure")
                xml.WriteAttributeString("message", Clean(detail))
                xml.WriteString(Clean(detail))
                xml.WriteEndElement()
            } else if let reason = result.Skip {
                xml.WriteStartElement("skipped")
                xml.WriteAttributeString("message", Clean(reason))
                xml.WriteEndElement()
            }
            xml.WriteEndElement()
        }
        xml.WriteEndElement()
        xml.WriteEndElement()
        return failures + errors
    }

    private func Property(xml XmlWriter, name string, value string) {
        xml.WriteStartElement("property")
        xml.WriteAttributeString("name", name)
        xml.WriteAttributeString("value", value)
        xml.WriteEndElement()
    }

    private func Seconds(value TimeSpan) string -> value.TotalSeconds.ToString("0.0000000", CultureInfo.InvariantCulture)

    private func Clean(text string) string {
        let output = StringBuilder()
        for rune in text.EnumerateRunes() {
            if rune.Value > 65535 || XmlConvert.IsXmlChar(char(rune.Value)) {
                let _ = output.Append(rune.ToString())
            }
        }
        return output.ToString()
    }
}

async func RunSuite(suite ConformanceSuite, driver string, supervisor ContainmentLaunch,
                    sdk string, report string, peer PeerLaunchOptions?, tier string?, token CancellationToken,
                    stepTimeout TimeSpan?, runtime RuntimeLaunchOptions?) Task[int32] {
    let skips = suite.Skips[sdk]
    let selected = List[KeyValuePair[string, JsonElement]]()
    for id, scenario in suite.Scenarios {
        if tier != nil && SuiteJson.Text(scenario, "tier") != tier {
            continue
        }
        if peer == nil && !skips.ContainsKey(id) && PeerRunSession.ScenarioRequiresPeer(scenario) {
            throw InvalidOperationException("--peer <path> is required to run wire-tier scenario '$id' with a peer script")
        }
        if runtime == nil && !skips.ContainsKey(id) && SuiteJson.Text(scenario, "tier") == "runtime" {
            throw InvalidOperationException("--runtime <path> is required to run runtime-tier scenario '$id'")
        }
        selected.Add(KeyValuePair[string, JsonElement](id, scenario))
    }
    return await RunSelectedAsync(selected, skips, driver, supervisor, sdk, report, peer, token, stepTimeout, runtime)
}

async func RunSelfTest(scenarioPath string, root string, driver string, supervisor ContainmentLaunch, report string,
                       peer PeerLaunchOptions, token CancellationToken) Task[int32] {
    let scenarios = List[KeyValuePair[string, JsonElement]](ConformanceSuite.LoadStandaloneScenarios(root, scenarioPath))
    return await RunSelectedAsync(scenarios, Dictionary[string, string](StringComparer.Ordinal),
        driver, supervisor, "selftest", report, peer, token)
}

async func RunSelectedAsync(scenarios List[KeyValuePair[string, JsonElement]], skips Dictionary[string, string],
                            driver string, supervisor ContainmentLaunch, sdk string, report string,
                            peer PeerLaunchOptions?, token CancellationToken, stepTimeout TimeSpan? = nil,
                            runtime RuntimeLaunchOptions? = nil) Task[int32] {
    let cases = List[ScenarioResult]()
    let clock = TimeProvider.System
    let runner = ScenarioRunner(sdk, clock, peer, stepTimeout, runtime)
    let retained = RetainedDrivers()
    await RunCasesAsync(CollectCasesAsync(scenarios, skips, runner, driver, supervisor, cases, retained, token), retained)
    let unsuccessful = JUnit.Write(report, sdk, cases)
    Console.WriteLine("$sdk: ${cases.Count} scenario(s), $unsuccessful unsuccessful; $report")
    return if unsuccessful == 0 && !token.IsCancellationRequested { 0 } else { 1 }
}

async func RunCasesAsync(run Task, retained RetainedDrivers) Task {
    try {
        await run
    } finally {
        await retained.FinishAsync()
    }
}

async func CollectCasesAsync(scenarios List[KeyValuePair[string, JsonElement]], skips Dictionary[string, string],
                             runner ScenarioRunner, driver string, supervisor ContainmentLaunch,
                             cases List[ScenarioResult], retained RetainedDrivers, token CancellationToken) Task {
    for i in 0 ... scenarios.Count {
        let id = scenarios[i].Key
        let scenario = scenarios[i].Value
        if token.IsCancellationRequested {
            break
        }
        let title = SuiteJson.Text(scenario, "title")
        if skips.TryGetValue(id, out let reason) {
            cases.Add(ScenarioResult(id, title, TimeSpan.Zero, nil, reason))
            continue
        }
        let directory = Path.GetFullPath(Path.Combine("artifacts", "conformance", Guid.NewGuid().ToString("N")))
        let result = await ReportDriverAsync(RunDriver(runner, driver, supervisor, scenario, directory, retained, token), scenario,
                                             TimeProvider.System.GetTimestamp())
        cases.Add(result)
        if let failure = result.Failure { Console.Error.WriteLine(failure) }
    }
}

async func RunDriver(runner ScenarioRunner, driver string, supervisor ContainmentLaunch,
                     scenario System.Text.Json.JsonElement, directory string, retained RetainedDrivers,
                     token CancellationToken) Task[ScenarioResult] {
    ScenarioDataDirectory.Create(directory)
    let start = TimeProvider.System.GetTimestamp()
    let result = await ReportDriverAsync(runner.RunDriverAsync(driver, supervisor, scenario, directory, retained, token), scenario, start)
    try {
        Directory.Delete(directory, true)
    } catch (Exception) {
        if result.Error == nil {
            return ScenarioResult(result.Id, result.Title, result.Duration, result.Failure, result.Skip,
                                  ScenarioError("driverError", "could not remove the scenario data directory"))
        }
    }
    return result
}

internal shared class ScenarioDataDirectory {
    internal func Create(path string) {
        if !OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
            return
        }
        let directory = DirectoryInfo(path)
        directory.Parent!!.Create()
        using let user = WindowsIdentity.GetCurrent()
        let owner = user.User!!
        let security = DirectorySecurity()
        security.SetOwner(owner)
        security.SetAccessRuleProtection(true, false)
        for principal in []SecurityIdentifier{owner, SecurityIdentifier(WellKnownSidType.LocalSystemSid, nil),
            SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, nil)} {
            security.AddAccessRule(FileSystemAccessRule(principal, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow))
        }
        FileSystemAclExtensions.Create(directory, security)
    }
}

async func ReportDriverAsync(run Task[ScenarioResult], scenario System.Text.Json.JsonElement, start int64) Task[ScenarioResult] {
    try {
        return await run
    } catch (e Exception) {
        return ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                              TimeProvider.System.GetElapsedTime(start), nil, nil, ScenarioError("driverError", e.Message))
    }
}
