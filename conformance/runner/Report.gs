package Galaxy.Conformance

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Threading.Tasks
import System.Xml

public class ScenarioResult {
    public let Id string
    public let Title string
    public let Duration TimeSpan
    public let Failure string?
    public let Skip string?

    public init(id string, title string, duration TimeSpan, failure string?, skip string?) {
        Id = id
        Title = title
        Duration = duration
        Failure = failure
        Skip = skip
    }
}

public shared class JUnit {
    public func Write(file string, sdk string, cases List[ScenarioResult]) int32 {
        var failures = 0
        var skipped = 0
        var total = TimeSpan.Zero
        for result in cases {
            total += result.Duration
            if result.Failure != nil {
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
            xml.WriteAttributeString("errors", "0")
            xml.WriteAttributeString("skipped", XmlConvert.ToString(skipped))
            xml.WriteAttributeString("time", Seconds(total))
        }
        for result in cases {
            xml.WriteStartElement("testcase")
            xml.WriteAttributeString("classname", sdk)
            xml.WriteAttributeString("name", Clean(result.Id + ": " + result.Title))
            xml.WriteAttributeString("time", Seconds(result.Duration))
            if let detail = result.Failure {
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
        return failures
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

async func RunSuite(
    suite ConformanceSuite,
    driver string,
    sdk string,
    report string,
    peer PeerLaunchOptions?,
    tierFilter string?
) Task[int32] {
    if peer == nil {
        for id, scenario in suite.Scenarios {
            if let tier = tierFilter {
                if SuiteJson.Text(scenario, "tier") != tier {
                    continue
                }
            }
            if suite.Skips[sdk].ContainsKey(id) {
                continue
            }
            if PeerRunSession.ScenarioRequiresPeer(scenario) {
                throw InvalidOperationException("--peer <path> is required to run wire-tier scenario '$id' with a peer script")
            }
        }
    }
    let cases = List[ScenarioResult]()
    let clock = TimeProvider.System
    let runner = ScenarioRunner(sdk, clock, peer)
    for id, scenario in suite.Scenarios {
        if let tier = tierFilter {
            if SuiteJson.Text(scenario, "tier") != tier {
                continue
            }
        }
        let title = SuiteJson.Text(scenario, "title")
        if suite.Skips[sdk].TryGetValue(id, out let reason) {
            cases.Add(ScenarioResult(id, title, TimeSpan.Zero, nil, reason))
            continue
        }
        let directory = Path.GetFullPath(Path.Combine("artifacts", "conformance", Guid.NewGuid().ToString("N")))
        let start = clock.GetTimestamp()
        try {
            cases.Add(await RunDriver(runner, driver, scenario, directory))
        } catch (e Exception) {
            cases.Add(ScenarioResult(id, title, clock.GetElapsedTime(start), e.Message, nil))
        }
    }

    let failures = JUnit.Write(report, sdk, cases)
    Console.WriteLine("$sdk: ${cases.Count} scenario(s), $failures failure(s); $report")
    return if failures == 0 { 0 } else { 1 }
}

async func RunSelfTest(
    scenarios SortedDictionary[string, System.Text.Json.JsonElement],
    driver string,
    report string,
    peer PeerLaunchOptions
) Task[int32] {
    let cases = List[ScenarioResult]()
    let clock = TimeProvider.System
    let runner = ScenarioRunner("selftest", clock, peer)
    for id, scenario in scenarios {
        let title = SuiteJson.Text(scenario, "title")
        let directory = Path.GetFullPath(Path.Combine("artifacts", "conformance", Guid.NewGuid().ToString("N")))
        let start = clock.GetTimestamp()
        try {
            cases.Add(await RunDriver(runner, driver, scenario, directory))
        } catch (e Exception) {
            cases.Add(ScenarioResult(id, title, clock.GetElapsedTime(start), e.Message, nil))
        }
    }

    let failures = JUnit.Write(report, "selftest", cases)
    Console.WriteLine("selftest: ${cases.Count} scenario(s), $failures failure(s); $report")
    return if failures == 0 { 0 } else { 1 }
}

async func RunDriver(runner ScenarioRunner, driver string, scenario System.Text.Json.JsonElement, directory string) Task[ScenarioResult] {
    let dataDir = Path.Combine(directory, "data")
    let peerDir = Path.Combine(directory, "peer")
    if OperatingSystem.IsWindows() {
        let _ = Directory.CreateDirectory(dataDir)
        let _ = Directory.CreateDirectory(peerDir)
    } else {
        let mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
        let _ = Directory.CreateDirectory(directory, mode)
        let _ = Directory.CreateDirectory(dataDir, mode)
        let _ = Directory.CreateDirectory(peerDir, mode)
    }
    try {
        using let child = DriverProcess(driver)
        return await runner.RunAsync(scenario, child, dataDir, peerDir)
    } finally {
        if Directory.Exists(directory) {
            Directory.Delete(directory, true)
        }
    }
}
