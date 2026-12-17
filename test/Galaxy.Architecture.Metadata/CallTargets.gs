package Galaxy.Architecture.Metadata

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection.Metadata

public data class CallTarget(DeclaringType string, MethodName string)
public data class MethodOrigin(TypeName string, MethodName string)

// Resolves TypeDefinition, TypeReference, and TypeSpecification handles to canonical
// uninstantiated CLR full type names without assembly prefixes (e.g. "System.Threading.Tasks.Task`1").
public class UninstantiatedTypeNames : ISignatureTypeProvider[string, int32] {
    private let assembly ManagedAssembly

    public init(assembly ManagedAssembly) {
        this.assembly = assembly
    }

    public func TypeName(handle EntityHandle) string {
        let reader = assembly.Metadata
        return switch handle.Kind {
            case HandleKind.TypeDefinition: GetTypeFromDefinition(reader, TypeDefinitionHandle(handle), 0)
            case HandleKind.TypeReference: GetTypeFromReference(reader, TypeReferenceHandle(handle), 0)
            case HandleKind.TypeSpecification: GetTypeFromSpecification(reader, 0, TypeSpecificationHandle(handle), 0)
            default: ""
        }
    }

    public func ResolveCallTarget(handle EntityHandle) CallTarget? {
        if handle.IsNil {
            return nil
        }
        let reader = assembly.Metadata
        if handle.Kind == HandleKind.MethodSpecification {
            return ResolveCallTarget(reader.GetMethodSpecification(MethodSpecificationHandle(handle)).Method)
        }
        if handle.Kind == HandleKind.MethodDefinition {
            let method = reader.GetMethodDefinition(MethodDefinitionHandle(handle))
            let owner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
            return CallTarget(owner, reader.GetString(method.Name))
        }
        if handle.Kind == HandleKind.MemberReference {
            let member = reader.GetMemberReference(MemberReferenceHandle(handle))
            let owner = ResolveParentType(member.Parent)
            if owner.Length == 0 {
                return nil
            }
            return CallTarget(owner, reader.GetString(member.Name))
        }
        return nil
    }

    public func ResolveCallReturnType(handle EntityHandle) string? {
        if handle.IsNil {
            return nil
        }
        let reader = assembly.Metadata
        if handle.Kind == HandleKind.MethodSpecification {
            return ResolveCallReturnType(reader.GetMethodSpecification(MethodSpecificationHandle(handle)).Method)
        }
        if handle.Kind == HandleKind.MethodDefinition {
            let method = reader.GetMethodDefinition(MethodDefinitionHandle(handle))
            return method.DecodeSignature[string, int32](this, 0).ReturnType
        }
        if handle.Kind == HandleKind.MemberReference {
            let member = reader.GetMemberReference(MemberReferenceHandle(handle))
            if member.GetKind() != MemberReferenceKind.Method {
                return nil
            }
            return member.DecodeMethodSignature[string, int32](this, 0).ReturnType
        }
        return nil
    }

    public func ResolveFieldName(handle EntityHandle) string? {
        if handle.IsNil {
            return nil
        }
        let reader = assembly.Metadata
        if handle.Kind == HandleKind.FieldDefinition {
            let field = reader.GetFieldDefinition(FieldDefinitionHandle(handle))
            let owner = assembly.TypeName(reader.GetTypeDefinition(field.GetDeclaringType()))
            return "$owner::${reader.GetString(field.Name)}"
        }
        if handle.Kind == HandleKind.MemberReference {
            let member = reader.GetMemberReference(MemberReferenceHandle(handle))
            let owner = ResolveParentType(member.Parent)
            return "$owner::${reader.GetString(member.Name)}"
        }
        return nil
    }

    public func MapAsyncStateMachines() Dictionary[string, MethodOrigin] {
        let reader = assembly.Metadata
        let origins = Dictionary[string, MethodOrigin](StringComparer.Ordinal)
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
                        if normalized.Length > 0 {
                            origins[normalized] = MethodOrigin(ownerType, reader.GetString(method.Name))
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

    private func ResolveParentType(parent EntityHandle) string {
        if parent.Kind == HandleKind.MethodDefinition {
            let method = assembly.Metadata.GetMethodDefinition(MethodDefinitionHandle(parent))
            return assembly.TypeName(assembly.Metadata.GetTypeDefinition(method.GetDeclaringType()))
        }
        return TypeName(parent)
    }

    private func NormalizeSerializedTypeName(raw string) string {
        var name = raw
        let comma = name.IndexOf(',')
        if comma >= 0 {
            name = name.Substring(0, comma)
        }
        return name.Replace("\\+", "+").Trim()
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
        return if ns.Length == 0 { name } else { "$ns.$name" }
    }

    public func GetTypeFromSpecification(reader MetadataReader, context int32, handle TypeSpecificationHandle, rawTypeKind uint8) string {
        return reader.GetTypeSpecification(handle).DecodeSignature[string, int32](this, context)
    }

    public func GetPrimitiveType(code PrimitiveTypeCode) string -> code.ToString()
    public func GetGenericTypeParameter(context int32, index int32) string -> "!$index"
    public func GetGenericMethodParameter(context int32, index int32) string -> "!!$index"
    public func GetGenericInstantiation(typeName string, arguments ImmutableArray[string]) string -> typeName
    public func GetArrayType(element string, shape ArrayShape) string -> "$element[]"
    public func GetSZArrayType(element string) string -> "$element[]"
    public func GetByReferenceType(element string) string -> "$element&"
    public func GetPointerType(element string) string -> "$element*"
    public func GetPinnedType(element string) string -> element
    public func GetFunctionPointerType(signature MethodSignature[string]) string -> "fnptr"
    public func GetModifiedType(modifier string, element string, required bool) string -> element
}
