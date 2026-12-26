package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Security.Cryptography

internal data class ClosureCreation(Owner MethodOrigin, Method MethodDefinitionHandle, Body string, Ordinal int32) {
    internal func Position() string -> "$Body.$Ordinal"
}

internal data class ClosureCreationIndex(
    Lambdas Dictionary[string, List[ClosureCreation]],
    Children Dictionary[string, List[(MethodOrigin, ClosureCreation)]],
    Boxes Dictionary[string, List[(string, string)]],
    Machines Dictionary[string, string]
)

internal class ClosureSuppressionKeys {
    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let signatures SignatureNames
    private let typeNames UninstantiatedTypeNames
    private let stateMachines Dictionary[string, MethodOrigin]
    private let creations Lazy[ClosureCreationIndex]
    private let unnamedOwners Lazy[HashSet[string]]

    internal init(
        assembly ManagedAssembly, signatures SignatureNames, typeNames UninstantiatedTypeNames,
        stateMachines Dictionary[string, MethodOrigin]
    ) {
        this.assembly = assembly
        reader = assembly.Metadata
        this.signatures = signatures
        this.typeNames = typeNames
        this.stateMachines = stateMachines
        creations = Lazy[ClosureCreationIndex](BuildCreations)
        unnamedOwners = Lazy[HashSet[string]](GeneratedMembers)
    }

    shared {
        internal func IsLambda(site MethodOrigin) bool ->
            IsLambdaType(site.TypeName) ||
            site.MethodName.StartsWith("<lambda", StringComparison.Ordinal)

        private func IsLambdaType(name string) bool {
            let simpleName = name.Substring(Math.Max(name.LastIndexOf('+'), name.LastIndexOf('.')) + 1)
            return simpleName.StartsWith("<closure_<lambda", StringComparison.Ordinal) ||
                   simpleName.StartsWith("<lambda_host_", StringComparison.Ordinal)
        }

        private func Identity(site MethodOrigin) string -> "${site.TypeName}|${site.MethodName}${site.FullSignature}"

        private func IsTopLevelContainer(name string) bool ->
            !name.Contains('+') && (name == "<Program>" || name.EndsWith(".<Program>", StringComparison.Ordinal))
    }

    internal func TryCreate(site MethodOrigin, method MethodDefinition, body DecodedMethodBody) string? {
        var cursor = site
        let path = List[string]()
        let visited = HashSet[string](StringComparer.Ordinal)
        let creators = List[MethodDefinitionHandle]()
        while IsLambda(cursor) {
            let id = Identity(cursor)
            if !visited.Add(id) || !creations.Value.Lambdas.TryGetValue(id, out let sites) || sites.Count != 1 {
                return nil
            }
            if IsGenerated(cursor) {
                return nil
            }
            let creation = sites[0]
            path.Add(creation.Position())
            creators.Add(creation.Method)
            cursor = creation.Owner
        }
        path.Reverse()
        creators.Reverse()
        let aliases = Dictionary[string, string](StringComparer.Ordinal)
        if !AddAliases(cursor, "root", aliases, HashSet[string](StringComparer.Ordinal)) {
            return nil
        }
        let substitutions = aliases.OrderByDescending(alias -> alias.Key.Length).ToArray()
        let digests = List[string]()
        for handle in creators {
            let creator = reader.GetMethodDefinition(handle)
            let digest = Fingerprint(creator, ILDecoder.Decode(assembly, creator)!!, substitutions)
            if digest == nil { return nil }
            digests.Add(digest)
        }
        let revision = Fingerprint(method, body, substitutions)
        if revision == nil { return nil }
        digests.Add(revision)
        let combined = Convert.ToHexStringLower(SHA256.HashData(System.Text.Encoding.ASCII.GetBytes(string.Concat(digests))))
        return "${Identity(cursor)}|lambda:${string.Join("/", path)}:$combined"
    }

    internal func IsGenerated(site MethodOrigin) bool {
        return site.MethodName.StartsWith("<", StringComparison.Ordinal) ||
               (!IsTopLevelContainer(site.TypeName) &&
                site.TypeName.Split('.', '+').Any(part -> part.StartsWith("<", StringComparison.Ordinal))) ||
               unnamedOwners.Value.Contains(Identity(site))
    }

    internal func IsResolvedEntryAdapter(site MethodOrigin, handle MethodDefinitionHandle, body DecodedMethodBody) bool {
        if site.MethodName != "<Main>$" || !IsTopLevelContainer(site.TypeName) ||
           assembly.Image.PEHeaders.CorHeader?.EntryPointTokenOrRelativeVirtualAddress != MetadataTokens.GetToken(EntityHandle(handle)) {
            return false
        }
        // Async entry adapters start Main's state machine directly instead of calling Main.
        let sources = HashSet[string](StringComparer.Ordinal)
        for inst in body.Instructions {
            if !inst.IsCall { continue }
            let target = LocalMethod(inst.Token)
            if !target.IsNil {
                let origin = Origin(reader.GetMethodDefinition(target))
                if origin.TypeName == site.TypeName && origin.MethodName == "Main" && !IsGenerated(origin) {
                    let _ = sources.Add(Identity(origin))
                }
            }
            let call = typeNames.ResolveCallInfo(inst.OpCode, inst.Token)
            if call != nil && call.Target.MethodName == "Start" &&
               call.Target.DeclaringType is "System.Runtime.CompilerServices.AsyncTaskMethodBuilder" or
                                            "System.Runtime.CompilerServices.AsyncTaskMethodBuilder`1" {
                if let machine = call.ByRefParameterFromTop(0)?.Name {
                    if stateMachines.TryGetValue(machine, out let origin) && origin.TypeName == site.TypeName &&
                       origin.MethodName == "Main" && !IsGenerated(origin) {
                        let _ = sources.Add(Identity(origin))
                    }
                }
            }
        }
        return sources.Count == 1
    }

    private func GeneratedMembers() HashSet[string] {
        let generated = HashSet[string](StringComparer.Ordinal)
        for handle in reader.MethodDefinitions {
            let method = reader.GetMethodDefinition(handle)
            var owner = method.GetDeclaringType()
            var marked = method.GetCustomAttributes().Any(IsCompilerGenerated)
            while !marked && !owner.IsNil {
                let definition = reader.GetTypeDefinition(owner)
                marked = !IsTopLevelContainer(assembly.TypeName(definition)) &&
                         definition.GetCustomAttributes().Any(IsCompilerGenerated)
                owner = definition.GetDeclaringType()
            }
            if marked {
                let _ = generated.Add(Identity(Origin(method)))
            }
        }
        return generated
    }

    private func IsCompilerGenerated(handle CustomAttributeHandle) bool ->
        assembly.AttributeName(reader.GetCustomAttribute(handle)) == "System.Runtime.CompilerServices.CompilerGeneratedAttribute"

    private func AddAliases(
        site MethodOrigin, path string, aliases Dictionary[string, string], visited HashSet[string]
    ) bool {
        let id = Identity(site)
        if !visited.Add(id) { return false }
        if IsLambdaType(site.TypeName) {
            if !aliases.TryAdd(site.TypeName, "<lambda-$path>") { return false }
        } else if IsLambda(site) {
            let _ = aliases.TryAdd("${site.TypeName}|${site.MethodName}", "${site.TypeName}|<lambda-$path>")
            let _ = aliases.TryAdd("${site.TypeName}::${site.MethodName}", "${site.TypeName}::<lambda-$path>")
        }
        if creations.Value.Machines.TryGetValue(id, out let machine) {
            if !aliases.TryAdd(machine, "<state-machine-$path>") { return false }
        }
        if creations.Value.Boxes.TryGetValue(id, out let boxes) {
            for box in boxes {
                if !aliases.TryAdd(box.Item1, "<box-$path-${box.Item2}>") { return false }
            }
        }
        if creations.Value.Children.TryGetValue(id, out let children) {
            for child in children {
                if !AddAliases(child.Item1, "$path/${child.Item2.Position()}", aliases, visited) {
                    return false
                }
            }
        }
        return true
    }

    private func Origin(method MethodDefinition) MethodOrigin {
        let owner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
        return MethodOrigin(owner, reader.GetString(method.Name), "", signatures.FullMethod(method))
    }

    private func BuildCreations() ClosureCreationIndex {
        let lambdas = Dictionary[string, List[ClosureCreation]](StringComparer.Ordinal)
        let children = Dictionary[string, List[(MethodOrigin, ClosureCreation)]](StringComparer.Ordinal)
        let boxes = Dictionary[string, List[(string, string)]](StringComparer.Ordinal)
        let machines = Dictionary[string, string](StringComparer.Ordinal)
        let iterators = IteratorOwners()
        for handle in reader.MethodDefinitions {
            let method = reader.GetMethodDefinition(handle)
            if let body = ILDecoder.Decode(assembly, method) {
                var owner = Origin(method)
                var originBody = "body"
                if owner.MethodName == "MoveNext" || owner.MethodName.EndsWith(".MoveNext", StringComparison.Ordinal) {
                    if stateMachines.TryGetValue(owner.TypeName, out let original) {
                        machines[Identity(original)] = owner.TypeName
                        owner = original
                        originBody = "async"
                    } else if iterators.TryGetValue(owner.TypeName, out let source) {
                        machines[Identity(source)] = owner.TypeName
                        owner = source
                        originBody = "iterator"
                    }
                }
                var ordinal = 0
                let seenBoxes = HashSet[string](StringComparer.Ordinal)
                for inst in body.Instructions {
                    if inst.OpCode != ILOpCode.Ldftn && inst.OpCode != ILOpCode.Ldvirtftn && inst.OpCode != ILOpCode.Newobj {
                        continue
                    }
                    let targetHandle = LocalMethod(inst.Token)
                    if targetHandle.IsNil {
                        continue
                    }
                    let target = Origin(reader.GetMethodDefinition(targetHandle))
                    if inst.OpCode == ILOpCode.Newobj {
                        // Box types carry another assembly-wide ordinal. Tie each to its allocating body.
                        if target.TypeName.Contains("+<>__Box_", StringComparison.Ordinal) && seenBoxes.Add(target.TypeName) {
                            let id = Identity(owner)
                            if !boxes.TryGetValue(id, out var allocations) {
                                allocations = List[(string, string)]()
                                boxes.Add(id, allocations)
                            }
                            allocations.Add((target.TypeName, "$originBody.${seenBoxes.Count}"))
                        }
                        continue
                    }
                    if !IsLambda(target) {
                        continue
                    }
                    ordinal += 1
                    let id = Identity(target)
                    if !lambdas.TryGetValue(id, out var sites) {
                        sites = List[ClosureCreation]()
                        lambdas.Add(id, sites)
                    }
                    let creation = ClosureCreation(owner, handle, originBody, ordinal)
                    sites.Add(creation)
                    let ownerId = Identity(owner)
                    if !children.TryGetValue(ownerId, out var nested) {
                        nested = List[(MethodOrigin, ClosureCreation)]()
                        children.Add(ownerId, nested)
                    }
                    nested.Add((target, creation))
                }
            }
        }
        return ClosureCreationIndex(lambdas, children, boxes, machines)
    }

    private func IteratorOwners() Dictionary[string, MethodOrigin] {
        // G# iterator factories construct their generated enumerator but need not carry an attribute.
        let candidates = Dictionary[TypeDefinitionHandle, string]()
        for handle in reader.TypeDefinitions {
            let type = reader.GetTypeDefinition(handle)
            let name = reader.GetString(type.Name)
            if name.StartsWith("<", StringComparison.Ordinal) && name.Contains(">d__", StringComparison.Ordinal) &&
               (typeNames.ImplementsInterface(type, "System.Collections.IEnumerator") ||
                typeNames.ImplementsInterface(type, "System.Threading.Tasks.Sources.IValueTaskSource`1")) {
                candidates.Add(handle, name)
            }
        }
        let origins = Dictionary[string, MethodOrigin](StringComparer.Ordinal)
        let ambiguous = HashSet[string](StringComparer.Ordinal)
        if candidates.Count == 0 { return origins }
        for handle in reader.MethodDefinitions {
            let factory = reader.GetMethodDefinition(handle)
            let name = reader.GetString(factory.Name)
            if let body = ILDecoder.Decode(assembly, factory) {
                let constructed = HashSet[TypeDefinitionHandle]()
                for inst in body.Instructions {
                    if inst.OpCode != ILOpCode.Newobj { continue }
                    let target = LocalMethod(inst.Token)
                    if target.IsNil { continue }
                    let owner = reader.GetMethodDefinition(target).GetDeclaringType()
                    if candidates.ContainsKey(owner) {
                        let _ = constructed.Add(owner)
                    }
                }
                for owner in constructed {
                    let type = reader.GetTypeDefinition(owner)
                    let key = assembly.TypeName(type)
                    if type.GetDeclaringType() != factory.GetDeclaringType() ||
                       !candidates[owner].StartsWith("<$name>d__", StringComparison.Ordinal) ||
                       constructed.Count != 1 || ambiguous.Contains(key) {
                        continue
                    }
                    if !origins.TryAdd(key, Origin(factory)) {
                        let _ = origins.Remove(key)
                        let _ = ambiguous.Add(key)
                    }
                }
            }
        }
        return origins
    }

    private func LocalMethod(token EntityHandle) MethodDefinitionHandle {
        if token.Kind == HandleKind.MethodSpecification {
            return LocalMethod(reader.GetMethodSpecification(MethodSpecificationHandle(token)).Method)
        }
        if token.Kind == HandleKind.MethodDefinition {
            return MethodDefinitionHandle(token)
        }
        if token.Kind != HandleKind.MemberReference {
            return MethodDefinitionHandle()
        }
        let member = reader.GetMemberReference(MemberReferenceHandle(token))
        if member.GetKind() != MemberReferenceKind.Method {
            return MethodDefinitionHandle()
        }
        var parent = member.Parent
        if parent.Kind == HandleKind.TypeSpecification {
            var spec = reader.GetBlobReader(reader.GetTypeSpecification(TypeSpecificationHandle(parent)).Signature)
            // ECMA-335 GENERICINST, followed by CLASS or VALUETYPE and the open type.
            if spec.ReadByte() != 0x15 { return MethodDefinitionHandle() }
            let kind = spec.ReadByte()
            if kind != 0x11 && kind != 0x12 { return MethodDefinitionHandle() }
            parent = spec.ReadTypeHandle()
        }
        if parent.Kind != HandleKind.TypeDefinition {
            return MethodDefinitionHandle()
        }
        let name = reader.GetString(member.Name)
        let reference = MethodSignatureKey(member)
        var match = MethodDefinitionHandle()
        for handle in reader.GetTypeDefinition(TypeDefinitionHandle(parent)).GetMethods() {
            let method = reader.GetMethodDefinition(handle)
            if reader.GetString(method.Name) == name && signatures.FullMethod(method) == reference {
                if !match.IsNil { return MethodDefinitionHandle() }
                match = handle
            }
        }
        return match
    }

    private func MethodSignatureKey(member MemberReference) string {
        let sig = member.DecodeMethodSignature[string, int32](signatures, 0)
        return "[${sig.Header.RawValue:X2};required=${sig.RequiredParameterCount}]${signatures.Method(sig)}"
    }

    private func Fingerprint(
        method MethodDefinition, decoded DecodedMethodBody, aliases []KeyValuePair[string, string]
    ) string? {
        let raw = assembly.Image.GetMethodBody(method.RelativeVirtualAddress)
        var il = raw.GetILReader()
        using let bytes = MemoryStream()
        using let canonical = BinaryWriter(bytes)
        canonical.Write(raw.LocalVariablesInitialized)
        canonical.Write(Normalize(signatures.FullMethod(method), aliases))
        let locals = if raw.LocalSignature.IsNil { Array.Empty[string]() } else {
            reader.GetStandaloneSignature(raw.LocalSignature).DecodeLocalSignature[string, int32](signatures, 0).ToArray()
        }
        canonical.Write(locals.Length)
        for local in locals {
            canonical.Write(Normalize(local, aliases))
        }
        canonical.Write(decoded.Instructions.Length)
        for inst in decoded.Instructions {
            canonical.Write(int32(inst.OpCode))
            let _ = ILDecoder.TryGetOperandEncoding(inst.OpCode, out let encoding)
            if inst.OpCode == ILOpCode.Ldstr {
                let text = reader.GetUserString(MetadataTokens.UserStringHandle(inst.Int32Operand & 0x00ffffff))
                canonical.Write(text.Length)
                for codeUnit in text {
                    canonical.Write(uint16(codeUnit))
                }
            } else if encoding == ILOperandEncoding.InlineToken {
                if let resolved = ResolveToken(inst.Token) {
                    canonical.Write(Normalize(resolved, aliases))
                } else {
                    return nil
                }
            } else {
                il.Offset = inst.Offset + (if int32(inst.OpCode) > 0xff { 2 } else { 1 })
                canonical.Write(il.ReadBytes(inst.NextOffset - il.Offset))
            }
        }
        canonical.Write(decoded.ExceptionRegions.Length)
        for region in decoded.ExceptionRegions {
            canonical.Write(int32(region.Kind))
            canonical.Write(region.TryOffset)
            canonical.Write(region.TryLength)
            canonical.Write(region.HandlerOffset)
            canonical.Write(region.HandlerLength)
            canonical.Write(region.FilterOffset)
            canonical.Write(if region.CatchType.IsNil { "" } else {
                Normalize(signatures.TypeName(region.CatchType), aliases)
            })
        }
        canonical.Flush()
        return Convert.ToHexStringLower(SHA256.HashData(bytes.ToArray()))
    }

    private func Normalize(value string, aliases []KeyValuePair[string, string]) string {
        var normalized = value
        for alias in aliases {
            normalized = normalized.Replace(alias.Key, alias.Value, StringComparison.Ordinal)
        }
        return normalized
    }

    private func ResolveToken(handle EntityHandle) string? {
        switch handle.Kind {
            case HandleKind.TypeDefinition or HandleKind.TypeReference or HandleKind.TypeSpecification: {
                return signatures.TypeName(handle)
            }
            case HandleKind.MethodDefinition: {
                return Identity(Origin(reader.GetMethodDefinition(MethodDefinitionHandle(handle))))
            }
            case HandleKind.MethodSpecification: {
                let spec = reader.GetMethodSpecification(MethodSpecificationHandle(handle))
                let method = ResolveToken(spec.Method)
                return if method == nil { nil } else { "$method<${string.Join(", ", spec.DecodeSignature[string, int32](signatures, 0))}>" }
            }
            case HandleKind.FieldDefinition: {
                let field = reader.GetFieldDefinition(FieldDefinitionHandle(handle))
                let owner = assembly.TypeName(reader.GetTypeDefinition(field.GetDeclaringType()))
                return "$owner::${reader.GetString(field.Name)}:${field.DecodeSignature[string, int32](signatures, 0)}"
            }
            case HandleKind.MemberReference: {
                let member = reader.GetMemberReference(MemberReferenceHandle(handle))
                let parent = ResolveToken(member.Parent)
                if parent == nil {
                    return nil
                }
                let name = reader.GetString(member.Name)
                return if member.GetKind() == MemberReferenceKind.Method {
                    "$parent::${name}${MethodSignatureKey(member)}"
                } else {
                    "$parent::$name:${member.DecodeFieldSignature[string, int32](signatures, 0)}"
                }
            }
            default: {
                return nil
            }
        }
    }
}
