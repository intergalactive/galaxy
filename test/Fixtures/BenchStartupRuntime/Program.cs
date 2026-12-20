using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;

using var input = Console.OpenStandardInput();
using var output = Console.OpenStandardOutput();
if (Environment.GetEnvironmentVariable("GALAXY_TEST_DELAY_STARTUP") == "1")
    Thread.Sleep(500);

foreach (var result in new[]
{
    (Method: "connect", Json: """{"ok":true,"protocolVersion":1}"""),
    (Method: "ping", Json: """{"protocolVersion":1,"message":"pong: startup benchmark"}"""),
    (Method: "runtime.shutdown", Json: "{}")
})
{
    const string prefix = "Content-Length: ";
    var header = new StringBuilder();
    int b;
    while ((b = input.ReadByte()) != '\n')
    {
        if (b < 0 || header.Length >= 64)
            throw new InvalidDataException("Expected a Content-Length header.");
        header.Append((char)b);
    }

    var line = header.ToString();
    if (!line.StartsWith(prefix, StringComparison.Ordinal) || input.ReadByte() != '\r' || input.ReadByte() != '\n')
        throw new InvalidDataException("Expected a Content-Length frame.");
    var length = int.Parse(line.AsSpan(prefix.Length).TrimEnd(), CultureInfo.InvariantCulture);
    var bytes = new byte[length];
    input.ReadExactly(bytes);
    using var request = JsonDocument.Parse(bytes);
    if (request.RootElement.GetProperty("method").GetString() != result.Method)
        throw new InvalidDataException($"Expected {result.Method}.");
    var id = request.RootElement.GetProperty("id").GetRawText();
    var reply = Encoding.UTF8.GetBytes($$"""{"jsonrpc":"2.0","id":{{id}},"result":{{result.Json}}}""");
    output.Write(Encoding.ASCII.GetBytes(FormattableString.Invariant($"Content-Length: {reply.Length}\r\n\r\n")));
    output.Write(reply);
    output.Flush();
}

if (input.ReadByte() != -1)
    throw new InvalidDataException("Expected EOF after shutdown.");
