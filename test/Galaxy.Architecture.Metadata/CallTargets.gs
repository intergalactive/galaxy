package Galaxy.Architecture.Metadata

import System
import System.Collections.Frozen
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

public class ResolvedType {
    public let Name string
    public let GenericArgs ImmutableArray[ResolvedType]
    public let ByRefElement ResolvedType? = nil
    internal let IsReferenceType bool = false

    public init(name string, genericArgs ImmutableArray[ResolvedType], isReferenceType bool = false) {
        Name = name
        GenericArgs = genericArgs
        IsReferenceType = isReferenceType
    }

    public init(name string, isReferenceType bool = false) {
        Name = name
        GenericArgs = ImmutableArray[ResolvedType].Empty
        IsReferenceType = isReferenceType
    }

    internal init(element ResolvedType) {
        Name = "${element.Format()}&"
        GenericArgs = ImmutableArray[ResolvedType].Empty
        ByRefElement = element
    }

    public func Format() string {
        if GenericArgs.Length == 0 {
            return Name
        }
        let parts = [GenericArgs.Length]string
        for i in 0 ... GenericArgs.Length {
            parts[i] = GenericArgs[i].Format()
        }
        return "$Name<${string.Join(", ", parts)}>"
    }
}

public class GenericTypeContext {
    public let TypeArgs ImmutableArray[ResolvedType]
    public let MethodArgs ImmutableArray[ResolvedType]

    public init(typeArgs ImmutableArray[ResolvedType], methodArgs ImmutableArray[ResolvedType]) {
        TypeArgs = typeArgs
        MethodArgs = methodArgs
    }

    shared {
        public let Empty GenericTypeContext = GenericTypeContext(
            ImmutableArray[ResolvedType].Empty,
            ImmutableArray[ResolvedType].Empty
        )
    }
}

public data class CallTarget(DeclaringType string, MethodName string, Signature string) {
    public func FullKey() string -> "$DeclaringType::$MethodName$Signature"
}

public data class MethodOrigin(TypeName string, MethodName string, Signature string, FullSignature string?) {
    public func MethodKey() string -> "$MethodName$Signature"
}

public data class FieldTarget(OwnerType string, FieldName string, OwnerIdentity string, OwnerIsReferenceType bool) {
    public func FullKey() string -> "$OwnerIdentity::$FieldName"
}

public class CallInfo {
    public let Target CallTarget
    public let ProducedType ResolvedType?
    public let PopCount int32
    public let PushesResult bool
    public let HasReceiver bool
    private let parameterTypes ImmutableArray[ResolvedType]

    public init(
        target CallTarget, producedType ResolvedType?, popCount int32, pushesResult bool, hasReceiver bool,
        parameterTypes ImmutableArray[ResolvedType]
    ) {
        Target = target
        ProducedType = producedType
        PopCount = popCount
        PushesResult = pushesResult
        HasReceiver = hasReceiver
        this.parameterTypes = parameterTypes
    }

    public func ParameterFromTop(operand int32) ResolvedType? ->
        if operand < parameterTypes.Length { parameterTypes[parameterTypes.Length - 1 - operand] } else { nil }

    public func ByRefParameterFromTop(operand int32) ResolvedType? -> ParameterFromTop(operand)?.ByRefElement
}

// Resolves TypeDefinition, TypeReference, TypeSpecification, and MethodSpecification handles
// with concrete generic argument substitution and optional assembly-name prefixes.
public class UninstantiatedTypeNames : ISignatureTypeProvider[ResolvedType, GenericTypeContext] {
    private let assembly ManagedAssembly
    private let readonlyFields Lazy[FrozenDictionary[(string, string), bool]]
    private let qualifiedNames SignatureNames?

    public init(assembly ManagedAssembly, qualifyTypes bool = false) {
        this.assembly = assembly
        qualifiedNames = if qualifyTypes { SignatureNames(assembly) } else { nil }
        readonlyFields = Lazy[FrozenDictionary[(string, string), bool]](IndexFieldMutability)
    }

    private func IndexFieldMutability() FrozenDictionary[(string, string), bool] {
        let reader = assembly.Metadata
        let fields = Dictionary[(string, string), bool]()
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            let owner = assembly.TypeName(typeDef)
            for fieldHandle in typeDef.GetFields() {
                let field = reader.GetFieldDefinition(fieldHandle)
                let _ = fields.TryAdd((owner, reader.GetString(field.Name)),
                    (field.Attributes & System.Reflection.FieldAttributes.InitOnly) != 0)
            }
        }
        return FrozenDictionary.ToFrozenDictionary[(string, string), bool](fields)
    }

    public func ResolveType(handle EntityHandle) ResolvedType -> ResolveType(handle, GenericTypeContext.Empty)

    public func ResolveType(handle EntityHandle, context GenericTypeContext) ResolvedType {
        let reader = assembly.Metadata
        return switch handle.Kind {
            case HandleKind.TypeDefinition: GetTypeFromDefinition(reader, TypeDefinitionHandle(handle), 0)
            case HandleKind.TypeReference: GetTypeFromReference(reader, TypeReferenceHandle(handle), 0)
            case HandleKind.TypeSpecification: GetTypeFromSpecification(reader, context, TypeSpecificationHandle(handle), 0)
            default: ResolvedType("")
        }
    }

    public func TypeName(handle EntityHandle) string -> ResolveType(handle).Name

    public func FormatMethodSignature(method MethodDefinition) string {
        let sig = method.DecodeSignature[ResolvedType, GenericTypeContext](this, GenericTypeContext.Empty)
        return FormatSignature(sig)
    }

    public func ResolveCallInfo(opCode ILOpCode, handle EntityHandle) CallInfo? {
        if handle.IsNil {
            return nil
        }
        let reader = assembly.Metadata
        if opCode == ILOpCode.Calli {
            if handle.Kind != HandleKind.StandaloneSignature {
                return nil
            }
            try {
                let signature = reader.GetStandaloneSignature(StandaloneSignatureHandle(handle))
                    .DecodeMethodSignature[ResolvedType, GenericTypeContext](this, GenericTypeContext.Empty)
                let target = CallTarget("indirect", "calli", FormatSignature(signature))
                return BuildCallInfo(opCode, target, ResolvedType(""), signature)
            } catch (BadImageFormatException) {
                return nil
            }
        }
        var innerHandle = handle
        var methodArgs = ImmutableArray[ResolvedType].Empty
        if innerHandle.Kind == HandleKind.MethodSpecification {
            let spec = reader.GetMethodSpecification(MethodSpecificationHandle(innerHandle))
            methodArgs = spec.DecodeSignature[ResolvedType, GenericTypeContext](this, GenericTypeContext.Empty)
            innerHandle = spec.Method
        }

        if innerHandle.Kind == HandleKind.MethodDefinition {
            let method = reader.GetMethodDefinition(MethodDefinitionHandle(innerHandle))
            let owner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
            let methodName = reader.GetString(method.Name)
            let sig = method.DecodeSignature[ResolvedType, GenericTypeContext](
                this,
                GenericTypeContext(ImmutableArray[ResolvedType].Empty, methodArgs)
            )
            let target = CallTarget(owner, methodName, FormatSignature(sig))
            return BuildCallInfo(opCode, target, ResolvedType(owner), sig)
        }

        if innerHandle.Kind == HandleKind.MemberReference {
            let member = reader.GetMemberReference(MemberReferenceHandle(innerHandle))
            if member.GetKind() != MemberReferenceKind.Method {
                return nil
            }
            let ownerResolved = ResolveParentResolvedType(member.Parent)
            if ownerResolved.Name.Length == 0 {
                return nil
            }
            let methodName = reader.GetString(member.Name)
            let sig = member.DecodeMethodSignature[ResolvedType, GenericTypeContext](
                this,
                GenericTypeContext(ownerResolved.GenericArgs, methodArgs)
            )
            let target = CallTarget(ownerResolved.Name, methodName, FormatSignature(sig))
            return BuildCallInfo(opCode, target, ownerResolved, sig)
        }

        return nil
    }

    public func ResolveCallTarget(handle EntityHandle) CallTarget? {
        return ResolveCallInfo(ILOpCode.Call, handle)?.Target
    }

    public func ResolveProducedType(opCode ILOpCode, handle EntityHandle) ResolvedType? {
        return ResolveCallInfo(opCode, handle)?.ProducedType
    }

    public func ResolveFieldTarget(handle EntityHandle) FieldTarget? {
        if handle.IsNil {
            return nil
        }
        let reader = assembly.Metadata
        if handle.Kind == HandleKind.FieldDefinition {
            let field = reader.GetFieldDefinition(FieldDefinitionHandle(handle))
            let owner = GetTypeFromDefinition(reader, field.GetDeclaringType(), 0)
            return FieldTarget(owner.Name, reader.GetString(field.Name), owner.Name, owner.IsReferenceType)
        }
        if handle.Kind == HandleKind.MemberReference {
            let member = reader.GetMemberReference(MemberReferenceHandle(handle))
            let owner = ResolveType(member.Parent)
            if owner.Name.Length == 0 {
                return nil
            }
            let identity = SignatureNames(assembly, true).TypeName(member.Parent)
            return FieldTarget(owner.Name, reader.GetString(member.Name), identity, owner.IsReferenceType)
        }
        return nil
    }

    public func ResolveFieldName(handle EntityHandle) string? -> ResolveFieldTarget(handle)?.FullKey()

    public func IsReadOnlyField(field FieldTarget) bool {
        if field.OwnerIdentity != field.OwnerType &&
           !field.OwnerIdentity.StartsWith("${field.OwnerType}<", StringComparison.Ordinal) {
            return false
        }
        return readonlyFields.Value.TryGetValue((field.OwnerType, field.FieldName), out let isReadOnly) && isReadOnly
    }

    public func MapAsyncStateMachines(signatures SignatureNames) Dictionary[string, MethodOrigin] {
        let reader = assembly.Metadata
        let origins = Dictionary[string, MethodOrigin](StringComparer.Ordinal)
        let ambiguous = HashSet[string](StringComparer.Ordinal)
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            let ownerType = assembly.TypeName(typeDef)
            for methodHandle in typeDef.GetMethods() {
                let method = reader.GetMethodDefinition(methodHandle)
                for attrHandle in method.GetCustomAttributes() {
                    let attr = reader.GetCustomAttribute(attrHandle)
                    if assembly.AttributeName(attr) != "System.Runtime.CompilerServices.AsyncStateMachineAttribute" {
                        continue
                    }
                    var blob = reader.GetBlobReader(attr.Value)
                    if blob.RemainingBytes < 3 || blob.ReadUInt16() != 1 {
                        continue
                    }
                    if let rawName = blob.ReadSerializedString() {
                        let normalized = NormalizeSerializedTypeName(rawName)
                        if normalized.Length > 0 && !ambiguous.Contains(normalized) {
                            let origin = MethodOrigin(
                                ownerType,
                                reader.GetString(method.Name),
                                FormatMethodSignature(method),
                                signatures.FullMethod(method)
                            )
                            if !origins.TryAdd(normalized, origin) {
                                let _ = origins.Remove(normalized)
                                let _ = ambiguous.Add(normalized)
                            }
                        }
                    }
                }
            }
        }
        return origins
    }

    public func ImplementsInterface(definition TypeDefinition, interfaceFullName string) bool {
        let reader = assembly.Metadata
        for handle in definition.GetInterfaceImplementations() {
            let iface = reader.GetInterfaceImplementation(handle).Interface
            if TypeName(iface) == interfaceFullName {
                return true
            }
        }
        return false
    }

    private func BuildCallInfo(
        opCode ILOpCode,
        target CallTarget,
        ownerType ResolvedType,
        sig MethodSignature[ResolvedType]
    ) CallInfo {
        if opCode == ILOpCode.Newobj {
            return CallInfo(target, ownerType, sig.ParameterTypes.Length, true, false, sig.ParameterTypes)
        }
        let hasThis = sig.Header.IsInstance && !sig.Header.HasExplicitThis
        let popCount = sig.ParameterTypes.Length + (if hasThis { 1 } else { 0 })
        let pushes = sig.ReturnType.Name != "Void"
        let produced = if pushes { sig.ReturnType } else { nil }
        return CallInfo(target, produced, popCount, pushes, hasThis, sig.ParameterTypes)
    }

    private func FormatSignature(signature MethodSignature[ResolvedType]) string {
        let paramCount = signature.ParameterTypes.Length
        let params = [paramCount]string
        for i in 0 ... paramCount {
            params[i] = signature.ParameterTypes[i].Format()
        }
        return SignatureNames.RenderMethod(signature.GenericParameterCount, params, signature.ReturnType.Format())
    }

    private func ResolveParentResolvedType(parent EntityHandle) ResolvedType {
        if parent.Kind == HandleKind.MethodDefinition {
            let method = assembly.Metadata.GetMethodDefinition(MethodDefinitionHandle(parent))
            return ResolvedType(assembly.TypeName(assembly.Metadata.GetTypeDefinition(method.GetDeclaringType())))
        }
        return ResolveType(parent)
    }

    private func NormalizeSerializedTypeName(raw string) string {
        var name = raw
        let comma = name.IndexOf(',')
        if comma >= 0 {
            name = name.Substring(0, comma)
        }
        return name.Replace("\\+", "+").Trim()
    }

    public func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) ResolvedType {
        let definition = reader.GetTypeDefinition(handle)
        let baseType = definition.BaseType
        let parent = if !baseType.IsNil {
            switch baseType.Kind {
                case HandleKind.TypeReference: UnqualifiedReferenceName(reader, TypeReferenceHandle(baseType))
                case HandleKind.TypeDefinition: assembly.TypeName(reader.GetTypeDefinition(TypeDefinitionHandle(baseType)))
                default: ""
            }
        } else { "" }
        let isReference = !baseType.IsNil && parent != "System.ValueType" && parent != "System.Enum"
        let name = assembly.TypeName(definition)
        return ResolvedType(if qualifiedNames != nil { "[${assembly.Name}]$name" } else { name }, isReference)
    }

    public func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) ResolvedType {
        let name = if let names = qualifiedNames {
            let resolved = names.GetTypeFromReference(reader, handle, rawTypeKind)
            if resolved.StartsWith("[", StringComparison.Ordinal) { resolved } else { "[${assembly.Name}]$resolved" }
        } else { UnqualifiedReferenceName(reader, handle) }
        return ResolvedType(name, rawTypeKind == uint8(SignatureTypeKind.Class))
    }

    private func UnqualifiedReferenceName(reader MetadataReader, handle TypeReferenceHandle) string {
        let reference = reader.GetTypeReference(handle)
        let name = reader.GetString(reference.Name)
        let parent = reference.ResolutionScope
        if parent.Kind == HandleKind.TypeReference {
            return "${UnqualifiedReferenceName(reader, TypeReferenceHandle(parent))}+$name"
        }
        let ns = reader.GetString(reference.Namespace)
        return if ns.Length == 0 { name } else { "$ns.$name" }
    }

    public func GetTypeFromSpecification(
        reader MetadataReader,
        context GenericTypeContext,
        handle TypeSpecificationHandle,
        rawTypeKind uint8
    ) ResolvedType {
        return reader.GetTypeSpecification(handle).DecodeSignature[ResolvedType, GenericTypeContext](this, context)
    }

    public func GetPrimitiveType(code PrimitiveTypeCode) ResolvedType -> ResolvedType(code.ToString())

    public func GetGenericTypeParameter(context GenericTypeContext, index int32) ResolvedType {
        if index >= 0 && index < context.TypeArgs.Length {
            return context.TypeArgs[index]
        }
        return ResolvedType("!$index")
    }

    public func GetGenericMethodParameter(context GenericTypeContext, index int32) ResolvedType {
        if index >= 0 && index < context.MethodArgs.Length {
            return context.MethodArgs[index]
        }
        return ResolvedType("!!$index")
    }

    public func GetGenericInstantiation(genericType ResolvedType, arguments ImmutableArray[ResolvedType]) ResolvedType ->
        ResolvedType(genericType.Name, arguments, genericType.IsReferenceType)

    public func GetArrayType(element ResolvedType, shape ArrayShape) ResolvedType ->
        ResolvedType(SignatureNames.RenderArray(element.Format(), shape))

    public func GetSZArrayType(element ResolvedType) ResolvedType ->
        ResolvedType("${element.Format()}[]")

    public func GetByReferenceType(element ResolvedType) ResolvedType -> ResolvedType(element)

    public func GetPointerType(element ResolvedType) ResolvedType ->
        ResolvedType("${element.Format()}*")

    public func GetPinnedType(element ResolvedType) ResolvedType -> element

    public func GetFunctionPointerType(signature MethodSignature[ResolvedType]) ResolvedType ->
        ResolvedType("fnptr")

    public func GetModifiedType(modifier ResolvedType, element ResolvedType, required bool) ResolvedType -> element
}
