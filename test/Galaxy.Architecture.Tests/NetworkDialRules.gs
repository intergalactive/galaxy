package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Reflection.Metadata
import Xunit

public class NetworkDialRules {
    @Fact
    public func ProductDialsOnlyThroughApprovedAdapters() {
        let paths = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "registration-guard-products.txt"))
        Assert.NotEmpty(paths)
        let violations = List[string]()
        for path in paths {
            using let image = ManagedAssembly(path)
            violations.AddRange(Check(image))
        }
        Assert.True(violations.Count == 0, string.Join("\n", violations))
    }

    @Theory
    @InlineData("DirectConstructor", "System.Net.Http.HttpClient::.ctor")
    @InlineData("DirectDns", "System.Net.Dns::GetHostAddresses")
    @InlineData("GenericActivator", "System.Activator::CreateInstance")
    @InlineData("GenericConstructor", "System.Activator::CreateInstance")
    @InlineData("TypedActivator", "System.Activator::CreateInstance")
    @InlineData("UdpConstructor", "System.Net.Sockets.UdpClient::.ctor")
    @InlineData("UdpConnect", "System.Net.Sockets.UdpClient::Connect")
    @InlineData("UdpSend", "System.Net.Sockets.UdpClient::Send(")
    @InlineData("UdpSendAsync", "System.Net.Sockets.UdpClient::SendAsync")
    @InlineData("SocketSend", "System.Net.Sockets.Socket::Send(")
    @InlineData("LegacyCreate", "System.Net.WebRequest::Create(")
    @InlineData("LegacyCreateHttp", "System.Net.WebRequest::CreateHttp")
    @InlineData("LegacyFactory", "System.Net.IWebRequestCreate::Create(")
    @InlineData("LegacyResponse", "System.Net.WebRequest::GetResponse(")
    @InlineData("LegacyRequestStream", "System.Net.WebRequest::BeginGetRequestStream(")
    @InlineData("LegacyClient", "System.Net.WebClient::.ctor")
    @InlineData("LegacyDownload", "System.Net.WebClient::DownloadString(")
    @InlineData("LegacyUpload", "System.Net.WebClient::UploadDataTaskAsync(")
    @InlineData("LegacyActivator", "System.Activator::CreateInstance")
    public func RejectsDialingOutsideAnAdapter(method string, target string) {
        using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "NetworkDialFixture.dll"))
        let violations = Check(image)
        Assert.Contains(violations, violation -> violation.Contains("::$method calls $target"))
        Assert.DoesNotContain(violations, violation -> violation.Contains("::HarmlessActivator calls "))
    }

    private func Check(image ManagedAssembly) []string {
        let violations = List[string]()
        let resolver = UninstantiatedTypeNames(image)
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        if IsDial(call) && !Allowed(image.Name, owner, call.Target) {
                            violations.Add("${image.Name}: $owner::${image.Metadata.GetString(method.Name)} calls ${call.Target.FullKey()}")
                        }
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func Allowed(assembly string, owner string, call CallTarget) bool {
        // Generated state machines are nested under their adapter type.
        let typeName = owner.Split('+', 2)[0]
        if call.DeclaringType == "System.Net.Dns" {
            return assembly == "Galaxy.Runtime.Core" && typeName == "Galaxy.Runtime.Core.FetchDialer"
        }
        let socketConstructor = call.DeclaringType == "System.Net.Sockets.Socket" && call.MethodName == ".ctor"
        return (assembly == "Galaxy.Runtime.Core" && (typeName == "Galaxy.Runtime.Core.FetchDialer" ||
            (typeName == "Galaxy.Runtime.Core.EngineFetch" && call.DeclaringType == "System.Net.Http.HttpMessageInvoker" &&
             call.MethodName == "SendAsync"))) ||
            (assembly == "Galaxy.Sdk" && (typeName == "Galaxy.Sdk.SdkTcpSocket" ||
            (typeName == "Galaxy.Sdk.SdkClientConnection" && socketConstructor))) ||
            (assembly == "galaxy-runtime" && ((typeName == "Galaxy.Runtime.Host.TcpLifetime" && socketConstructor) ||
            typeName == "Galaxy.Runtime.Host.WrapperProbe")) ||
            (assembly == "Galaxy.Base" && typeName == "Galaxy.Base.Time.TestClockHookClient")
    }

    private func IsDial(info CallInfo) bool {
        let call = info.Target
        let name = call.MethodName
        if call.DeclaringType == "System.Activator" {
            let result = info.ProducedType?.Name ?? ""
            // Open generic construction (including new T()) can construct a dialer at any call site.
            return name == "CreateInstance" && (result.StartsWith('!') || IsActivatedDialer(result) ||
                (info.PopCount > 0 && info.ParameterFromTop(info.PopCount - 1)?.Name == "System.Type"))
        }
        if IsLegacyRequest(call.DeclaringType) ||
            (call.DeclaringType == "System.Net.IWebRequestCreate" && name == "Create") { return true }
        return switch call.DeclaringType {
            case "System.Net.Http.HttpClient" or "System.Net.Http.HttpMessageInvoker" or
                "System.Net.Http.SocketsHttpHandler" or "System.Net.Http.HttpClientHandler":
                name == ".ctor" || name.StartsWith("Send", StringComparison.Ordinal) ||
                name.StartsWith("Get", StringComparison.Ordinal) || name.EndsWith("Async", StringComparison.Ordinal)
            case "System.Net.Sockets.Socket" or "System.Net.Sockets.SocketTaskExtensions" or "System.Net.Sockets.UdpClient":
                name == ".ctor" || name.StartsWith("Connect", StringComparison.Ordinal) ||
                name.StartsWith("Send", StringComparison.Ordinal)
            case "System.Net.Sockets.TcpClient" or "System.Net.WebSockets.ClientWebSocket":
                name == ".ctor" || name.StartsWith("Connect", StringComparison.Ordinal)
            case "System.Net.Dns": true
            default: false
        }
    }

    private func IsLegacyRequest(name string) bool ->
        name is "System.Net.WebRequest" or "System.Net.HttpWebRequest" or "System.Net.FtpWebRequest" or
            "System.Net.FileWebRequest" or "System.Net.WebClient"

    private func IsActivatedDialer(name string) bool ->
        name == "System.Net.Http.HttpClient" || name == "System.Net.Http.HttpMessageInvoker" ||
        name == "System.Net.Http.SocketsHttpHandler" || name == "System.Net.Http.HttpClientHandler" ||
        name == "System.Net.Sockets.Socket" || name == "System.Net.Sockets.TcpClient" ||
        name == "System.Net.Sockets.UdpClient" || name == "System.Net.WebSockets.ClientWebSocket" || IsLegacyRequest(name)
}
