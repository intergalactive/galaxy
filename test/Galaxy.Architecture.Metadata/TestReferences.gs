package Galaxy.Architecture.Metadata

import System
import System.IO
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
            if assembly.TypeName(definition) != typeName {
                continue
            }
            for candidate in definition.GetMethods() {
                let method = reader.GetMethodDefinition(candidate)
                if reader.GetString(method.Name) != methodName || method.RelativeVirtualAddress == 0 ||
                   (method.Attributes & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                    continue
                }
                for attribute in method.GetCustomAttributes() {
                    let name = assembly.AttributeName(reader.GetCustomAttribute(attribute))
                    if name == "Xunit.FactAttribute" || name == "Xunit.TheoryAttribute" {
                        if !LoadsKey(assembly, method, id) {
                            throw InvalidDataException("$location does not load $id.")
                        }
                        return
                    }
                }
            }
        }
        throw InvalidDataException("$id: missing test $location.")
    }

    private func LoadsKey(assembly ManagedAssembly, method MethodDefinition, id string) bool {
        let reader = assembly.Metadata
        var il = assembly.Image.GetMethodBody(method.RelativeVirtualAddress).GetILReader()
        while il.RemainingBytes > 0 {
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
                       SignatureNames(assembly).TypeName(member.Parent) == "[Galaxy.Base]Galaxy.Base.Strings.StringKeys" {
                        return true
                    }
                }
            } else if op == 0x45 { // switch
                let count = il.ReadInt32()
                il.Offset += count * 4
            } else {
                il.Offset += OperandWidth(op)
            }
        }
        return false
    }

    // ECMA-335 III: advance by instruction boundaries, never search operand bytes for opcodes.
    private func OperandWidth(op int32) int32 {
        if (op >= 0x0e && op <= 0x13) || op == 0x1f || (op >= 0x2b && op <= 0x37) ||
           op == 0xde || op == 0xfe12 || op == 0xfe19 {
            return 1
        }
        if op >= 0xfe09 && op <= 0xfe0e {
            return 2
        }
        if op == 0x21 || op == 0x23 {
            return 8
        }
        if op == 0x20 || op == 0x22 || (op >= 0x27 && op <= 0x29) || (op >= 0x38 && op <= 0x44) ||
           (op >= 0x6f && op <= 0x75) || (op >= 0x79 && op <= 0x81) ||
           op == 0x8c || op == 0x8d || op == 0x8f || (op >= 0xa3 && op <= 0xa5) ||
           op == 0xc2 || op == 0xc6 || op == 0xd0 || op == 0xdd || op == 0xfe06 ||
           op == 0xfe07 || op == 0xfe15 || op == 0xfe16 || op == 0xfe1c {
            return 4
        }
        return 0
    }
}
