package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Net.Http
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

    @Fact
    public func RejectsAnHttpClientConstructorOutsideAnAdapter() {
        using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Architecture.Tests.dll"))
        Assert.Contains(Check(image), violation -> violation.Contains("DialOutsideAdapter") &&
            violation.Contains("System.Net.Http.HttpClient::.ctor"))
    }

    private func DialOutsideAdapter() HttpClient -> HttpClient()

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
                        if IsDial(call.Target) && !Allowed(image.Name, owner, call.Target) {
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

    private func IsDial(call CallTarget) bool {
        let name = call.MethodName
        return switch call.DeclaringType {
            case "System.Net.Http.HttpClient" or "System.Net.Http.HttpMessageInvoker" or
                "System.Net.Http.SocketsHttpHandler" or "System.Net.Http.HttpClientHandler":
                name == ".ctor" || name.StartsWith("Send", StringComparison.Ordinal) ||
                name.StartsWith("Get", StringComparison.Ordinal) || name.EndsWith("Async", StringComparison.Ordinal)
            case "System.Net.Sockets.Socket" or "System.Net.Sockets.TcpClient" or "System.Net.Sockets.SocketTaskExtensions" or
                "System.Net.WebSockets.ClientWebSocket":
                name == ".ctor" || name.StartsWith("Connect", StringComparison.Ordinal) ||
                name.StartsWith("SendTo", StringComparison.Ordinal)
            default: false
        }
    }
}
