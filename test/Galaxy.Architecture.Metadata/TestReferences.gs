package Galaxy.Architecture.Metadata

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

public shared class TestReferences {
    public func RequireKey(assembly ManagedAssembly, typeName string, methodName string, id string) {
        let reader = assembly.Metadata
        let location = "${assembly.Name}:$typeName::$methodName"
        for handle in reader.TypeDefinitions {
            let definition = reader.GetTypeDefinition(handle)
            if assembly.TypeName(definition) != typeName || !Visible(reader, definition) ||
               (definition.Attributes & TypeAttributes.Abstract) != TypeAttributes(0) {
                continue
            }
            for candidate in definition.GetMethods() {
                let method = reader.GetMethodDefinition(candidate)
                if reader.GetString(method.Name) != methodName || method.RelativeVirtualAddress == 0 ||
                   (method.Attributes & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                    continue
                }
                for attribute in method.GetCustomAttributes() {
                    let data = reader.GetCustomAttribute(attribute)
                    let name = assembly.AttributeName(data)
                    if name == "Xunit.FactAttribute" || name == "Xunit.TheoryAttribute" ||
                       name == "Galaxy.Testing.Common.OsFactAttribute" || name == "Galaxy.Testing.Common.OsTheoryAttribute" {
                        for argument in data.DecodeValue[string](SignatureNames(assembly)).NamedArguments {
                            if argument.Name == "Skip" && argument.Value is string reason && reason.Length > 0 {
                                throw InvalidDataException("$id: skipped test $location.")
                            }
                        }
                        if !LoadsKey(assembly, candidate, id, HashSet[MethodDefinitionHandle]()) {
                            throw InvalidDataException("$location does not load $id.")
                        }
                        return
                    }
                }
            }
        }
        throw InvalidDataException("$id: missing test $location.")
    }

    private func Visible(reader MetadataReader, definition TypeDefinition) bool {
        let visibility = definition.Attributes & TypeAttributes.VisibilityMask
        if !definition.IsNested {
            return visibility == TypeAttributes.Public
        }
        return visibility == TypeAttributes.NestedPublic && Visible(reader, reader.GetTypeDefinition(definition.GetDeclaringType()))
    }

    private func LoadsKey(assembly ManagedAssembly, handle MethodDefinitionHandle, id string,
                          visited HashSet[MethodDefinitionHandle]) bool {
        let reader = assembly.Metadata
        let method = reader.GetMethodDefinition(handle)
        if method.RelativeVirtualAddress == 0 || !visited.Add(handle) {
            return false
        }
        for attribute in method.GetCustomAttributes() {
            let data = reader.GetCustomAttribute(attribute)
            if assembly.AttributeName(data) == "System.Runtime.CompilerServices.AsyncStateMachineAttribute" {
                var blob = reader.GetBlobReader(data.Value)
                if blob.ReadUInt16() != 1 {
                    throw BadImageFormatException("Invalid async state machine attribute.")
                }
                let state = blob.ReadSerializedString()!!.Split(',', 2)[0]
                for nested in reader.GetTypeDefinition(method.GetDeclaringType()).GetNestedTypes() {
                    let type = reader.GetTypeDefinition(nested)
                    if assembly.TypeName(type) == state {
                        for body in type.GetMethods() {
                            if reader.GetString(reader.GetMethodDefinition(body).Name) == "MoveNext" &&
                               LoadsKey(assembly, body, id, visited) {
                                return true
                            }
                        }
                    }
                }
            }
        }
        let methodBody = assembly.Image.GetMethodBody(method.RelativeVirtualAddress)
        var il = methodBody.GetILReader()
        let finalizers = methodBody.ExceptionRegions.Where(r -> r.Kind == ExceptionRegionKind.Finally)
            .OrderByDescending(r -> r.TryLength).ToArray()
        let pending = Queue[ValueTuple[int32, int32]]()
        let reached = HashSet[ValueTuple[int32, int32]]()
        // Intern (resume offset, parent continuation) pairs so loops revisit the same state.
        let continuations = List[ValueTuple[int32, int32]]()
        let continuationIds = Dictionary[ValueTuple[int32, int32], int32]()
        pending.Enqueue((0, -1))
        // Follow normal IL control flow only. A function pointer is not a call;
        // keys in delegates, helpers or exception-only paths do not count.
        while pending.TryDequeue(out let state) {
            let offset = state.Item1
            let continuation = state.Item2
            if offset < 0 || offset >= il.Length {
                throw BadImageFormatException("Invalid branch target in test method.")
            }
            if !reached.Add(state) {
                continue
            }
            il.Offset = offset
            var op = int32(il.ReadByte())
            if op == 0xfe {
                op = 0xfe00 + int32(il.ReadByte())
            }
            if op == 0x72 { // ldstr
                let token = il.ReadInt32()
                if reader.GetUserString(MetadataTokens.UserStringHandle(token & 0x00ffffff)) == id {
                    return true
                }
            } else if op == 0x7e || op == 0x28 || op == 0x6f { // ldsfld, call, callvirt
                let handle = MetadataTokens.EntityHandle(il.ReadInt32())
                if handle.Kind == HandleKind.MemberReference {
                    let member = reader.GetMemberReference(MemberReferenceHandle(handle))
                    let key = id.Replace('-', '_')
                    let name = reader.GetString(member.Name)
                    if (name == key || (op != 0x7e && name == "get_$key")) &&
                       member.Parent.Kind == HandleKind.TypeReference &&
                       SignatureNames(assembly).TypeName(member.Parent) == "[Galaxy.Base.Strings]Galaxy.Base.Strings.StringKeys" {
                        return true
                    }
                }
            } else if op == 0xdd || op == 0xde { // leave, leave.s
                let delta = if op == 0xdd { il.ReadInt32() } else { int32(il.ReadSByte()) }
                let target = il.Offset + delta
                var next = target
                var parent = continuation
                // Build the chain outside-in; execution starts at the innermost handler.
                for region in finalizers {
                    if InTry(region, offset) && !InTry(region, target) {
                        let resume = (next, parent)
                        if !continuationIds.TryGetValue(resume, out let index) {
                            parent = continuations.Count
                            continuations.Add(resume)
                            continuationIds.Add(resume, parent)
                        } else {
                            parent = index
                        }
                        next = region.HandlerOffset
                    }
                }
                pending.Enqueue((next, parent))
                continue
            } else if op >= 0x2b && op <= 0x37 { // short branches
                let delta = il.ReadSByte()
                pending.Enqueue((il.Offset + int32(delta), continuation))
                if op == 0x2b {
                    continue
                }
            } else if op >= 0x38 && op <= 0x44 { // long branches
                let delta = il.ReadInt32()
                pending.Enqueue((il.Offset + delta, continuation))
                if op == 0x38 {
                    continue
                }
            } else if op == 0x45 { // switch
                let count = il.ReadInt32()
                if count < 0 || count > il.RemainingBytes / 4 {
                    throw BadImageFormatException("Invalid switch table in test method.")
                }
                let end = il.Offset + count * 4
                while il.Offset < end {
                    pending.Enqueue((end + il.ReadInt32(), continuation))
                }
            } else if op == 0xdc { // endfinally
                if continuation >= 0 {
                    pending.Enqueue(continuations[continuation])
                }
                continue
            } else if op == 0x27 || op == 0x2a || op == 0x7a || op == 0xfe11 || op == 0xfe1a {
                // jmp, ret, throw, endfilter, rethrow
                continue
            } else {
                il.Offset += OperandWidth(op)
            }
            if il.RemainingBytes > 0 {
                pending.Enqueue((il.Offset, continuation))
            }
        }
        return false
    }

    private func InTry(region ExceptionRegion, offset int32) bool ->
        offset >= region.TryOffset && offset - region.TryOffset < region.TryLength

    // ECMA-335 III: advance by instruction boundaries, never search operand bytes for opcodes.
    private func OperandWidth(op int32) int32 {
        if (op >= 0x0e && op <= 0x13) || op == 0x1f || op == 0xfe12 || op == 0xfe19 {
            return 1
        }
        if op >= 0xfe09 && op <= 0xfe0e {
            return 2
        }
        if op == 0x21 || op == 0x23 {
            return 8
        }
        if op == 0x20 || op == 0x22 || op == 0x29 ||
           (op >= 0x6f && op <= 0x75) || op == 0x79 || (op >= 0x7b && op <= 0x81) ||
           op == 0x8c || op == 0x8d || op == 0x8f || (op >= 0xa3 && op <= 0xa5) ||
           op == 0xc2 || op == 0xc6 || op == 0xd0 || op == 0xfe06 ||
           op == 0xfe07 || op == 0xfe15 || op == 0xfe16 || op == 0xfe1c {
            return 4
        }
        return 0
    }
}
