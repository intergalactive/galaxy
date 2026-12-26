package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Security.Cryptography

internal data class ClosureCreation(Owner MethodOrigin, Body string, Ordinal int32)
internal data class ClosureCreationIndex(
    Lambdas Dictionary[string, List[ClosureCreation]],
    Boxes Dictionary[string, List[(string, string)]]
)

internal class ClosureSuppressionKeys {
    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let signatures SignatureNames
    private let stateMachines Dictionary[string, MethodOrigin]
    private let creations Lazy[ClosureCreationIndex]

    internal init(assembly ManagedAssembly, signatures SignatureNames, stateMachines Dictionary[string, MethodOrigin]) {
        this.assembly = assembly
        reader = assembly.Metadata
        this.signatures = signatures
        this.stateMachines = stateMachines
        creations = Lazy[ClosureCreationIndex](BuildCreations)
    }

    shared {
        internal func IsLambda(site MethodOrigin) bool ->
            IsClosureType(site.TypeName) ||
            site.MethodName.StartsWith("<lambda", StringComparison.Ordinal)

        private func IsClosureType(name string) bool -> name.Contains("+<closure_<lambda", StringComparison.Ordinal)

        private func Identity(site MethodOrigin) string -> "${site.TypeName}|${site.MethodName}${site.FullSignature}"
    }

    internal func TryCreate(site MethodOrigin, method MethodDefinition, body DecodedMethodBody) string? {
        var cursor = site
        let path = List[string]()
        let visited = HashSet[string](StringComparer.Ordinal)
        let aliases = List[(string, string)]()
        while true {
            let id = Identity(cursor)
            if !visited.Add(id) {
                return nil
            }
            if creations.Value.Boxes.TryGetValue(id, out let boxes) {
                for box in boxes {
                    aliases.Add((box.Item1, "<box-scope-${path.Count}-${box.Item2}>"))
                }
            }
            if !IsLambda(cursor) {
                break
            }
            if !creations.Value.Lambdas.TryGetValue(id, out let sites) || sites.Count != 1 {
                return nil
            }
            let creation = sites[0]
            if IsClosureType(cursor.TypeName) {
                aliases.Add((cursor.TypeName, "<lambda-scope-${path.Count}>"))
            }
            path.Add("${creation.Body}.${creation.Ordinal}")
            cursor = creation.Owner
        }
        path.Reverse()
        let bodyOwner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
        if bodyOwner != site.TypeName {
            aliases.Add((bodyOwner, "<this-state-machine>"))
        }
        let revision = Fingerprint(site, method, body, aliases.OrderByDescending(alias -> alias.Item1.Length).ToArray())
        return if revision == nil { nil } else { "${Identity(cursor)}|lambda:${string.Join("/", path)}:$revision" }
    }

    private func Origin(method MethodDefinition) MethodOrigin {
        let owner = assembly.TypeName(reader.GetTypeDefinition(method.GetDeclaringType()))
        return MethodOrigin(owner, reader.GetString(method.Name), "", signatures.FullMethod(method))
    }

    private func BuildCreations() ClosureCreationIndex {
        let lambdas = Dictionary[string, List[ClosureCreation]](StringComparer.Ordinal)
        let boxes = Dictionary[string, List[(string, string)]](StringComparer.Ordinal)
        for handle in reader.MethodDefinitions {
            let method = reader.GetMethodDefinition(handle)
            if let body = ILDecoder.Decode(assembly, method) {
                var owner = Origin(method)
                var originBody = "body"
                if (owner.MethodName == "MoveNext" || owner.MethodName.EndsWith(".MoveNext", StringComparison.Ordinal)) &&
                   stateMachines.TryGetValue(owner.TypeName, out let original) {
                    owner = original
                    originBody = "async"
                }
                var ordinal = 0
                let seenBoxes = HashSet[string](StringComparer.Ordinal)
                for inst in body.Instructions {
                    if inst.OpCode != ILOpCode.Ldftn && inst.OpCode != ILOpCode.Ldvirtftn && inst.OpCode != ILOpCode.Newobj {
                        continue
                    }
                    var token = inst.Token
                    if token.Kind == HandleKind.MethodSpecification {
                        token = reader.GetMethodSpecification(MethodSpecificationHandle(token)).Method
                    }
                    if token.Kind != HandleKind.MethodDefinition {
                        continue
                    }
                    let target = Origin(reader.GetMethodDefinition(MethodDefinitionHandle(token)))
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
                    sites.Add(ClosureCreation(owner, originBody, ordinal))
                }
            }
        }
        return ClosureCreationIndex(lambdas, boxes)
    }

    private func Fingerprint(
        site MethodOrigin, method MethodDefinition, decoded DecodedMethodBody, aliases [](string, string)
    ) string? {
        let raw = assembly.Image.GetMethodBody(method.RelativeVirtualAddress)
        var il = raw.GetILReader()
        using let bytes = MemoryStream()
        using let canonical = BinaryWriter(bytes)
        canonical.Write(raw.LocalVariablesInitialized)
        canonical.Write(Normalize(site.FullSignature!!, aliases))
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
            if encoding == ILOperandEncoding.InlineToken {
                il.Offset = inst.NextOffset - 4
                if inst.OpCode == ILOpCode.Ldstr {
                    canonical.Write(reader.GetUserString(MetadataTokens.UserStringHandle(il.ReadInt32() & 0x00ffffff)))
                } else if let resolved = ResolveToken(inst.Token) {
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

    private func Normalize(value string, aliases [](string, string)) string {
        var normalized = value
        for alias in aliases {
            normalized = normalized.Replace(alias.Item1, alias.Item2, StringComparison.Ordinal)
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
                    let sig = member.DecodeMethodSignature[string, int32](signatures, 0)
                    "$parent::${name}[${sig.Header.RawValue:X2};required=${sig.RequiredParameterCount}]${signatures.Method(sig)}"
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
