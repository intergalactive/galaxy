using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.Json;
using Galaxy.Sdk;

var options = new GalaxyClientOptions
{
    DataDirectory = Path.Combine(AppContext.BaseDirectory, "unused-sdk-probe-data"),
    Connection = RuntimeConnection.ForStdio(env: new Dictionary<string, string> { ["EXPLICIT"] = "value" }),
};
// Keep the runtime's one-time ICU loading outside the SDK validation trace.
_ = CultureInfo.GetCultureInfo("en-US");
Console.WriteLine("constructing SDK clients");
var client = new GalaxyClient(options);
var external = new GalaxyClient(new GalaxyClientOptions { Connection = RuntimeConnection.ForUri("http://localhost:8080") });
var scoped = new GalaxyClient(new GalaxyClientOptions { Connection = RuntimeConnection.ForUri("[fe80::1%unused-sdk-zone]:8080") });
Console.WriteLine("constructed SDK clients");

if (client.Connection.Kind != RuntimeConnectionKind.Stdio || client.Connection.Env?["EXPLICIT"] != "value" ||
    external.Connection.OwnsRuntime || scoped.Connection.OwnsRuntime)
    return 1;

GalaxyRpcException error;
using (var document = JsonDocument.Parse("{\"code\":\"example\"}"))
    error = new GalaxyRpcException(-32602, "probe", document.RootElement);

var unavailable = new FeatureUnavailableException("example");
return error.Data?.GetProperty("code").GetString() == "example" &&
    unavailable.Message == "Feature 'example' is not available on this runtime" ? 0 : 1;
