package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Threading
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

async func RunSuite(suite ConformanceSuite, driver string, supervisor ContainmentLaunch,
                    sdk string, report string, token CancellationToken) Task[int32] {
    let cases = List[ScenarioResult]()
    let clock = TimeProvider.System
    let runner = ScenarioRunner(sdk, clock)
    let scenarios = List[KeyValuePair[string, System.Text.Json.JsonElement]](suite.Scenarios)
    for i in 0 ... scenarios.Count {
        let id = scenarios[i].Key
        let scenario = scenarios[i].Value
        if token.IsCancellationRequested {
            break
        }
        let title = SuiteJson.Text(scenario, "title")
        if suite.Skips[sdk].TryGetValue(id, out let reason) {
            cases.Add(ScenarioResult(id, title, TimeSpan.Zero, nil, reason))
            continue
        }
        let directory = Path.GetFullPath(Path.Combine("artifacts", "conformance", Guid.NewGuid().ToString("N")))
        let result = await ReportDriverAsync(RunDriver(runner, driver, supervisor, scenario, directory, token), scenario, clock.GetTimestamp())
        cases.Add(result)
    }

    let failures = JUnit.Write(report, sdk, cases)
    Console.WriteLine("$sdk: ${cases.Count} scenario(s), $failures failure(s); $report")
    return if failures == 0 && !token.IsCancellationRequested { 0 } else { 1 }
}

async func RunDriver(runner ScenarioRunner, driver string, supervisor ContainmentLaunch,
                     scenario System.Text.Json.JsonElement, directory string,
                     token CancellationToken) Task[ScenarioResult] {
    if OperatingSystem.IsWindows() {
        let _ = Directory.CreateDirectory(directory)
    } else {
        let _ = Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
    }
    let start = TimeProvider.System.GetTimestamp()
    let result = await ReportDriverAsync(runner.RunDriverAsync(driver, supervisor, scenario, directory, token), scenario, start)
    var cleanup string? = nil
    try {
        Directory.Delete(directory, true)
    } catch (Exception) {
        cleanup = "could not remove the scenario data directory"
    }
    return ScenarioResult(result.Id, result.Title, result.Duration, DriverProcess.Combine(result.Failure, cleanup), result.Skip)
}

async func ReportDriverAsync(run Task[ScenarioResult], scenario System.Text.Json.JsonElement, start int64) Task[ScenarioResult] {
    try {
        return await run
    } catch (e Exception) {
        return ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                              TimeProvider.System.GetElapsedTime(start), e.Message, nil)
    }
}
