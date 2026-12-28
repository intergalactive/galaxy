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
        using let sharedPlan = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.dll"))
        let violations = List[string](Check(image))
        violations.AddRange(Check(sharedPlan, "Galaxy.Base.Tools."))
        Assert.True(violations.Count == 0, string.Join("\n", violations))
    }

    @Fact
    public func RejectsFileReadsThroughAnUnreviewedFrameworkType() {
        using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "NetworkDialFixture.dll"))
        Assert.Contains(Check(image), violation -> violation.Contains("::ReadXmlFile calls System.Xml.Linq.XDocument::Load("))
    }

    @Fact
    public func FixtureGateIsAbsentFromProduct() {
        let paths = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "registration-guard-products.txt"))
        Assert.NotEmpty(paths)
        for path in paths {
            using let image = ManagedAssembly(path)
            Assert.DoesNotContain(image.Metadata.TypeDefinitions, handle ->
                image.Metadata.GetString(image.Metadata.GetTypeDefinition(handle).Name) == "AllowAllFixtureGate")
        }
    }

    private func Check(image ManagedAssembly, typePrefix string? = nil) []string {
        let resolver = UninstantiatedTypeNames(image)
        let violations = List[string]()
        let localTypes = HashSet[string](StringComparer.Ordinal)
        for handle in image.Metadata.TypeDefinitions {
            let name = image.TypeName(image.Metadata.GetTypeDefinition(handle))
            if typePrefix == nil || name.StartsWith(typePrefix, StringComparison.Ordinal) {
                let _ = localTypes.Add(name)
            }
        }
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            if !localTypes.Contains(owner) { continue }
            let origin = "$owner::${image.Metadata.GetString(method.Name)}"
            if (method.Attributes & MethodAttributes.PinvokeImpl) != 0 {
                violations.Add("$origin uses a native import")
            }
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn && instruction.OpCode != ILOpCode.Calli { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        if !IsAllowed(call.Target, localTypes, owner) {
                            violations.Add("$origin calls ${call.Target.FullKey()}")
                        }
                    } else {
                        violations.Add("$origin contains an unresolved call")
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func IsAllowed(target CallTarget, localTypes HashSet[string], caller string) bool {
        let owner = target.DeclaringType
        if localTypes.Contains(owner) { return true }
        if owner == "Galaxy.Base.Strings.InterfaceStrings" { return target.MethodName == "Format" }
        if owner == "Galaxy.Base.Strings.StringSlot" { return target.MethodName == ".ctor" }
        if owner == "System.Type" { return target.MethodName == "GetTypeFromHandle" }
        if owner == "System.Convert" {
            return caller == "Galaxy.Shared.JsonStringCodeUnits" && target.MethodName == "ToInt32"
        }
        if caller == "Galaxy.Runtime.Tools.SessionToolInvoker" ||
            caller.StartsWith("Galaxy.Runtime.Tools.SessionToolInvoker+<InvokeAsync>d__", StringComparison.Ordinal) {
            // Await only the injected backend future; none of these members starts work or reads a clock.
            if owner == "System.Threading.CancellationToken" { return target.MethodName == "ThrowIfCancellationRequested" }
            if owner == "System.Threading.Tasks.Task`1" { return target.MethodName == "ConfigureAwait" }
            if owner == "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1" { return target.MethodName == "GetAwaiter" }
            if owner == "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1+ConfiguredTaskAwaiter" {
                return target.MethodName is "get_IsCompleted" or "GetResult"
            }
            if owner == "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1" {
                return target.MethodName is "Create" or "Start" or "get_Task" or "AwaitUnsafeOnCompleted" or
                    "SetResult" or "SetException" or "SetStateMachine"
            }
        }
        if caller is "Galaxy.Runtime.Tools.ToolDispatch" or "Galaxy.Runtime.Tools.ToolInvocationInput" {
            if owner == "System.ValueTuple`2" { return target.MethodName == ".ctor" }
        }
        if caller == "Galaxy.Runtime.Tools.ToolInvocationInput" {
            if owner == "System.Globalization.CultureInfo" { return target.MethodName == "get_InvariantCulture" }
            if owner == "System.Int64" { return target.MethodName == "TryParse" }
        }
        if caller == "Galaxy.Shared.ToolArgumentJson" {
            if owner == "System.Text.Json.JsonDocumentOptions" { return target.MethodName == "set_MaxDepth" }
        }
        if caller == "Galaxy.Shared.JsonWholeNumbers" {
            if owner == "System.Globalization.CultureInfo" { return target.MethodName == "get_InvariantCulture" }
            if owner == "System.Int64" { return target.MethodName is "TryParse" or "ToString" }
        }
        if owner == "System.Func`2" {
            if caller == "Galaxy.Base.Tools.BuiltinToolPlan" { return target.MethodName == ".ctor" }
            if caller == "Galaxy.Base.Tools.ToolOrder" ||
                caller.StartsWith("Galaxy.Base.Tools.ToolOrder+", StringComparison.Ordinal) {
                return target.MethodName is ".ctor" or "Invoke"
            }
            return (caller is "Galaxy.Runtime.Tools.ToolPhaseSequencer" or "Galaxy.Runtime.Tools.SessionToolInvoker") &&
                target.MethodName == "Invoke"
        }
        if owner == "System.Linq.Enumerable" {
            return caller == "Galaxy.Base.Tools.ToolOrder" && (target.MethodName is "OrderBy" or "Concat")
        }
        if caller == "Galaxy.Runtime.Tools.ToolMetadata" {
            if owner == "System.Runtime.InteropServices.JsonMarshal" {
                return target.MethodName is "GetRawUtf8PropertyName" or "GetRawUtf8Value"
            }
            if owner == "System.Buffers.BuffersExtensions" { return target.MethodName == "Write" }
            if owner == "System.Span`1" { return target.MethodName == "get_Item" }
            if owner == "System.Text.Json.JsonDocumentOptions" { return target.MethodName == "set_MaxDepth" }
        }
        if target.Signature.Contains("System.IO.", StringComparison.Ordinal) { return false }
        return owner.StartsWith("System.Collections.Generic.", StringComparison.Ordinal) ||
            owner.StartsWith("System.Collections.Immutable.ImmutableArray", StringComparison.Ordinal) ||
            (owner is "System.Object" or "System.Enum" or "System.String" or "System.Char" or "System.StringComparer" or
                      "System.Array" or "System.IDisposable" or "System.HashCode" or "System.InvalidOperationException" or
                      "System.Collections.IEnumerator" or
                      "System.ReadOnlyMemory`1" or "System.Nullable`1" or "System.Buffers.ArrayBufferWriter`1" or
                      "System.Text.StringBuilder" or "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler" or
                      "System.Text.Json.JsonDocument" or "System.Text.Json.JsonElement" or "System.Text.Json.JsonProperty" or
                      "System.Text.Json.JsonElement+ObjectEnumerator" or "System.Text.Json.JsonElement+ArrayEnumerator" or
                      "System.Text.Json.Utf8JsonWriter" or "System.Text.Json.JsonException")
    }
}
