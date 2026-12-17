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
    private let explicitBodies HashSet[MethodDefinitionHandle] = HashSet[MethodDefinitionHandle]()
    private let explicitInterfaceBodies Dictionary[MethodImplementationHandle, MethodDefinitionHandle] = Dictionary[MethodImplementationHandle, MethodDefinitionHandle]()
    private let hiddenCallableBodies HashSet[MethodDefinitionHandle] = HashSet[MethodDefinitionHandle]()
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
                CollectExplicitImplementations(handle, reader.GetTypeDefinition(handle))
            }
            for handle in reader.TypeDefinitions {
                let definition = reader.GetTypeDefinition(handle)
                if !Visible(reader, definition) {
                    CollectHiddenCallableMembers(handle, definition)
                }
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

    private func ResolveLocalMethodBody(body EntityHandle, ownerContext ImmutableArray[string]) MethodDefinitionHandle {
        if body.Kind == HandleKind.MethodDefinition {
            return MethodDefinitionHandle(body)
        }
        if body.Kind != HandleKind.MemberReference {
            return default
        }
        let memberRef = reader.GetMemberReference(MemberReferenceHandle(body))
        let target = DecodeTypeTarget(reader, memberRef.Parent, ownerContext)
        if target == nil || target.Handle.Kind != HandleKind.TypeDefinition {
            return default
        }
        let targetDef = reader.GetTypeDefinition(TypeDefinitionHandle(target.Handle))
        let name = reader.GetString(memberRef.Name)
        let expected = contractNames.Method(memberRef.DecodeMethodSignature[string, ImmutableArray[string]](contractNames, target.TypeArguments))
        for handle in targetDef.GetMethods() {
            let candidate = reader.GetMethodDefinition(handle)
            if reader.GetString(candidate.Name) != name {
                continue
            }
            let signature = contractNames.Method(candidate.DecodeSignature[string, ImmutableArray[string]](contractNames, target.TypeArguments))
            if signature == expected {
                return handle
            }
        }
        return default
    }

    // Private bodies and non-visible implementations can be called through visible interface
    // or visible base-class slots in MethodImpl.
    private func CollectExplicitImplementations(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        let ownerContext = GenericTypeContext(definition)
        for handle in definition.GetMethodImplementations() {
            let implementation = reader.GetMethodImplementation(handle)
            let declaration = implementation.MethodDeclaration
            let contract = if declaration.Kind == HandleKind.MethodDefinition {
                EntityHandle(reader.GetMethodDefinition(MethodDefinitionHandle(declaration)).GetDeclaringType())
            } else if declaration.Kind == HandleKind.MemberReference {
                reader.GetMemberReference(MemberReferenceHandle(declaration)).Parent
            } else {
                continue
            }
            let isVisibleInterface = VisibleInterface(reader, contract)
            let isVisibleBaseSlot = !isVisibleInterface && IsExternallyCallableBaseDeclaration(declaration, ownerContext)
            if !isVisibleInterface && !isVisibleBaseSlot {
                continue
            }
            let body = ResolveLocalMethodBody(implementation.MethodBody, ownerContext)
            if !body.IsNil {
                let _ = explicitBodies.Add(body)
                let bodyOwner = reader.GetMethodDefinition(body).GetDeclaringType()
                if !Visible(reader, reader.GetTypeDefinition(bodyOwner)) {
                    let _ = hiddenVisibleTypes.Add(bodyOwner)
                }
            }
            if !Visible(reader, definition) {
                let _ = hiddenVisibleTypes.Add(typeHandle)
            }
            if isVisibleInterface {
                explicitInterfaceBodies[handle] = body
            }
        }
    }

    // Decode MethodImpl declarations in the constructed base's context so
    // IGeneric<T> on Base<T> matches IGeneric<int> inherited via Base<int>.
    private func CollectExplicitSlots(step LocalBaseStep) {
        for handle in step.Definition.GetMethodImplementations() {
            if !explicitInterfaceBodies.TryGetValue(handle, out var body) {
                continue
            }
            let declaration = reader.GetMethodImplementation(handle).MethodDeclaration
            if declaration.Kind == HandleKind.MethodDefinition {
                let declMethod = reader.GetMethodDefinition(MethodDefinitionHandle(declaration))
                let contractName = contractNames.DefinitionTypeName(reader, reader.GetTypeDefinition(declMethod.GetDeclaringType()))
                let methodName = reader.GetString(declMethod.Name)
                let signature = contractNames.Method(declMethod.DecodeSignature[string, ImmutableArray[string]](contractNames, ImmutableArray[string].Empty))
                step.ExplicitSlots["$contractName::$methodName$signature"] = body
            } else if declaration.Kind == HandleKind.MemberReference {
                let declRef = reader.GetMemberReference(MemberReferenceHandle(declaration))
                if let decoded = DecodeTypeTarget(reader, declRef.Parent, step.Context) {
                    let methodName = reader.GetString(declRef.Name)
                    let signature = contractNames.Method(declRef.DecodeMethodSignature[string, ImmutableArray[string]](contractNames, decoded.TypeArguments))
                    step.ExplicitSlots["${decoded.ContractName}::$methodName$signature"] = body
                }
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

    private func IsExternallyCallableBaseDeclaration(declaration EntityHandle, ownerContext ImmutableArray[string]) bool {
        if declaration.Kind == HandleKind.MethodDefinition {
            let declMethod = reader.GetMethodDefinition(MethodDefinitionHandle(declaration))
            let declType = reader.GetTypeDefinition(declMethod.GetDeclaringType())
            if (declType.Attributes & TypeAttributes.Interface) != TypeAttributes(0) {
                return false
            }
            if (declMethod.Attributes & MethodAttributes.Virtual) == MethodAttributes(0) ||
               (declMethod.Attributes & MethodAttributes.Static) != MethodAttributes(0) {
                return false
            }
            if Visible(reader, declType) {
                return IsExternallyAccessibleMethod(declMethod.Attributes)
            }
            if (declMethod.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                return false
            }
            let declContext = GenericTypeContext(declType)
            let methodName = reader.GetString(declMethod.Name)
            let signature = contractNames.Method(declMethod.DecodeSignature[string, ImmutableArray[string]](contractNames, declContext))
            return OverridesVisibleBaseSlot(reader, declType, declContext, methodName, signature)
        }
        if declaration.Kind == HandleKind.MemberReference {
            let declRef = reader.GetMemberReference(MemberReferenceHandle(declaration))
            let decoded = DecodeTypeTarget(reader, declRef.Parent, ownerContext)
            if decoded == nil {
                return false
            }
            var targetReader = reader
            var targetHandle TypeDefinitionHandle = default
            if decoded.Handle.Kind == HandleKind.TypeDefinition {
                targetHandle = TypeDefinitionHandle(decoded.Handle)
            } else if decoded.Handle.Kind == HandleKind.TypeReference {
                if let resolved = externals.Resolve(reader, TypeReferenceHandle(decoded.Handle)) {
                    targetReader = resolved.Assembly.Metadata
                    targetHandle = resolved.Handle
                } else {
                    return true
                }
            } else {
                return false
            }

            let targetDef = targetReader.GetTypeDefinition(targetHandle)
            if (targetDef.Attributes & TypeAttributes.Interface) != TypeAttributes(0) {
                return false
            }
            let methodName = reader.GetString(declRef.Name)
            let expectedSig = contractNames.Method(declRef.DecodeMethodSignature[string, ImmutableArray[string]](contractNames, decoded.TypeArguments))
            let matched = FindVirtualMethod(targetReader, targetDef, decoded.TypeArguments, methodName, expectedSig)
            if !matched.IsNil {
                let declMethod = targetReader.GetMethodDefinition(matched)
                if Visible(targetReader, targetDef) {
                    return IsExternallyAccessibleMethod(declMethod.Attributes)
                }
                if (declMethod.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                    return false
                }
            }
            return OverridesVisibleBaseSlot(targetReader, targetDef, decoded.TypeArguments, methodName, expectedSig)
        }
        return false
    }

    private func CollectHiddenCallableMembers(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        if (definition.Attributes & TypeAttributes.Interface) != TypeAttributes(0) {
            return
        }

        CollectHiddenInterfaceImplementations(typeHandle, definition)
        CollectHiddenBaseOverrides(typeHandle, definition)
    }

    private func CollectHiddenInterfaceImplementations(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        let visited = HashSet[string](StringComparer.Ordinal)
        let slots = List[InterfaceSlot]()
        var hasVisibleInterface = false
        var hasUnresolvedVisibleInterface = false

        var currentReader = reader
        var currentDef = definition
        var currentContext = GenericTypeContext(definition)
        for depth in 0 ... 64 {
            for ifaceHandle in currentDef.GetInterfaceImplementations() {
                let iface = currentReader.GetInterfaceImplementation(ifaceHandle).Interface
                CollectVisibleInterfaceSlots(
                    currentReader,
                    iface,
                    currentContext,
                    depth,
                    visited,
                    slots,
                    ref hasVisibleInterface,
                    ref hasUnresolvedVisibleInterface
                )
            }
            if currentDef.BaseType.IsNil {
                break
            }
            let decodedBase = DecodeTypeTarget(currentReader, currentDef.BaseType, currentContext)
            if decodedBase == nil {
                break
            }
            if IsUniversalRuntimeBase(decodedBase.ContractName) {
                break
            }
            if decodedBase.Handle.Kind == HandleKind.TypeDefinition {
                currentDef = currentReader.GetTypeDefinition(TypeDefinitionHandle(decodedBase.Handle))
                currentContext = decodedBase.TypeArguments
            } else if decodedBase.Handle.Kind == HandleKind.TypeReference {
                let resolved = externals.Resolve(currentReader, TypeReferenceHandle(decodedBase.Handle))
                if resolved == nil {
                    break
                }
                currentReader = resolved.Assembly.Metadata
                currentDef = currentReader.GetTypeDefinition(resolved.Handle)
                currentContext = decodedBase.TypeArguments
            } else {
                break
            }
        }

        if !hasVisibleInterface {
            return
        }
        let _ = hiddenVisibleTypes.Add(typeHandle)

        let localChain = BuildLocalBaseChain(typeHandle, definition)
        for slot in slots {
            CollectHiddenInterfaceSlot(localChain, slot)
        }

        if hasUnresolvedVisibleInterface {
            for methodHandle in definition.GetMethods() {
                let method = reader.GetMethodDefinition(methodHandle)
                let access = method.Attributes & MethodAttributes.MemberAccessMask
                if access == MethodAttributes.Public &&
                   (method.Attributes & MethodAttributes.Virtual) != MethodAttributes(0) &&
                   (method.Attributes & MethodAttributes.Static) == MethodAttributes(0) {
                    let _ = hiddenCallableBodies.Add(methodHandle)
                }
            }
        }
    }

    private func CollectHiddenInterfaceSlot(chain List[LocalBaseStep], slot InterfaceSlot) {
        // Bind at the nearest interface declaration or its bases.
        var matched MethodDefinitionHandle = default
        var ownerDepth = chain.Count
        var overrideDepth = Math.Min(slot.DeclaringDepth, chain.Count)
        var mappedName string? = nil
        var mappedSignature = ""
        for depth in 0 ... chain.Count {
            let step = chain[depth]
            if step.ExplicitSlots.TryGetValue(slot.SlotKey, out var body) {
                // The explicit body is already checked. Its virtual slot can
                // have a different name and visibility from the declaration.
                if body.IsNil {
                    return
                }
                let method = reader.GetMethodDefinition(body)
                if (method.Attributes & (MethodAttributes.Virtual | MethodAttributes.Final | MethodAttributes.Static)) != MethodAttributes.Virtual {
                    return
                }
                mappedName = reader.GetString(method.Name)
                mappedSignature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, step.Context))
                overrideDepth = depth
                break
            }
            if depth < slot.DeclaringDepth {
                continue
            }
            matched = FindImplicitMethod(step, slot)
            if !matched.IsNil {
                ownerDepth = depth
                break
            }
        }

        // Follow overrides back down the chain. A new virtual slot hides the
        // mapped method; overrides below it belong to that other slot.
        while overrideDepth > 0 {
            overrideDepth -= 1
            let step = chain[overrideDepth]
            let candidate = if mappedName == nil {
                FindImplicitMethod(step, slot)
            } else {
                FindVirtualMethod(reader, step.Definition, step.Context, mappedName, mappedSignature)
            }
            if candidate.IsNil {
                continue
            }
            let attributes = reader.GetMethodDefinition(candidate).Attributes
            if (attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                break
            }
            matched = candidate
            ownerDepth = overrideDepth
            if (attributes & MethodAttributes.Final) != MethodAttributes(0) {
                break
            }
        }

        if !matched.IsNil {
            let step = chain[ownerDepth]
            if !Visible(reader, step.Definition) {
                let _ = hiddenCallableBodies.Add(matched)
                let _ = hiddenVisibleTypes.Add(step.Handle)
            }
        }
    }

    private func CollectHiddenBaseOverrides(typeHandle TypeDefinitionHandle, definition TypeDefinition) {
        if definition.BaseType.IsNil {
            return
        }

        let ownerContext = GenericTypeContext(definition)
        if HasNonUniversalVisibleBase(reader, definition, ownerContext) {
            let _ = hiddenVisibleTypes.Add(typeHandle)
        }

        for methodHandle in definition.GetMethods() {
            let method = reader.GetMethodDefinition(methodHandle)
            let access = method.Attributes & MethodAttributes.MemberAccessMask
            if access == MethodAttributes.Private ||
               (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) ||
               (method.Attributes & MethodAttributes.Virtual) == MethodAttributes(0) ||
               (method.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                continue
            }
            let methodName = reader.GetString(method.Name)
            let signature = contractNames.Method(method.DecodeSignature[string, ImmutableArray[string]](contractNames, ownerContext))
            if OverridesVisibleBaseSlot(reader, definition, ownerContext, methodName, signature) {
                let _ = hiddenCallableBodies.Add(methodHandle)
                let _ = hiddenVisibleTypes.Add(typeHandle)
            }
        }
    }

    private func HasNonUniversalVisibleBase(
        startReader MetadataReader,
        startDef TypeDefinition,
        startContext ImmutableArray[string]
    ) bool {
        var currentReader = startReader
        var currentDef = startDef
        var currentContext = startContext

        for _ in 0 ... 64 {
            if currentDef.BaseType.IsNil {
                return false
            }
            let decodedBase = DecodeTypeTarget(currentReader, currentDef.BaseType, currentContext)
            if decodedBase == nil {
                return false
            }
            if IsUniversalRuntimeBase(decodedBase.ContractName) {
                return false
            }
            if decodedBase.Handle.Kind == HandleKind.TypeDefinition {
                currentDef = currentReader.GetTypeDefinition(TypeDefinitionHandle(decodedBase.Handle))
                currentContext = decodedBase.TypeArguments
            } else if decodedBase.Handle.Kind == HandleKind.TypeReference {
                let resolved = externals.Resolve(currentReader, TypeReferenceHandle(decodedBase.Handle))
                if resolved == nil {
                    return true
                }
                currentReader = resolved.Assembly.Metadata
                currentDef = currentReader.GetTypeDefinition(resolved.Handle)
                currentContext = decodedBase.TypeArguments
            } else {
                return false
            }
            if Visible(currentReader, currentDef) {
                return true
            }
        }
        return false
    }

    private func OverridesVisibleBaseSlot(
        startReader MetadataReader,
        startDef TypeDefinition,
        startContext ImmutableArray[string],
        methodName string,
        normalizedSignature string
    ) bool {
        var currentReader = startReader
        var currentDef = startDef
        var currentContext = startContext

        for _ in 0 ... 64 {
            if currentDef.BaseType.IsNil {
                return false
            }
            let decodedBase = DecodeTypeTarget(currentReader, currentDef.BaseType, currentContext)
            if decodedBase == nil {
                return false
            }

            if decodedBase.Handle.Kind == HandleKind.TypeDefinition {
                currentDef = currentReader.GetTypeDefinition(TypeDefinitionHandle(decodedBase.Handle))
                currentContext = decodedBase.TypeArguments
            } else if decodedBase.Handle.Kind == HandleKind.TypeReference {
                let resolved = externals.Resolve(currentReader, TypeReferenceHandle(decodedBase.Handle))
                if resolved == nil {
                    // Fail closed if an external base type cannot be resolved.
                    return true
                }
                currentReader = resolved.Assembly.Metadata
                currentDef = currentReader.GetTypeDefinition(resolved.Handle)
                currentContext = decodedBase.TypeArguments
            } else {
                return false
            }

            let isVisibleBase = Visible(currentReader, currentDef)
            let matched = FindVirtualMethod(currentReader, currentDef, currentContext, methodName, normalizedSignature)
            if !matched.IsNil {
                let baseMethod = currentReader.GetMethodDefinition(matched)
                if isVisibleBase && IsExternallyAccessibleMethod(baseMethod.Attributes) {
                    return true
                }
                if (baseMethod.Attributes & MethodAttributes.NewSlot) != MethodAttributes(0) {
                    return false
                }
            }
        }
        return false
    }

    private func FindVirtualMethod(
        metadata MetadataReader,
        definition TypeDefinition,
        context ImmutableArray[string],
        methodName string,
        normalizedSignature string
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
            if signature != normalizedSignature {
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

    private func BuildLocalBaseChain(typeHandle TypeDefinitionHandle, definition TypeDefinition) List[LocalBaseStep] {
        let chain = List[LocalBaseStep]()
        var currentHandle = typeHandle
        var currentDef = definition
        var currentContext = GenericTypeContext(definition)
        for _ in 0 ... 64 {
            let step = LocalBaseStep(currentHandle, currentDef, currentContext)
            CollectExplicitSlots(step)
            chain.Add(step)
            if currentDef.BaseType.IsNil {
                break
            }
            let decodedBase = DecodeTypeTarget(reader, currentDef.BaseType, currentContext)
            if decodedBase == nil || decodedBase.Handle.Kind != HandleKind.TypeDefinition {
                break
            }
            currentHandle = TypeDefinitionHandle(decodedBase.Handle)
            currentDef = reader.GetTypeDefinition(currentHandle)
            currentContext = decodedBase.TypeArguments
        }
        return chain
    }

    private func FindImplicitMethod(step LocalBaseStep, slot InterfaceSlot) MethodDefinitionHandle {
        for handle in step.Definition.GetMethods() {
            let method = reader.GetMethodDefinition(handle)
            let access = method.Attributes & MethodAttributes.MemberAccessMask
            if access != MethodAttributes.Public ||
               (method.Attributes & MethodAttributes.Virtual) == MethodAttributes(0) ||
               (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) {
                continue
            }
            if reader.GetString(method.Name) != slot.Name {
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
               explicitBodies.Contains(handle)
    }

    private func HiddenCallable(handle MethodDefinitionHandle) bool {
        return !handle.IsNil && (explicitBodies.Contains(handle) || hiddenCallableBodies.Contains(handle))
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
        return "type $access $owner$suffix"
    }

    private func MethodEntry(owner string, method MethodDefinition) string {
        let visibility = method.Attributes & MethodAttributes.MemberAccessMask
        let mode = if (method.Attributes & MethodAttributes.Static) != MethodAttributes(0) { "static " } else { "" }
        let signature = names.Method(method.DecodeSignature[string, int32](names, 0))
        return "method $visibility $mode$owner::${reader.GetString(method.Name)}$signature"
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

    private class LocalBaseStep {
        internal let Handle TypeDefinitionHandle
        internal let Definition TypeDefinition
        internal let Context ImmutableArray[string]
        internal let ExplicitSlots Dictionary[string, MethodDefinitionHandle] = Dictionary[string, MethodDefinitionHandle](StringComparer.Ordinal)

        internal init(handle TypeDefinitionHandle, definition TypeDefinition, context ImmutableArray[string]) {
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
