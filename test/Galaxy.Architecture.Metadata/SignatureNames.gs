package Galaxy.Architecture.Metadata

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

// Resolve tokens to names: private metadata row numbers can change between builds.
public class SignatureNames : ISignatureTypeProvider[string, int32], ICustomAttributeTypeProvider[string] {
    private let assembly ManagedAssembly
    private let fullIdentity bool

    public init(assembly ManagedAssembly, fullIdentity bool = false) {
        this.assembly = assembly
        this.fullIdentity = fullIdentity
    }

    public func TypeName(handle EntityHandle) string {
        let reader = assembly.Metadata
        return switch handle.Kind {
            case HandleKind.TypeDefinition: GetTypeFromDefinition(reader, TypeDefinitionHandle(handle), 0)
            case HandleKind.TypeReference: GetTypeFromReference(reader, TypeReferenceHandle(handle), 0)
            case HandleKind.TypeSpecification: GetTypeFromSpecification(reader, 0, TypeSpecificationHandle(handle), 0)
            default: throw BadImageFormatException("Invalid type handle: ${handle.Kind}")
        }
    }

    public func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) string {
        return assembly.TypeName(reader.GetTypeDefinition(handle))
    }

    public func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) string {
        let reference = reader.GetTypeReference(handle)
        let name = reader.GetString(reference.Name)
        let parent = reference.ResolutionScope
        if parent.Kind == HandleKind.TypeReference {
            return "${TypeName(parent)}+$name"
        }
        let ns = reader.GetString(reference.Namespace)
        let qualified = if ns.Length == 0 { name } else { "$ns.$name" }
        if parent.Kind == HandleKind.AssemblyReference {
            let owner = reader.GetAssemblyReference(AssemblyReferenceHandle(parent))
            if fullIdentity {
                let culture = reader.GetString(owner.Culture)
                let key = Convert.ToHexString(reader.GetBlobBytes(owner.PublicKeyOrToken))
                return "[${reader.GetString(owner.Name)}@${owner.Version};culture=$culture;key=$key]$qualified"
            }
            return "[${reader.GetString(owner.Name)}]$qualified"
        }
        if fullIdentity && parent.Kind == HandleKind.ModuleReference {
            return "[module:${reader.GetString(reader.GetModuleReference(ModuleReferenceHandle(parent)).Name)}]$qualified"
        }
        return qualified
    }

    public func GetTypeFromSpecification(reader MetadataReader, context int32, handle TypeSpecificationHandle, rawTypeKind uint8) string {
        return reader.GetTypeSpecification(handle).DecodeSignature[string, int32](this, context)
    }

    shared {
        internal func RenderMethod(genericArity int32, parameters IEnumerable[string], result string) string {
            let arity = if genericArity == 0 { "" } else { "``$genericArity" }
            return "$arity(${string.Join(", ", parameters)}):$result"
        }

        internal func RenderArray(element string, shape ArrayShape) string ->
            "$element[rank=${shape.Rank};sizes=${string.Join(",", shape.Sizes)};lower=${string.Join(",", shape.LowerBounds)}]"
    }

    public func Method(signature MethodSignature[string]) string ->
        RenderMethod(signature.GenericParameterCount, signature.ParameterTypes, signature.ReturnType)

    public func FullMethod(method MethodDefinition) string ->
        FullSignature(method.DecodeSignature[string, int32](this, 0))

    public func CallSiteMethod(handle EntityHandle) string? {
        let reader = assembly.Metadata
        switch handle.Kind {
            case HandleKind.MethodDefinition: {
                let method = reader.GetMethodDefinition(MethodDefinitionHandle(handle))
                return "${TypeName(method.GetDeclaringType())}::${reader.GetString(method.Name)}${FullMethod(method)}"
            }
            case HandleKind.MemberReference: {
                let member = reader.GetMemberReference(MemberReferenceHandle(handle))
                if member.GetKind() != MemberReferenceKind.Method ||
                   (member.Parent.Kind != HandleKind.TypeDefinition && member.Parent.Kind != HandleKind.TypeReference &&
                    member.Parent.Kind != HandleKind.TypeSpecification) {
                    return nil
                }
                let signature = member.DecodeMethodSignature[string, int32](this, 0)
                return "${TypeName(member.Parent)}::${reader.GetString(member.Name)}${FullSignature(signature)}"
            }
            case HandleKind.MethodSpecification: {
                let spec = reader.GetMethodSpecification(MethodSpecificationHandle(handle))
                let method = CallSiteMethod(spec.Method)
                return if method == nil { nil } else { "$method<${string.Join(", ", spec.DecodeSignature[string, int32](this, 0))}>" }
            }
            default: { return nil }
        }
    }

    private func FullSignature(signature MethodSignature[string]) string ->
        "[${signature.Header.RawValue:X2};required=${signature.RequiredParameterCount}]${Method(signature)}"

    public func GetPrimitiveType(code PrimitiveTypeCode) string -> code.ToString()
    public func GetSystemType() string -> "[System.Runtime]System.Type"
    public func IsSystemType(name string) bool -> name == GetSystemType()
    public func GetTypeFromSerializedName(name string) string -> name
    public func GetUnderlyingEnumType(name string) PrimitiveTypeCode {
        if name == "[Galaxy.Testing.Common]Galaxy.Testing.Common.TestOs" || name == "Galaxy.Testing.Common.TestOs" {
            return PrimitiveTypeCode.Int32
        }
        throw BadImageFormatException("Unknown attribute enum: $name")
    }
    public func GetGenericTypeParameter(context int32, index int32) string -> "!$index"
    public func GetGenericMethodParameter(context int32, index int32) string -> "!!$index"
    public func GetGenericInstantiation(typeName string, arguments ImmutableArray[string]) string ->
        "$typeName<${string.Join(", ", arguments)}>"
    public func GetArrayType(element string, shape ArrayShape) string ->
        RenderArray(element, shape)
    public func GetSZArrayType(element string) string -> "$element[]"
    public func GetByReferenceType(element string) string -> "$element&"
    public func GetPointerType(element string) string -> "$element*"
    public func GetPinnedType(element string) string -> "pinned $element"
    public func GetFunctionPointerType(signature MethodSignature[string]) string ->
        if fullIdentity { "fnptr ${FullSignature(signature)}" } else { "fnptr ${signature.Header.CallingConvention}${Method(signature)}" }
    public func GetModifiedType(modifier string, element string, required bool) string {
        let kind = if required { "modreq" } else { "modopt" }
        return "$kind($modifier) $element"
    }
}
