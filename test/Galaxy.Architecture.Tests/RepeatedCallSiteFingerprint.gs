package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Reflection.Emit
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Security.Cryptography

internal class RepeatedCallSiteFingerprint {
    private let assembly ManagedAssembly
    private let names UninstantiatedTypeNames
    private let tokens ClosureSuppressionKeys

    internal init(assembly ManagedAssembly, names UninstantiatedTypeNames, tokens ClosureSuppressionKeys) {
        this.assembly = assembly
        this.names = names
        this.tokens = tokens
    }

    shared {
        private const MaxProducerInstructions int32 = 24
        private let opCodes Dictionary[ILOpCode, OpCode] = ReadOpCodes()

        private func ReadOpCodes() Dictionary[ILOpCode, OpCode] {
            let result = Dictionary[ILOpCode, OpCode]()
            for field in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static) {
                if field.GetValue(nil) is OpCode op {
                    result[ILOpCode(int32(op.Value) & 0xffff)] = op
                }
            }
            return result
        }

        private func PopCount(behavior StackBehaviour) int32 {
            return switch behavior {
                case StackBehaviour.Pop0: 0
                case StackBehaviour.Pop1 or StackBehaviour.Popi or StackBehaviour.Popref: 1
                case StackBehaviour.Pop1_pop1 or StackBehaviour.Popi_pop1 or StackBehaviour.Popi_popi or
                     StackBehaviour.Popi_popi8 or StackBehaviour.Popi_popr4 or StackBehaviour.Popi_popr8 or
                     StackBehaviour.Popref_pop1 or StackBehaviour.Popref_popi: 2
                default: 3
            }
        }

        private func SlotFamily(inst ILInstruction) ILOpCode? {
            if inst.IsLocalLoad || inst.IsLocalAddressLoad { return ILOpCode.Ldloc }
            if inst.IsLocalStore { return ILOpCode.Stloc }
            return switch inst.OpCode {
                case ILOpCode.Ldarg or ILOpCode.Ldarg_s or ILOpCode.Ldarg_0 or ILOpCode.Ldarg_1 or
                     ILOpCode.Ldarg_2 or ILOpCode.Ldarg_3 or ILOpCode.Ldarga or ILOpCode.Ldarga_s: ILOpCode.Ldarg
                case ILOpCode.Starg or ILOpCode.Starg_s: ILOpCode.Starg
                default: nil
            }
        }
    }

    internal func Create(method MethodDefinition, body DecodedMethodBody, flow IlExceptionFlow, index int32) string {
        let instructions = body.Instructions
        let call = instructions[index]
        let callInfo = names.ResolveCallInfo(call.OpCode, call.Token)
        var needed = callInfo?.PopCount ?? 0
        var first = index
        // Walk the straight-line producers; do not absorb an earlier independent statement.
        while needed > 0 && first > 0 && index - first < MaxProducerInstructions &&
              !flow.Entries.Contains(instructions[first].Offset) {
            let previous = instructions[first - 1]
            let op = opCodes[previous.OpCode]
            if op.FlowControl != FlowControl.Next && op.FlowControl != FlowControl.Call &&
               op.OpCodeType != OpCodeType.Prefix {
                break
            }
            if previous.IsCall || previous.OpCode == ILOpCode.Calli {
                let info = names.ResolveCallInfo(previous.OpCode, previous.Token)
                if info == nil { break }
                needed = Math.Max(0, needed - (if info.PushesResult { 1 } else { 0 })) +
                    info.PopCount + (if previous.OpCode == ILOpCode.Calli { 1 } else { 0 })
            } else {
                if op.StackBehaviourPop == StackBehaviour.Varpop || op.StackBehaviourPush == StackBehaviour.Varpush {
                    break
                }
                let pushes = if op.StackBehaviourPush == StackBehaviour.Push0 { 0 }
                    else if op.StackBehaviourPush == StackBehaviour.Push1_push1 { 2 } else { 1 }
                needed = Math.Max(0, needed - pushes) + PopCount(op.StackBehaviourPop)
            }
            first -= 1
        }
        let fullSlice = needed == 0 && callInfo != nil
        let last = if index + 1 < instructions.Length && !flow.Entries.Contains(instructions[index + 1].Offset) {
            index + 1
        } else { index }
        let raw = assembly.Image.GetMethodBody(method.RelativeVirtualAddress)
        var il = raw.GetILReader()
        using let bytes = MemoryStream()
        using let canonical = BinaryWriter(bytes)
        canonical.Write(fullSlice)
        for i in first ... (last + 1) {
            let inst = instructions[i]
            if let family = SlotFamily(inst) {
                canonical.Write(int32(family))
                continue
            }
            let _ = ILDecoder.TryGetOperandEncoding(inst.OpCode, out let encoding)
            canonical.Write(int32(inst.OpCode))
            if inst.OpCode == ILOpCode.Ldstr {
                let value = assembly.Metadata.GetUserString(MetadataTokens.UserStringHandle(inst.Int32Operand & 0x00ffffff))
                canonical.Write(value.Length)
                for unit in value {
                    canonical.Write(uint16(unit))
                }
            } else if encoding == ILOperandEncoding.InlineToken {
                let identity = tokens.ResolveToken(inst.Token)
                canonical.Write(identity ?? "")
                if identity == nil {
                    canonical.Write(MetadataTokens.GetToken(inst.Token))
                }
            } else if encoding != ILOperandEncoding.ShortBrTarget && encoding != ILOperandEncoding.BrTarget &&
                      encoding != ILOperandEncoding.Switch {
                il.Offset = inst.Offset + (if int32(inst.OpCode) > 0xff { 2 } else { 1 })
                canonical.Write(il.ReadBytes(inst.NextOffset - il.Offset))
            }
        }
        canonical.Flush()
        return Convert.ToHexStringLower(SHA256.HashData(bytes.ToArray()))
    }
}
