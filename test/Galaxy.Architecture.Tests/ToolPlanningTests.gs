package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Reflection.Metadata
import Xunit

public class ToolPlanningTests {
    @Fact
    public func ToolPlanningHasNoFileNetworkOrClockAccess() {
        using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Tools.dll"))
        let resolver = UninstantiatedTypeNames(image)
        let violations = List[string]()
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            if (method.Attributes & MethodAttributes.PinvokeImpl) != 0 {
                violations.Add("$owner uses a native import")
            }
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        if IsAmbient(call.Target) {
                            violations.Add("$owner calls ${call.Target.FullKey()}")
                        }
                    }
                }
            }
        }
        Assert.Empty(violations)
    }

    private func IsAmbient(target CallTarget) bool {
        let owner = target.DeclaringType
        let name = target.MethodName
        return owner.StartsWith("System.IO.", StringComparison.Ordinal) ||
            owner.StartsWith("System.Net.", StringComparison.Ordinal) ||
            (owner is "System.DateTime" or "System.DateTimeOffset") && (name is "get_Now" or "get_UtcNow" or "get_Today") ||
            owner == "System.Environment" && (name is "get_TickCount" or "get_TickCount64") ||
            (owner is "System.Diagnostics.Process" or "System.Diagnostics.Stopwatch" or "System.TimeProvider")
    }
}
