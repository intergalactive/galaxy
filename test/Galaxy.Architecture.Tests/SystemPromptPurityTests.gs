package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Reflection.Metadata
import Xunit

public class SystemPromptPurityTests {
    private const CoreNamespace string = "Galaxy.Runtime.Core.Prompts."
    private const TagCatalogType string = "Galaxy.Base.Tools.ModelVisibleTags"
    private const WhitespaceType string = "Galaxy.Base.Strings.PromptWhitespace"
    private const PromptStringsType string = "Galaxy.Base.Strings.PromptStrings"

    @Fact
    public func AssemblerAndSharedTrimHaveNoAmbientAccess() {
        using let core = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))
        using let tagCatalog = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.dll"))
        using let strings = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Base.Strings.dll"))
        let violations = List[string]()
        // The shared tag catalog only formats text. Audit its implementation as well as the prompt caller.
        Check(core, owner -> owner.StartsWith(CoreNamespace, StringComparison.Ordinal), violations, allowTagFormatting: true)
        Check(tagCatalog, owner -> owner == TagCatalogType, violations)
        Check(strings, owner -> owner == WhitespaceType, violations)
        Check(strings, owner -> owner == PromptStringsType, violations)
        Assert.True(violations.Count == 0, string.Join("\n", violations))
    }

    private func Check(image ManagedAssembly, inScope Func[string, bool], violations List[string],
                       allowTagFormatting bool = false) {
        let resolver = UninstantiatedTypeNames(image)
        var methods = 0
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            if !inScope(owner) { continue }
            methods++
            let origin = "$owner::${image.Metadata.GetString(method.Name)}"
            if (method.Attributes & MethodAttributes.PinvokeImpl) != 0 {
                violations.Add("$origin uses a native import")
            }
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if instruction.OpCode is ILOpCode.Ldsfld or ILOpCode.Ldsflda or ILOpCode.Stsfld {
                        let field = resolver.ResolveFieldTarget(instruction.Token)
                        if field == nil || (!inScope(field.OwnerType) &&
                            !(instruction.OpCode == ILOpCode.Ldsfld && field.FieldName == "Empty" &&
                                (field.OwnerType is "System.String" or "System.Collections.Immutable.ImmutableArray`1"))) {
                            violations.Add("$origin accesses external static state: ${field?.FullKey()}")
                        }
                    }
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn && instruction.OpCode != ILOpCode.Calli { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        let target = call.Target
                        if !inScope(target.DeclaringType) &&
                            !(target.DeclaringType == WhitespaceType && target.MethodName == "Trim") &&
                            !(target.DeclaringType == PromptStringsType && target.MethodName == "Get") &&
                            !(allowTagFormatting && target.DeclaringType == TagCatalogType &&
                                target.MethodName is ("Start" or "Wrap")) &&
                            !PureFrameworkCall(target) {
                            violations.Add("$origin calls ${target.FullKey()}")
                        }
                    } else {
                        violations.Add("$origin contains an unresolved call")
                    }
                }
            }
        }
        Assert.True(methods > 0, "No prompt code scanned in ${image.Name}.")
    }

    private func PureFrameworkCall(target CallTarget) bool {
        let owner = target.DeclaringType
        return owner.StartsWith("System.Collections.Immutable.", StringComparison.Ordinal) ||
            (owner is "System.Collections.Generic.List`1" or "System.Collections.Generic.List`1+Enumerator" or
                "System.Collections.Generic.EqualityComparer`1" or "System.Object" or "System.String" or
                "System.Nullable`1" or "System.Math" or "System.HashCode" or "System.IDisposable" or
                "System.NotSupportedException" or "System.ArgumentOutOfRangeException" or
                "System.Text.StringBuilder" or "System.Text.Rune" or
                "System.Text.StringRuneEnumerator" or "System.Text.Json.JsonElement" or
                "System.Text.Json.JsonElement+ArrayEnumerator" or "System.Text.Json.JsonException" or
                "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler") ||
            (owner == "System.Char" && target.MethodName is "IsHighSurrogate" or "IsLowSurrogate") ||
            (owner == "System.Xml.XmlConvert" && target.MethodName == "IsXmlChar") ||
            (owner == "System.Type" && target.MethodName is "GetTypeFromHandle" or "op_Equality" or "op_Inequality")
    }
}
