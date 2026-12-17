package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection
import System.Reflection.Metadata

internal class CoreExposure {
    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let names SignatureNames
    private let forbidden List[string] = List[string]()
    private let explicitBodies HashSet[MethodDefinitionHandle] = HashSet[MethodDefinitionHandle]()
    internal let Entries SortedSet[string] = SortedSet[string](StringComparer.Ordinal)

    internal init(assembly ManagedAssembly) {
        this.assembly = assembly
        reader = assembly.Metadata
        names = SignatureNames(assembly)
        CheckFriends()
        for handle in reader.TypeDefinitions {
            let definition = reader.GetTypeDefinition(handle)
            if Visible(definition) {
                ReadType(definition)
            }
        }
    }

    internal func Check(allowlist []string) []string {
        let errors = List[string](forbidden)
        let allowed = SortedSet[string](allowlist, StringComparer.Ordinal)
        for entry in Entries {
            if !allowed.Remove(entry) {
                errors.Add("Unlisted: $entry")
            }
        }
        for entry in allowed {
            errors.Add("Stale: $entry")
        }
        return errors.ToArray()
    }

    private func CheckFriends() {
        for handle in reader.GetAssemblyDefinition().GetCustomAttributes() {
            let attribute = reader.GetCustomAttribute(handle)
            if assembly.AttributeName(attribute) != "System.Runtime.CompilerServices.InternalsVisibleToAttribute" {
                continue
            }
            var blob = reader.GetBlobReader(attribute.Value)
            if blob.ReadUInt16() != 1 {
                throw BadImageFormatException("Invalid InternalsVisibleTo attribute.")
            }
            // Parse the simple name so a PublicKey suffix cannot change the tier.
            let friend = AssemblyName(blob.ReadSerializedString()!!).Name!!
            let tier = LayeringRules.Classify(friend)
            if tier != Tier.External && tier != Tier.Core {
                forbidden.Add("InternalsVisibleTo: $friend")
            }
        }
    }

    private func Expose(entry string, attributes CustomAttributeHandleCollection) {
        if !Entries.Add(entry) {
            throw InvalidOperationException("Ambiguous surface entry: $entry")
        }
        for handle in attributes {
            if assembly.AttributeName(reader.GetCustomAttribute(handle)) == "Galaxy.Base.ProcessGlobalMutatorAttribute" {
                forbidden.Add("ProcessGlobalMutator: $entry")
            }
        }
    }

    private func Visible(definition TypeDefinition) bool {
        let access = definition.Attributes & TypeAttributes.VisibilityMask
        if !definition.IsNested {
            return access == TypeAttributes.Public
        }
        return (access == TypeAttributes.NestedPublic || access == TypeAttributes.NestedFamily ||
                access == TypeAttributes.NestedFamORAssem) &&
               Visible(reader.GetTypeDefinition(definition.GetDeclaringType()))
    }

    private func VisibleInterface(owner EntityHandle) bool {
        if owner.Kind == HandleKind.TypeReference {
            return true
        }
        if owner.Kind == HandleKind.TypeDefinition {
            let definition = reader.GetTypeDefinition(TypeDefinitionHandle(owner))
            return (definition.Attributes & TypeAttributes.Interface) != TypeAttributes(0) && Visible(definition)
        }
        if owner.Kind != HandleKind.TypeSpecification {
            return false
        }

        // A constructed interface's visibility comes from its generic definition.
        let spec = reader.GetTypeSpecification(TypeSpecificationHandle(owner))
        var blob = reader.GetBlobReader(spec.Signature)
        var code = blob.ReadSignatureTypeCode()
        while code == SignatureTypeCode.RequiredModifier || code == SignatureTypeCode.OptionalModifier {
            let _ = blob.ReadTypeHandle()
            code = blob.ReadSignatureTypeCode()
        }
        if code == SignatureTypeCode.GenericTypeInstance {
            code = blob.ReadSignatureTypeCode()
        }
        return code == SignatureTypeCode.TypeHandle && VisibleInterface(blob.ReadTypeHandle())
    }

    private func Accessible(handle MethodDefinitionHandle) bool {
        if handle.IsNil {
            return false
        }
        let access = reader.GetMethodDefinition(handle).Attributes & MethodAttributes.MemberAccessMask
        return access == MethodAttributes.Public || access == MethodAttributes.Family ||
               access == MethodAttributes.FamORAssem || explicitBodies.Contains(handle)
    }

    private func ReadType(definition TypeDefinition) {
        let owner = assembly.TypeName(definition)
        let access = definition.Attributes & TypeAttributes.VisibilityMask
        let bases = List[string]()
        if !definition.BaseType.IsNil {
            bases.Add(names.TypeName(definition.BaseType))
        }
        for handle in definition.GetInterfaceImplementations() {
            bases.Add(names.TypeName(reader.GetInterfaceImplementation(handle).Interface))
        }
        bases.Sort(StringComparer.Ordinal)
        let suffix = if bases.Count == 0 { "" } else { " : ${string.Join(", ", bases)}" }
        Expose("type $access $owner$suffix", definition.GetCustomAttributes())

        for handle in definition.GetFields() {
            let field = reader.GetFieldDefinition(handle)
            let visibility = field.Attributes & FieldAttributes.FieldAccessMask
            if visibility == FieldAttributes.Public || visibility == FieldAttributes.Family || visibility == FieldAttributes.FamORAssem {
                let signature = field.DecodeSignature[string, int32](names, 0)
                Expose("field ${field.Attributes} $owner::${reader.GetString(field.Name)}:$signature", field.GetCustomAttributes())
            }
        }

        // Private bodies can be called through the public interface slot in MethodImpl.
        for handle in definition.GetMethodImplementations() {
            let implementation = reader.GetMethodImplementation(handle)
            if implementation.MethodBody.Kind != HandleKind.MethodDefinition {
                continue
            }
            let declaration = implementation.MethodDeclaration
            let contract = if declaration.Kind == HandleKind.MethodDefinition {
                EntityHandle(reader.GetMethodDefinition(MethodDefinitionHandle(declaration)).GetDeclaringType())
            } else {
                reader.GetMemberReference(MemberReferenceHandle(declaration)).Parent
            }
            if VisibleInterface(contract) {
                let _ = explicitBodies.Add(MethodDefinitionHandle(implementation.MethodBody))
            }
        }

        // Accessors are exposed methods too: keep their individual visibility and attributes.
        for handle in definition.GetMethods() {
            if Accessible(handle) {
                let method = reader.GetMethodDefinition(handle)
                let visibility = method.Attributes & MethodAttributes.MemberAccessMask
                let mode = if (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) { "static " } else { "" }
                let signature = names.Method(method.DecodeSignature[string, int32](names, 0))
                Expose("method $visibility $mode$owner::${reader.GetString(method.Name)}$signature", method.GetCustomAttributes())
            }
        }

        for handle in definition.GetProperties() {
            let property = reader.GetPropertyDefinition(handle)
            let methods = property.GetAccessors()
            if Accessible(methods.Getter) || Accessible(methods.Setter) {
                let signature = names.Method(property.DecodeSignature[string, int32](names, 0))
                Expose("property $owner::${reader.GetString(property.Name)}$signature", property.GetCustomAttributes())
            }
        }

        for handle in definition.GetEvents() {
            let eventInfo = reader.GetEventDefinition(handle)
            let methods = eventInfo.GetAccessors()
            if Accessible(methods.Adder) || Accessible(methods.Remover) || Accessible(methods.Raiser) {
                let signature = names.TypeName(eventInfo.Type)
                Expose("event $owner::${reader.GetString(eventInfo.Name)}:$signature", eventInfo.GetCustomAttributes())
            }
        }
    }
}
