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
        let toolType = caller.Split('+')[0]
        if toolType is "Galaxy.Runtime.Tools.ToolResultPostProcessing" or "Galaxy.Runtime.Tools.ToolPhaseProjection" {
            if AllowedResultProjection(target) { return true }
        }
        if owner == "System.Convert" {
            return caller == "Galaxy.Shared.JsonStringCodeUnits" && target.MethodName == "ToInt32"
        }
        if toolType is "Galaxy.Runtime.Tools.ToolPhaseSequencer" or "Galaxy.Runtime.Tools.PhaseState" or
            "Galaxy.Runtime.Tools.ToolPhaseLocks" or "Galaxy.Runtime.Tools.SessionToolInvoker" {
            if AllowedSequencing(target) { return true }
        }
        if toolType == "Galaxy.Runtime.Tools.ToolPhaseSequencer" && owner == "System.Func`3" {
            return target.MethodName == "Invoke"
        }
        if owner == "System.Func`1" {
            return (toolType == "Galaxy.Runtime.Tools.ToolPhaseSequencer" && target.MethodName == ".ctor") ||
                (toolType == "Galaxy.Runtime.Tools.PhaseState" && target.MethodName == "Invoke")
        }
        if caller is "Galaxy.Runtime.Tools.ToolDispatch" or "Galaxy.Runtime.Tools.ToolInvocationInput" or
            "Galaxy.Runtime.Tools.ToolBatchPreparation" {
            if owner == "System.ValueTuple`2" { return target.MethodName == ".ctor" }
        }
        if caller == "Galaxy.Runtime.Tools.ToolBatchPreparation" {
            if owner == "System.Text.Encoding" { return target.MethodName is "get_UTF8" or "GetBytes" }
            if owner == "System.MemoryExtensions" { return target.MethodName == "AsSpan" }
            if owner == "System.Span`1" { return target.MethodName == "op_Implicit" }
            if owner is "System.Text.Json.JsonReaderOptions" or "System.Text.Json.JsonDocumentOptions" {
                return target.MethodName == "set_MaxDepth"
            }
            if owner == "System.Text.Json.Utf8JsonReader" { return target.MethodName is ".ctor" or "get_BytesConsumed" }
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
        if caller is "Galaxy.Base.Tools.BuiltinToolPlan" or "Galaxy.Base.Tools.ShellDescriptionText" {
            if owner == "System.Globalization.CultureInfo" { return target.MethodName == "get_InvariantCulture" }
            if owner == "System.Int32" {
                return target.MethodName == "ToString" &&
                    target.Signature.Contains("System.IFormatProvider", StringComparison.Ordinal)
            }
            if caller == "Galaxy.Base.Tools.ShellDescriptionText" && owner == "System.Text.Json.JsonDocumentOptions" {
                return target.MethodName == "set_MaxDepth"
            }
        }
        if target.Signature.Contains("System.IO.", StringComparison.Ordinal) { return false }
        return owner.StartsWith("System.Collections.Generic.", StringComparison.Ordinal) ||
            owner.StartsWith("System.Collections.Immutable.ImmutableArray", StringComparison.Ordinal) ||
            (owner is "System.Object" or "System.Enum" or "System.String" or "System.Char" or "System.StringComparer" or
                      "System.ArgumentException" or
                      "System.Array" or "System.IDisposable" or "System.HashCode" or "System.InvalidOperationException" or
                      "System.Collections.IEnumerator" or
                      "System.ReadOnlyMemory`1" or "System.Nullable`1" or "System.Buffers.ArrayBufferWriter`1" or
                      "System.Text.StringBuilder" or "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler" or
                      "System.Text.Json.JsonDocument" or "System.Text.Json.JsonElement" or "System.Text.Json.JsonProperty" or
                      "System.Text.Json.JsonElement+ObjectEnumerator" or "System.Text.Json.JsonElement+ArrayEnumerator" or
                      "System.Text.Json.Utf8JsonWriter" or "System.Text.Json.JsonException")
    }

    private func AllowedResultProjection(target CallTarget) bool {
        if AllowedSequencing(target) { return true }
        let method = target.MethodName
        return switch target.DeclaringType {
            case "System.Action`1" or "System.Action`2": method is ".ctor" or "Invoke"
            case "System.Func`2" or "System.Func`3": method == "Invoke"
            case "System.Buffers.Text.Base64": method == "IsValid"
            case "System.Convert": method == "TryFromBase64Chars"
            case "System.Globalization.CultureInfo": method == "get_InvariantCulture"
            case "System.Int32": method == "ToString"
            case "System.Math": method == "Min"
            case "System.MemoryExtensions": method == "AsSpan"
            case "System.ReadOnlySpan`1": method == "get_Length"
            case "System.Span`1": method == "op_Implicit"
            case "System.Text.Json.JsonDocumentOptions" or "System.Text.Json.JsonWriterOptions": method == "set_MaxDepth"
            case "System.Threading.Tasks.Task": method == "FromResult"
            case "System.Uri": method is "TryCreate" or "get_Scheme" or "get_Host" or "get_UserInfo"
            default: false
        }
    }

    private func AllowedSequencing(target CallTarget) bool {
        let method = target.MethodName
        return switch target.DeclaringType {
            case "System.Action": method is ".ctor" or "Invoke"
            case "System.Threading.CancellationToken":
                method is "ThrowIfCancellationRequested" or "Register" or "get_IsCancellationRequested" or "get_None"
            case "System.Threading.CancellationTokenRegistration": method == "Dispose"
            case "System.Threading.CancellationTokenSource": method is ("CreateLinkedTokenSource" or "get_Token" or
                "get_IsCancellationRequested" or "Cancel" or "Dispose") ||
                (method == ".ctor" && (target.Signature.StartsWith("()", StringComparison.Ordinal) ||
                    target.Signature.Contains("System.TimeProvider", StringComparison.Ordinal)))
            case "System.Threading.Monitor": method is "Enter" or "Exit"
            case "System.OperatingSystem": method is "IsWindows" or "IsMacOS"
            case "System.TimeSpan": method == "FromMilliseconds"
            case "System.Runtime.ExceptionServices.ExceptionDispatchInfo": method is "Capture" or "Throw"
            case "System.Threading.Tasks.Task" or "System.Threading.Tasks.Task`1": method is "WhenAll" or "ConfigureAwait" or "WaitAsync"
            case "System.Threading.Tasks.TaskCompletionSource`1": method is ".ctor" or "get_Task" or "SetResult"
            case "System.Threading.Tasks.ValueTask`1": method == "ConfigureAwait"
            case "System.Threading.Channels.Channel": method == "CreateUnbounded"
            case "System.Threading.Channels.Channel`2": method is "get_Reader" or "get_Writer"
            case "System.Threading.Channels.ChannelReader`1": method == "ReadAsync"
            case "System.Threading.Channels.ChannelWriter`1": method is "TryWrite" or "TryComplete"
            case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable" or "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1"
              or "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1": method == "GetAwaiter"
            case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable+ConfiguredTaskAwaiter"
              or "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1+ConfiguredTaskAwaiter"
              or "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1+ConfiguredValueTaskAwaiter":
                method is "get_IsCompleted" or "GetResult"
            case "System.Runtime.CompilerServices.AsyncTaskMethodBuilder" or "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1":
                method is "Create" or "Start" or "get_Task" or "AwaitUnsafeOnCompleted" or "SetResult" or "SetException" or "SetStateMachine"
            default: false
        }
    }
}
