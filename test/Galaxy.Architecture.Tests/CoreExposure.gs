package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

internal class CoreExposure {
    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let names SignatureNames
    private let contractNames ContractSignatureProvider = ContractSignatureProvider()
    private let externals ExternalAssemblyIndex
    private let forbidden List[string] = List[string]()
    private let callableBodies HashSet[MethodDefinitionHandle] = HashSet[MethodDefinitionHandle]()
    private let hiddenVisibleTypes HashSet[TypeDefinitionHandle] = HashSet[TypeDefinitionHandle]()
    internal let Entries SortedSet[string] = SortedSet[string](StringComparer.Ordinal)

    internal init(assembly ManagedAssembly) {
        this.assembly = assembly
        reader = assembly.Metadata
        names = SignatureNames(assembly)
        externals = ExternalAssemblyIndex(assembly.FilePath)
        try {
            CheckFriends()
            for handle in reader.TypeDefinitions {
                CollectCallableMembers(handle, reader.GetTypeDefinition(handle))
            }
            for handle in reader.TypeDefinitions {
                let definition = reader.GetTypeDefinition(handle)
                if Visible(reader, definition) {
                    ReadType(definition)
                } else {
                    CheckHiddenType(handle, definition)
                }
            }
        } finally {
            externals.Dispose()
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
        CheckMutator(entry, attributes)
    }

    private func CheckMutator(entry string, attributes CustomAttributeHandleCollection) {
        for handle in attributes {
            if assembly.AttributeName(reader.GetCustomAttribute(handle)) == "Galaxy.Base.ProcessGlobalMutatorAttribute" {
                forbidden.Add("ProcessGlobalMutator: $entry")
                return
            }
        }
    }

    private func Visible(metadata MetadataReader, definition TypeDefinition) bool {
        let access = definition.Attributes & TypeAttributes.VisibilityMask
        if !definition.IsNested {
            return access == TypeAttributes.Public
        }
        return (access == TypeAttributes.NestedPublic || access == TypeAttributes.NestedFamily ||
                access == TypeAttributes.NestedFamORAssem) &&
               Visible(metadata, metadata.GetTypeDefinition(definition.GetDeclaringType()))
    }

    private func VisibleInterface(metadata MetadataReader, owner EntityHandle) bool {
        let unwrapped = UnwrapTypeHandle(metadata, owner)
        if unwrapped.IsNil {
            return false
        }
        if unwrapped.Kind == HandleKind.TypeDefinition {
            let definition = metadata.GetTypeDefinition(TypeDefinitionHandle(unwrapped))
            return (definition.Attributes & TypeAttributes.Interface) != TypeAttributes(0) && Visible(metadata, definition)
        }
        if unwrapped.Kind == HandleKind.TypeReference {
            if let resolved = externals.Resolve(metadata, TypeReferenceHandle(unwrapped)) {
                let targetReader = resolved.Assembly.Metadata
                let definition = targetReader.GetTypeDefinition(resolved.Handle)
                return (definition.Attributes & TypeAttributes.Interface) != TypeAttributes(0) && Visible(targetReader, definition)
            }
            return true
        }
        return false
    }

    private func UnwrapTypeHandle(metadata MetadataReader, owner EntityHandle) EntityHandle {
        if owner.Kind == HandleKind.TypeDefinition || owner.Kind == HandleKind.TypeReference {
            return owner
        }
        if owner.Kind != HandleKind.TypeSpecification {
            return default
        }
        // A constructed interface's visibility comes from its generic definition.
        let spec = metadata.GetTypeSpecification(TypeSpecificationHandle(owner))
        var blob = metadata.GetBlobReader(spec.Signature)
        var code = blob.ReadSignatureTypeCode()
        while code == SignatureTypeCode.RequiredModifier || code == SignatureTypeCode.OptionalModifier {
            let _ = blob.ReadTypeHandle()
            code = blob.ReadSignatureTypeCode()
        }
        if code == SignatureTypeCode.GenericTypeInstance {
            code = blob.ReadSignatureTypeCode()
        }
        return if code == SignatureTypeCode.TypeHandle { blob.ReadTypeHandle() } else { default }
    }

    private func DecodeTypeTarget(metadata MetadataReader, owner EntityHandle, context ImmutableArray[string]) DecodedType? {
        if owner.Kind == HandleKind.TypeDefinition {
            let name = contractNames.DefinitionTypeName(metadata, metadata.GetTypeDefinition(TypeDefinitionHandle(owner)))
            return DecodedType(owner, ImmutableArray[string].Empty, name)
        }
        if owner.Kind == HandleKind.TypeReference {
            let name = contractNames.ReferenceTypeName(metadata, TypeReferenceHandle(owner))
            return DecodedType(owner, ImmutableArray[string].Empty, name)
        }
        if owner.Kind != HandleKind.TypeSpecification {
            return nil
        }

        let spec = metadata.GetTypeSpecification(TypeSpecificationHandle(owner))
        var blob = metadata.GetBlobReader(spec.Signature)
        var code = blob.ReadSignatureTypeCode()
        while code == SignatureTypeCode.RequiredModifier || code == SignatureTypeCode.OptionalModifier {
            let _ = blob.ReadTypeHandle()
            code = blob.ReadSignatureTypeCode()
        }
        if code == SignatureTypeCode.GenericTypeInstance {
            code = blob.ReadSignatureTypeCode()
            if code != SignatureTypeCode.TypeHandle {
                return nil
            }
            let genericDef = blob.ReadTypeHandle()
            let argCount = blob.ReadCompressedInteger()
            let decoder = SignatureDecoder[string, ImmutableArray[string]](contractNames, metadata, context)
            let builder = ImmutableArray.CreateBuilder[string](argCount)
            for _ in 0 ... argCount {
                builder.Add(decoder.DecodeType(ref blob))
            }
            let args = builder.MoveToImmutable()
            let baseName = if genericDef.Kind == HandleKind.TypeDefinition {
                contractNames.DefinitionTypeName(metadata, metadata.GetTypeDefinition(TypeDefinitionHandle(genericDef)))
            } else if genericDef.Kind == HandleKind.TypeReference {
                contractNames.ReferenceTypeName(metadata, TypeReferenceHandle(genericDef))
            } else {
                return nil
            }
            return DecodedType(genericDef, args, contractNames.GetGenericInstantiation(baseName, args))
        }
        if code == SignatureTypeCode.TypeHandle {
            return DecodeTypeTarget(metadata, blob.ReadTypeHandle(), context)
        }
        return nil
    }

    private func GenericTypeContext(definition TypeDefinition) ImmutableArray[string] {
        let count = definition.GetGenericParameters().Count
        if count == 0 {
            return ImmutableArray[string].Empty
        }
        let builder = ImmutableArray.CreateBuilder[string](count)
        for i in 0 ... count {
            builder.Add("!$i")
        }
        return builder.MoveToImmutable()
    }

    private func OpenMemberSignature(reference MemberReference) string {
        // A MemberRef identifies an open overload even when its parent is constructed.
        return contractNames.Method(reference.DecodeMethodSignature[string, ImmutableArray[string]](contractNames, ImmutableArray[string].Empty))
    }

    private func ResolveMethodBody(metadata MetadataReader, body EntityHandle) MethodDefinitionHandle {
        if body.Kind == HandleKind.MethodDefinition {
            return MethodDefinitionHandle(body)
        }
        if body.Kind != HandleKind.MemberReference {
            return default
        }
        let memberRef = metadata.GetMemberReference(MemberReferenceHandle(body))
        let owner = UnwrapTypeHandle(metadata, memberRef.Parent)
        if owner.IsNil || owner.Kind != HandleKind.TypeDefinition {
            return default
        }
        let targetDef = metadata.GetTypeDefinition(TypeDefinitionHandle(owner))
        let name = metadata.GetString(memberRef.Name)
        let expected = OpenMemberSignature(memberRef)
        for handle in targetDef.GetMethods() {
            let candidate = metadata.GetMethodDefinition(handle)
            if metadata.GetString(candidate.Name) != name {
                continue
            }
            let signature = contractNames.Method(candidate.DecodeSignature[string, ImmutableArray[string]](contractNames, ImmutableArray[string].Empty))
            if signature == expected {
                return handle
            }
        }
        return default
    }

    // Scope reachability to one inheritance chain: an interface introduced by
    // a derived class can bind an inherited method without exposing its siblings.
    private func CollectCallableMembers(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        let chain = BuildBaseChain(typeHandle, definition, out let unresolvedBase)
        let slots = VirtualSlots()
        for step in chain {
            CollectExplicitBindings(step, slots)
            if (step.Definition.Attributes & TypeAttributes.Interface) == TypeAttributes(0) {
                CollectClassBindings(step, slots)
            }
        }
        if (definition.Attributes & TypeAttributes.Interface) == TypeAttributes(0) {
            CollectInheritedContracts(chain, slots, unresolvedBase)
        }
        for body in slots.Reachable() {
            if Object.ReferenceEquals(body.Metadata, reader) {
                let _ = callableBodies.Add(body.Handle)
                let _ = hiddenVisibleTypes.Add(reader.GetMethodDefinition(body.Handle).GetDeclaringType())
            }
        }
    }

    private func CollectExplicitBindings(step BaseStep, slots VirtualSlots) {
        let metadata = step.Metadata
        for handle in step.Definition.GetMethodImplementations() {
            let implementation = metadata.GetMethodImplementation(handle)
            let declaration = implementation.MethodDeclaration
            let body = MethodSlot(metadata, ResolveMethodBody(metadata, implementation.MethodBody))
            if declaration.Kind == HandleKind.MethodDefinition {
                let declared = MethodDefinitionHandle(declaration)
                let declMethod = metadata.GetMethodDefinition(declared)
                if !VisibleInterface(metadata, EntityHandle(declMethod.GetDeclaringType())) {
                    slots.Bind(MethodSlot(metadata, declared), body)
                    continue
                }
                let contractName = contractNames.DefinitionTypeName(metadata, metadata.GetTypeDefinition(declMethod.GetDeclaringType()))
                let methodName = metadata.GetString(declMethod.Name)
                let signature = contractNames.Method(declMethod.DecodeSignature[string, ImmutableArray[string]](contractNames, ImmutableArray[string].Empty))
                let _ = step.ExplicitSlots.Add("$contractName::$methodName$signature")
            } else if declaration.Kind == HandleKind.MemberReference {
                let declRef = metadata.GetMemberReference(MemberReferenceHandle(declaration))
                // Decode in the constructed base's context, e.g. Base<int> : IGeneric<int>.
                let decoded = DecodeTypeTarget(metadata, declRef.Parent, step.Context)
                if decoded == nil {
                    continue
                }
                let methodName = metadata.GetString(declRef.Name)
                if !VisibleInterface(metadata, declRef.Parent) {
                    BindClassSlot(decoded.Handle, ImmutableArray[string].Empty, methodName, OpenMemberSignature(declRef), body, slots)
                    continue
                }
                let signature = contractNames.Method(declRef.DecodeMethodSignature[string, ImmutableArray[string]](contractNames, decoded.TypeArguments))
                let _ = step.ExplicitSlots.Add("${decoded.ContractName}::$methodName$signature")
            } else {
                continue
            }
            slots.Expose(body)
            if Object.ReferenceEquals(metadata, reader) {
                let _ = hiddenVisibleTypes.Add(step.Handle)
            }
        }
    }

    private func IsExternallyAccessibleMethod(attributes MethodAttributes) bool {
        let access = attributes & MethodAttributes.MemberAccessMask
        return access == MethodAttributes.Public ||
               access == MethodAttributes.Family ||
               access == MethodAttributes.FamORAssem
    }

    private func IsUniversalRuntimeBase(contractName string) bool {
        return contractName == "System.Object" ||
               contractName == "System.ValueType" ||
               contractName == "System.Enum" ||
               contractName == "System.Delegate" ||
               contractName == "System.MulticastDelegate"
    }

    private func CollectInheritedContracts(chain List[BaseStep], graph VirtualSlots, unresolvedBase bool) {
        let visited = HashSet[string](StringComparer.Ordinal)
        let slots = List[InterfaceSlot]()
        var hasVisibleInterface = false
        var hasUnresolvedVisibleInterface = false

        if unresolvedBase {
            let _ = hiddenVisibleTypes.Add(chain[0].Handle)
        }
        for depth in 0 ... chain.Count {
            let step = chain[depth]
            if depth > 0 {
                if IsUniversalRuntimeBase(contractNames.DefinitionTypeName(step.Metadata, step.Definition)) {
                    break
                }
                if Visible(step.Metadata, step.Definition) {
                    let _ = hiddenVisibleTypes.Add(chain[0].Handle)
                }
            }
            for ifaceHandle in step.Definition.GetInterfaceImplementations() {
                let iface = step.Metadata.GetInterfaceImplementation(ifaceHandle).Interface
                CollectVisibleInterfaceSlots(
                    step.Metadata,
                    iface,
                    step.Context,
                    depth,
                    visited,
                    slots,
                    ref hasVisibleInterface,
                    ref hasUnresolvedVisibleInterface
                )
            }
        }

        if !hasVisibleInterface {
            return
        }
        let _ = hiddenVisibleTypes.Add(chain[0].Handle)

        for slot in slots {
            for depth in 0 ... chain.Count {
                let step = chain[depth]
                if step.ExplicitSlots.Contains(slot.SlotKey) {
                    // Already rooted at the MethodImpl body, not a same-named method.
                    break
                }
                if depth >= slot.DeclaringDepth {
                    let matched = FindImplicitMethod(step, slot)
                    if !matched.IsNil {
                        graph.Expose(MethodSlot(step.Metadata, matched))
                        break
                    }
                }
            }
        }

        if hasUnresolvedVisibleInterface {
            for methodHandle in chain[0].Definition.GetMethods() {
                let method = reader.GetMethodDefinition(methodHandle)
                let access = method.Attributes & MethodAttributes.MemberAccessMask
                if access == MethodAttributes.Public &&
                   (method.Attributes & MethodAttributes.Virtual) != MethodAttributes(0) &&
                   (method.Attributes & MethodAttributes.Static) == MethodAttributes(0) {
                    graph.Expose(MethodSlot(reader, methodHandle))
                }
            }
        }
    }

    private func CollectClassBindings(step BaseStep, slots VirtualSlots) {
        let metadata = step.Metadata
        let visible = Visible(metadata, step.Definition)
        for methodHandle in step.Definition.GetMethods() {
            let method = metadata.GetMethodDefinition(methodHandle)
            if (method.Attributes & (MethodAttributes.Virtual | MethodAttributes.Static)) != MethodAttributes.Virtual {
                continue
            }
            let body = MethodSlot(metadata, methodHandle)
            if visible && IsExternallyAccessibleMethod(method.Attributes) {
                slots.Expose(body)
            }
            if step.Definition.BaseType.IsNil ||
               (method.Attributes & MethodAttributes.MemberAccessMask) == MethodAttributes.Private ||
               (method.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                continue
            }
            let methodName = metadata.GetString(method.Name)
            let signature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, step.Context))
            let parent = DecodeTypeTarget(metadata, step.Definition.BaseType, step.Context)
            if parent != nil {
                BindClassSlot(parent.Handle, parent.TypeArguments, methodName, signature, body, slots)
            }
        }
    }

    private func BindClassSlot(
        start EntityHandle,
        context ImmutableArray[string],
        methodName string,
        expectedSignature string,
        body MethodSlot,
        slots VirtualSlots
    ) {
        var currentReader = body.Metadata
        var currentOwner = start
        var currentContext = context
        let ancestors = HashSet[ValueTuple[MetadataReader, TypeDefinitionHandle]]()
        while true {
            if !ResolveDefinition(ref currentReader, currentOwner, out let owner) {
                if currentOwner.Kind == HandleKind.TypeReference {
                    // Fail closed if an external base type cannot be resolved.
                    slots.Expose(body)
                }
                return
            }
            if !ancestors.Add(ValueTuple.Create(currentReader, owner)) {
                return
            }
            let definition = currentReader.GetTypeDefinition(owner)
            if (definition.Attributes & TypeAttributes.Interface) != TypeAttributes(0) {
                return
            }
            let matched = FindVirtualMethod(currentReader, definition, currentContext, methodName, expectedSignature)
            if !matched.IsNil {
                // A newslot in any assembly can be rooted by an interface or MethodImpl.
                slots.Bind(MethodSlot(currentReader, matched), body)
                return
            }
            if definition.BaseType.IsNil {
                return
            }
            let parent = DecodeTypeTarget(currentReader, definition.BaseType, currentContext)
            if parent == nil {
                return
            }
            currentOwner = parent.Handle
            currentContext = parent.TypeArguments
        }
    }

    private func FindVirtualMethod(
        metadata MetadataReader,
        definition TypeDefinition,
        context ImmutableArray[string],
        methodName string,
        expectedSignature string
    ) MethodDefinitionHandle {
        var reuseMatch MethodDefinitionHandle = default
        for handle in definition.GetMethods() {
            let method = metadata.GetMethodDefinition(handle)
            let access = method.Attributes & MethodAttributes.MemberAccessMask
            if access == MethodAttributes.Private ||
               (method.Attributes & MethodAttributes.Virtual) == MethodAttributes(0) ||
               (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) {
                continue
            }
            if metadata.GetString(method.Name) != methodName {
                continue
            }
            let signature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, context))
            if signature != expectedSignature {
                continue
            }
            if (method.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                return handle
            }
            if reuseMatch.IsNil {
                reuseMatch = handle
            }
        }
        return reuseMatch
    }

    private func ResolveDefinition(
        ref metadata MetadataReader, handle EntityHandle, out owner TypeDefinitionHandle
    ) bool {
        owner = default
        if handle.Kind == HandleKind.TypeDefinition {
            owner = TypeDefinitionHandle(handle)
            return true
        }
        if handle.Kind == HandleKind.TypeReference {
            if let resolved = externals.Resolve(metadata, TypeReferenceHandle(handle)) {
                metadata = resolved.Assembly.Metadata
                owner = resolved.Handle
                return true
            }
        }
        return false
    }

    private func BuildBaseChain(
        typeHandle TypeDefinitionHandle, definition TypeDefinition, out unresolvedBase bool
    ) List[BaseStep] {
        let chain = List[BaseStep]()
        var metadata = reader
        var currentHandle = typeHandle
        var currentDef = definition
        var currentContext = GenericTypeContext(definition)
        let visited = HashSet[ValueTuple[MetadataReader, TypeDefinitionHandle]]()
        unresolvedBase = false
        while visited.Add(ValueTuple.Create(metadata, currentHandle)) {
            chain.Add(BaseStep(metadata, currentHandle, currentDef, currentContext))
            if currentDef.BaseType.IsNil {
                break
            }
            let decodedBase = DecodeTypeTarget(metadata, currentDef.BaseType, currentContext)
            if decodedBase == nil {
                break
            }
            if !ResolveDefinition(ref metadata, decodedBase.Handle, out currentHandle) {
                unresolvedBase = decodedBase.Handle.Kind == HandleKind.TypeReference
                break
            }
            currentDef = metadata.GetTypeDefinition(currentHandle)
            currentContext = decodedBase.TypeArguments
        }
        return chain
    }

    private func FindImplicitMethod(step BaseStep, slot InterfaceSlot) MethodDefinitionHandle {
        for handle in step.Definition.GetMethods() {
            let method = step.Metadata.GetMethodDefinition(handle)
            let access = method.Attributes & MethodAttributes.MemberAccessMask
            if access != MethodAttributes.Public ||
               (method.Attributes & MethodAttributes.Virtual) == MethodAttributes(0) ||
               (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) {
                continue
            }
            if step.Metadata.GetString(method.Name) != slot.Name {
                continue
            }
            let signature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, step.Context))
            if signature == slot.NormalizedSignature {
                return handle
            }
        }
        return default
    }

    private func CollectVisibleInterfaceSlots(
        sourceReader MetadataReader,
        ifaceEntity EntityHandle,
        context ImmutableArray[string],
        declaringDepth int32,
        visited HashSet[string],
        slots List[InterfaceSlot],
        ref hasVisible bool,
        ref hasUnresolved bool
    ) {
        let decoded = DecodeTypeTarget(sourceReader, ifaceEntity, context)
        if decoded == nil || !visited.Add(decoded.ContractName) {
            return
        }

        var targetReader = sourceReader
        var targetHandle TypeDefinitionHandle = default
        if decoded.Handle.Kind == HandleKind.TypeDefinition {
            targetHandle = TypeDefinitionHandle(decoded.Handle)
        } else if decoded.Handle.Kind == HandleKind.TypeReference {
            if let resolved = externals.Resolve(sourceReader, TypeReferenceHandle(decoded.Handle)) {
                targetReader = resolved.Assembly.Metadata
                targetHandle = resolved.Handle
            } else {
                hasVisible = true
                hasUnresolved = true
                return
            }
        } else {
            return
        }

        let targetDef = targetReader.GetTypeDefinition(targetHandle)
        if (targetDef.Attributes & TypeAttributes.Interface) == TypeAttributes(0) {
            return
        }
        if Visible(targetReader, targetDef) {
            hasVisible = true
            for methodHandle in targetDef.GetMethods() {
                let method = targetReader.GetMethodDefinition(methodHandle)
                if (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) ||
                   !IsExternallyAccessibleMethod(method.Attributes) {
                    continue
                }
                let name = targetReader.GetString(method.Name)
                let signature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, decoded.TypeArguments))
                slots.Add(InterfaceSlot("${decoded.ContractName}::$name$signature", name, signature, declaringDepth))
            }
        }

        // Recurse through both visible and internal interfaces to reach inherited visible interfaces.
        for baseIfaceHandle in targetDef.GetInterfaceImplementations() {
            let baseIface = targetReader.GetInterfaceImplementation(baseIfaceHandle).Interface
            CollectVisibleInterfaceSlots(
                targetReader,
                baseIface,
                decoded.TypeArguments,
                declaringDepth,
                visited,
                slots,
                ref hasVisible,
                ref hasUnresolved
            )
        }
    }

    private func Accessible(handle MethodDefinitionHandle) bool {
        if handle.IsNil {
            return false
        }
        return IsExternallyAccessibleMethod(reader.GetMethodDefinition(handle).Attributes) ||
               callableBodies.Contains(handle)
    }

    private func HiddenCallable(handle MethodDefinitionHandle) bool {
        return !handle.IsNil && callableBodies.Contains(handle)
    }

    private func GenericParameterEntries(handles GenericParameterHandleCollection, prefix string) string {
        let parameters = SortedDictionary[int32, string]()
        for handle in handles {
            let parameter = reader.GetGenericParameter(handle)
            let constraints = List[string]()
            for constraint in parameter.GetConstraints() {
                constraints.Add(names.TypeName(reader.GetGenericParameterConstraint(constraint).Type))
            }
            constraints.Sort(StringComparer.Ordinal)
            let suffix = if constraints.Count == 0 { "" } else { " ${string.Join(", ", constraints)}" }
            parameters.Add(parameter.Index, " where $prefix${parameter.Index}: [${parameter.Attributes}]$suffix")
        }
        return string.Concat(parameters.Values)
    }

    private func TypeEntry(definition TypeDefinition) string {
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
        let generic = GenericParameterEntries(definition.GetGenericParameters(), "!")
        return "type $access $owner$suffix$generic"
    }

    private func MethodEntry(owner string, method MethodDefinition) string {
        let visibility = method.Attributes & MethodAttributes.MemberAccessMask
        let mode = if (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) { "static " } else { "" }
        let signature = names.Method(method.DecodeSignature[string, int32](names, 0))
        let generic = GenericParameterEntries(method.GetGenericParameters(), "!!")
        return "method $visibility $mode$owner::${reader.GetString(method.Name)}$signature$generic"
    }

    private func PropertyEntry(owner string, property PropertyDefinition) string {
        let signature = names.Method(property.DecodeSignature[string, int32](names, 0))
        return "property $owner::${reader.GetString(property.Name)}$signature"
    }

    private func EventEntry(owner string, eventInfo EventDefinition) string {
        let signature = names.TypeName(eventInfo.Type)
        return "event $owner::${reader.GetString(eventInfo.Name)}:$signature"
    }

    private func ReadType(definition TypeDefinition) {
        let owner = assembly.TypeName(definition)
        Expose(TypeEntry(definition), definition.GetCustomAttributes())

        for handle in definition.GetFields() {
            let field = reader.GetFieldDefinition(handle)
            let visibility = field.Attributes & FieldAttributes.FieldAccessMask
            if visibility == FieldAttributes.Public || visibility == FieldAttributes.Family || visibility == FieldAttributes.FamORAssem {
                let signature = field.DecodeSignature[string, int32](names, 0)
                Expose("field ${field.Attributes} $owner::${reader.GetString(field.Name)}:$signature", field.GetCustomAttributes())
            }
        }

        // Accessors are exposed methods too: keep their individual visibility and attributes.
        for handle in definition.GetMethods() {
            if Accessible(handle) {
                let method = reader.GetMethodDefinition(handle)
                Expose(MethodEntry(owner, method), method.GetCustomAttributes())
            }
        }

        for handle in definition.GetProperties() {
            let property = reader.GetPropertyDefinition(handle)
            let methods = property.GetAccessors()
            if Accessible(methods.Getter) || Accessible(methods.Setter) {
                Expose(PropertyEntry(owner, property), property.GetCustomAttributes())
            }
        }

        for handle in definition.GetEvents() {
            let eventInfo = reader.GetEventDefinition(handle)
            let methods = eventInfo.GetAccessors()
            if Accessible(methods.Adder) || Accessible(methods.Remover) || Accessible(methods.Raiser) {
                Expose(EventEntry(owner, eventInfo), eventInfo.GetCustomAttributes())
            }
        }
    }

    private func CheckHiddenType(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        if hiddenVisibleTypes.Contains(typeHandle) {
            CheckMutator(TypeEntry(definition), definition.GetCustomAttributes())
        }

        let owner = assembly.TypeName(definition)
        for handle in definition.GetMethods() {
            if HiddenCallable(handle) {
                let method = reader.GetMethodDefinition(handle)
                CheckMutator(MethodEntry(owner, method), method.GetCustomAttributes())
            }
        }

        for handle in definition.GetProperties() {
            let property = reader.GetPropertyDefinition(handle)
            let methods = property.GetAccessors()
            if HiddenCallable(methods.Getter) || HiddenCallable(methods.Setter) {
                CheckMutator(PropertyEntry(owner, property), property.GetCustomAttributes())
            }
        }

        for handle in definition.GetEvents() {
            let eventInfo = reader.GetEventDefinition(handle)
            let methods = eventInfo.GetAccessors()
            if HiddenCallable(methods.Adder) || HiddenCallable(methods.Remover) || HiddenCallable(methods.Raiser) {
                CheckMutator(EventEntry(owner, eventInfo), eventInfo.GetCustomAttributes())
            }
        }
    }

    private class DecodedType {
        internal let Handle EntityHandle
        internal let TypeArguments ImmutableArray[string]
        internal let ContractName string

        internal init(handle EntityHandle, typeArguments ImmutableArray[string], contractName string) {
            Handle = handle
            TypeArguments = typeArguments
            ContractName = contractName
        }
    }

    private class InterfaceSlot {
        internal let SlotKey string
        internal let Name string
        internal let NormalizedSignature string
        internal let DeclaringDepth int32

        internal init(slotKey string, name string, normalizedSignature string, declaringDepth int32) {
            SlotKey = slotKey
            Name = name
            NormalizedSignature = normalizedSignature
            DeclaringDepth = declaringDepth
        }
    }

    private data struct MethodSlot(Metadata MetadataReader, Handle MethodDefinitionHandle)

    private class VirtualSlots {
        private let overrides Dictionary[MethodSlot, List[MethodSlot]] = Dictionary[MethodSlot, List[MethodSlot]]()
        private let reachable HashSet[MethodSlot] = HashSet[MethodSlot]()
        private let pending Queue[MethodSlot] = Queue[MethodSlot]()

        internal func Expose(body MethodSlot) {
            if !body.Handle.IsNil && reachable.Add(body) {
                pending.Enqueue(body)
            }
        }

        internal func Bind(declaration MethodSlot, body MethodSlot) {
            let attributes = declaration.Metadata.GetMethodDefinition(declaration.Handle).Attributes
            if (attributes & (MethodAttributes.Virtual | MethodAttributes.Static | MethodAttributes.Final)) != MethodAttributes.Virtual {
                return
            }
            if !overrides.TryGetValue(declaration, out var bodies) {
                bodies = List[MethodSlot]()
                overrides[declaration] = bodies
            }
            bodies.Add(body)
        }

        // Both implicit overrides and MethodImpl rows are edges. Following
        // reachable bodies to a fixed point makes metadata order irrelevant.
        internal func Reachable() HashSet[MethodSlot] {
            while pending.Count > 0 {
                let slot = pending.Dequeue()
                if overrides.TryGetValue(slot, out var bodies) {
                    for body in bodies {
                        Expose(body)
                    }
                }
            }
            return reachable
        }
    }

    private class BaseStep {
        internal let Metadata MetadataReader
        internal let Handle TypeDefinitionHandle
        internal let Definition TypeDefinition
        internal let Context ImmutableArray[string]
        internal let ExplicitSlots HashSet[string] = HashSet[string](StringComparer.Ordinal)

        internal init(metadata MetadataReader, handle TypeDefinitionHandle, definition TypeDefinition, context ImmutableArray[string]) {
            Metadata = metadata
            Handle = handle
            Definition = definition
            Context = context
        }
    }

    private class TypeTarget {
        internal let AssemblyName string
        internal let FullName string

        internal init(assemblyName string, fullName string) {
            AssemblyName = assemblyName
            FullName = fullName
        }
    }

    private class ResolvedType {
        internal let Assembly ManagedAssembly
        internal let Handle TypeDefinitionHandle

        internal init(assembly ManagedAssembly, handle TypeDefinitionHandle) {
            Assembly = assembly
            Handle = handle
        }
    }

    private class LoadedAssembly {
        internal let Assembly ManagedAssembly
        internal let Types Dictionary[string, TypeDefinitionHandle] = Dictionary[string, TypeDefinitionHandle](StringComparer.Ordinal)
        internal let Forwarders Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

        internal init(assembly ManagedAssembly) {
            Assembly = assembly
            let extReader = assembly.Metadata
            for handle in extReader.TypeDefinitions {
                let definition = extReader.GetTypeDefinition(handle)
                Types[assembly.TypeName(definition)] = handle
            }
            for handle in extReader.ExportedTypes {
                if let target = ResolveExportedTarget(extReader, extReader.GetExportedType(handle)) {
                    Forwarders[target.FullName] = target.AssemblyName
                }
            }
        }

        private func ResolveExportedTarget(extReader MetadataReader, exported ExportedType) TypeTarget? {
            let impl = exported.Implementation
            let name = extReader.GetString(exported.Name)
            if impl.Kind == HandleKind.AssemblyReference {
                let ns = extReader.GetString(exported.Namespace)
                let fullName = if ns.Length == 0 { name } else { "$ns.$name" }
                let asmName = extReader.GetString(extReader.GetAssemblyReference(AssemblyReferenceHandle(impl)).Name)
                return TypeTarget(asmName, fullName)
            }
            if impl.Kind == HandleKind.ExportedType {
                if let parent = ResolveExportedTarget(extReader, extReader.GetExportedType(ExportedTypeHandle(impl))) {
                    return TypeTarget(parent.AssemblyName, "${parent.FullName}+$name")
                }
            }
            return nil
        }
    }

    private class ExternalAssemblyIndex : IDisposable {
        private let assemblyDir string
        private let runtimeDir string
        private let cache Dictionary[string, LoadedAssembly?] = Dictionary[string, LoadedAssembly?](StringComparer.OrdinalIgnoreCase)

        internal init(assemblyPath string) {
            assemblyDir = Path.GetDirectoryName(assemblyPath) ?? ""
            runtimeDir = Path.GetDirectoryName(typeof(Object).Assembly.Location) ?? ""
        }

        internal func Resolve(sourceReader MetadataReader, handle TypeReferenceHandle) ResolvedType? {
            let target = ExtractReferenceTarget(sourceReader, handle)
            if target == nil {
                return nil
            }
            var currentAsm = target.AssemblyName
            let fullName = target.FullName
            for _ in 0 ... 8 {
                let loaded = Load(currentAsm)
                if loaded == nil {
                    return nil
                }
                if loaded.Types.TryGetValue(fullName, out var defHandle) {
                    return ResolvedType(loaded.Assembly, defHandle)
                }
                if loaded.Forwarders.TryGetValue(fullName, out var nextAsm) {
                    currentAsm = nextAsm
                    continue
                }
                return nil
            }
            return nil
        }

        private func ExtractReferenceTarget(sourceReader MetadataReader, handle TypeReferenceHandle) TypeTarget? {
            let reference = sourceReader.GetTypeReference(handle)
            let name = sourceReader.GetString(reference.Name)
            let resolutionScope = reference.ResolutionScope
            if resolutionScope.Kind == HandleKind.TypeReference {
                if let parent = ExtractReferenceTarget(sourceReader, TypeReferenceHandle(resolutionScope)) {
                    return TypeTarget(parent.AssemblyName, "${parent.FullName}+$name")
                }
                return nil
            }
            if resolutionScope.Kind == HandleKind.AssemblyReference {
                let ns = sourceReader.GetString(reference.Namespace)
                let fullName = if ns.Length == 0 { name } else { "$ns.$name" }
                let asmName = sourceReader.GetString(sourceReader.GetAssemblyReference(AssemblyReferenceHandle(resolutionScope)).Name)
                return TypeTarget(asmName, fullName)
            }
            return nil
        }

        private func Load(assemblyName string) LoadedAssembly? {
            if cache.TryGetValue(assemblyName, out var existing) {
                return existing
            }
            let found = TryOpen(assemblyDir, assemblyName) ?? TryOpen(runtimeDir, assemblyName)
            cache[assemblyName] = found
            return found
        }

        private func TryOpen(directory string, assemblyName string) LoadedAssembly? {
            if directory.Length == 0 {
                return nil
            }
            let path = Path.Combine(directory, "$assemblyName.dll")
            if !File.Exists(path) {
                return nil
            }
            return LoadedAssembly(ManagedAssembly(path))
        }

        public func Dispose() {
            for entry in cache.Values {
                if let loaded = entry {
                    loaded.Assembly.Dispose()
                }
            }
            cache.Clear()
        }
    }

    // Normalizes assembly-qualified names and substitutes generic type arguments for contract matching.
    private class ContractSignatureProvider : ISignatureTypeProvider[string, ImmutableArray[string]] {
        internal func DefinitionTypeName(metadata MetadataReader, definition TypeDefinition) string {
            let name = metadata.GetString(definition.Name)
            if definition.IsNested {
                let parent = metadata.GetTypeDefinition(definition.GetDeclaringType())
                return "${DefinitionTypeName(metadata, parent)}+$name"
            }
            let ns = metadata.GetString(definition.Namespace)
            return if ns.Length == 0 { name } else { "$ns.$name" }
        }

        internal func ReferenceTypeName(metadata MetadataReader, handle TypeReferenceHandle) string {
            let reference = metadata.GetTypeReference(handle)
            let name = metadata.GetString(reference.Name)
            let resolutionScope = reference.ResolutionScope
            if resolutionScope.Kind == HandleKind.TypeReference {
                return "${ReferenceTypeName(metadata, TypeReferenceHandle(resolutionScope))}+$name"
            }
            let ns = metadata.GetString(reference.Namespace)
            return if ns.Length == 0 { name } else { "$ns.$name" }
        }

        internal func Method(signature MethodSignature[string]) string {
            let arity = if signature.GenericParameterCount == 0 { "" } else { "``${signature.GenericParameterCount}" }
            return "$arity(${string.Join(", ", signature.ParameterTypes)}):${signature.ReturnType}"
        }

        public func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) string ->
            DefinitionTypeName(reader, reader.GetTypeDefinition(handle))

        public func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) string ->
            ReferenceTypeName(reader, handle)

        public func GetTypeFromSpecification(reader MetadataReader, context ImmutableArray[string], handle TypeSpecificationHandle, rawTypeKind uint8) string ->
            reader.GetTypeSpecification(handle).DecodeSignature[string, ImmutableArray[string]](this, context)

        public func GetPrimitiveType(code PrimitiveTypeCode) string -> code.ToString()

        public func GetGenericTypeParameter(context ImmutableArray[string], index int32) string {
            return if !context.IsDefault && index < context.Length { context[index] } else { "!$index" }
        }

        public func GetGenericMethodParameter(context ImmutableArray[string], index int32) string -> "!!$index"

        public func GetGenericInstantiation(typeName string, arguments ImmutableArray[string]) string ->
            "$typeName<${string.Join(", ", arguments)}>"

        public func GetArrayType(element string, shape ArrayShape) string ->
            "$element[rank=${shape.Rank};sizes=${string.Join(",", shape.Sizes)};lower=${string.Join(",", shape.LowerBounds)}]"

        public func GetSZArrayType(element string) string -> "$element[]"
        public func GetByReferenceType(element string) string -> "$element&"
        public func GetPointerType(element string) string -> "$element*"
        public func GetPinnedType(element string) string -> "pinned $element"

        public func GetFunctionPointerType(signature MethodSignature[string]) string ->
            "fnptr ${signature.Header.CallingConvention}${Method(signature)}"

        public func GetModifiedType(modifier string, element string, required bool) string ->
            if required { "modreq($modifier) $element" } else { element }
    }
}
