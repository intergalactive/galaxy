package Galaxy.Architecture.Metadata

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

public class ILInstruction {
    public let Offset int32
    public let NextOffset int32
    public let OpCode ILOpCode
    public let Token EntityHandle
    public let BranchTarget int32
    public let SwitchTargets []int32
    public let LocalOrArgIndex int32
    public let Int32Operand int32

    public init(
        offset int32,
        nextOffset int32,
        opCode ILOpCode,
        token EntityHandle,
        branchTarget int32,
        switchTargets []int32,
        localOrArgIndex int32,
        int32Operand int32 = 0
    ) {
        Offset = offset
        NextOffset = nextOffset
        OpCode = opCode
        Token = token
        BranchTarget = branchTarget
        SwitchTargets = switchTargets
        LocalOrArgIndex = localOrArgIndex
        Int32Operand = int32Operand
    }

    public func Int32Constant() int32? {
        if OpCode >= ILOpCode.Ldc_i4_m1 && OpCode <= ILOpCode.Ldc_i4_8 {
            return int32(OpCode) - int32(ILOpCode.Ldc_i4_0)
        }
        return if OpCode == ILOpCode.Ldc_i4 || OpCode == ILOpCode.Ldc_i4_s { Int32Operand } else { nil }
    }

    public prop IsCall bool ->
        OpCode == ILOpCode.Call ||
        OpCode == ILOpCode.Callvirt ||
        OpCode == ILOpCode.Newobj ||
        OpCode == ILOpCode.Jmp

    public prop IsLocalLoad bool ->
        OpCode == ILOpCode.Ldloc_0 || OpCode == ILOpCode.Ldloc_1 ||
        OpCode == ILOpCode.Ldloc_2 || OpCode == ILOpCode.Ldloc_3 ||
        OpCode == ILOpCode.Ldloc_s || OpCode == ILOpCode.Ldloc

    public prop IsLocalAddressLoad bool ->
        OpCode == ILOpCode.Ldloca_s || OpCode == ILOpCode.Ldloca

    public prop IsLocalStore bool ->
        OpCode == ILOpCode.Stloc_0 || OpCode == ILOpCode.Stloc_1 ||
        OpCode == ILOpCode.Stloc_2 || OpCode == ILOpCode.Stloc_3 ||
        OpCode == ILOpCode.Stloc_s || OpCode == ILOpCode.Stloc
}

public enum ILOperandEncoding {
    None,
    ShortVar,
    ShortI,
    ShortU,
    Var,
    ShortBrTarget,
    BrTarget,
    Inline4NonToken,
    InlineToken,
    Inline8,
    Switch
}

public class DecodedMethodBody {
    public let Instructions []ILInstruction
    public let ExceptionRegions ImmutableArray[ExceptionRegion]

    public init(instructions []ILInstruction, exceptionRegions ImmutableArray[ExceptionRegion]) {
        Instructions = instructions
        ExceptionRegions = exceptionRegions
    }
}

public shared class ILDecoder {
    public func TryGetOperandEncoding(opCode ILOpCode, out encoding ILOperandEncoding) bool {
        switch opCode {
            case ILOpCode.Nop or ILOpCode.Break or
                 ILOpCode.Ldarg_0 or ILOpCode.Ldarg_1 or ILOpCode.Ldarg_2 or ILOpCode.Ldarg_3 or
                 ILOpCode.Ldloc_0 or ILOpCode.Ldloc_1 or ILOpCode.Ldloc_2 or ILOpCode.Ldloc_3 or
                 ILOpCode.Stloc_0 or ILOpCode.Stloc_1 or ILOpCode.Stloc_2 or ILOpCode.Stloc_3 or
                 ILOpCode.Ldnull or ILOpCode.Ldc_i4_m1 or
                 ILOpCode.Ldc_i4_0 or ILOpCode.Ldc_i4_1 or ILOpCode.Ldc_i4_2 or ILOpCode.Ldc_i4_3 or
                 ILOpCode.Ldc_i4_4 or ILOpCode.Ldc_i4_5 or ILOpCode.Ldc_i4_6 or ILOpCode.Ldc_i4_7 or ILOpCode.Ldc_i4_8 or
                 ILOpCode.Dup or ILOpCode.Pop or ILOpCode.Ret or
                 ILOpCode.Ldind_i1 or ILOpCode.Ldind_u1 or ILOpCode.Ldind_i2 or ILOpCode.Ldind_u2 or
                 ILOpCode.Ldind_i4 or ILOpCode.Ldind_u4 or ILOpCode.Ldind_i8 or ILOpCode.Ldind_i or
                 ILOpCode.Ldind_r4 or ILOpCode.Ldind_r8 or ILOpCode.Ldind_ref or
                 ILOpCode.Stind_ref or ILOpCode.Stind_i1 or ILOpCode.Stind_i2 or ILOpCode.Stind_i4 or
                 ILOpCode.Stind_i8 or ILOpCode.Stind_r4 or ILOpCode.Stind_r8 or ILOpCode.Stind_i or
                 ILOpCode.Add or ILOpCode.Sub or ILOpCode.Mul or ILOpCode.Div or ILOpCode.Div_un or
                 ILOpCode.Rem or ILOpCode.Rem_un or ILOpCode.And or ILOpCode.Or or ILOpCode.Xor or
                 ILOpCode.Shl or ILOpCode.Shr or ILOpCode.Shr_un or ILOpCode.Neg or ILOpCode.Not or
                 ILOpCode.Conv_i1 or ILOpCode.Conv_i2 or ILOpCode.Conv_i4 or ILOpCode.Conv_i8 or
                 ILOpCode.Conv_r4 or ILOpCode.Conv_r8 or ILOpCode.Conv_u4 or ILOpCode.Conv_u8 or
                 ILOpCode.Conv_r_un or ILOpCode.Throw or
                 ILOpCode.Conv_ovf_i1_un or ILOpCode.Conv_ovf_i2_un or ILOpCode.Conv_ovf_i4_un or ILOpCode.Conv_ovf_i8_un or
                 ILOpCode.Conv_ovf_u1_un or ILOpCode.Conv_ovf_u2_un or ILOpCode.Conv_ovf_u4_un or ILOpCode.Conv_ovf_u8_un or
                 ILOpCode.Conv_ovf_i_un or ILOpCode.Conv_ovf_u_un or
                 ILOpCode.Ldlen or
                 ILOpCode.Ldelem_i1 or ILOpCode.Ldelem_u1 or ILOpCode.Ldelem_i2 or ILOpCode.Ldelem_u2 or
                 ILOpCode.Ldelem_i4 or ILOpCode.Ldelem_u4 or ILOpCode.Ldelem_i8 or ILOpCode.Ldelem_i or
                 ILOpCode.Ldelem_r4 or ILOpCode.Ldelem_r8 or ILOpCode.Ldelem_ref or
                 ILOpCode.Stelem_i or ILOpCode.Stelem_i1 or ILOpCode.Stelem_i2 or ILOpCode.Stelem_i4 or
                 ILOpCode.Stelem_i8 or ILOpCode.Stelem_r4 or ILOpCode.Stelem_r8 or ILOpCode.Stelem_ref or
                 ILOpCode.Conv_ovf_i1 or ILOpCode.Conv_ovf_u1 or ILOpCode.Conv_ovf_i2 or ILOpCode.Conv_ovf_u2 or
                 ILOpCode.Conv_ovf_i4 or ILOpCode.Conv_ovf_u4 or ILOpCode.Conv_ovf_i8 or ILOpCode.Conv_ovf_u8 or
                 ILOpCode.Ckfinite or ILOpCode.Conv_u2 or ILOpCode.Conv_u1 or ILOpCode.Conv_i or
                 ILOpCode.Conv_ovf_i or ILOpCode.Conv_ovf_u or
                 ILOpCode.Add_ovf or ILOpCode.Add_ovf_un or ILOpCode.Mul_ovf or ILOpCode.Mul_ovf_un or
                 ILOpCode.Sub_ovf or ILOpCode.Sub_ovf_un or ILOpCode.Endfinally or ILOpCode.Conv_u or
                 ILOpCode.Arglist or ILOpCode.Ceq or ILOpCode.Cgt or ILOpCode.Cgt_un or
                 ILOpCode.Clt or ILOpCode.Clt_un or ILOpCode.Localloc or ILOpCode.Endfilter or
                 ILOpCode.Volatile or ILOpCode.Tail or ILOpCode.Cpblk or ILOpCode.Initblk or
                 ILOpCode.Rethrow or ILOpCode.Refanytype or ILOpCode.Readonly {
                encoding = ILOperandEncoding.None
                return true
            }
            case ILOpCode.Ldarg_s or ILOpCode.Ldarga_s or ILOpCode.Starg_s or
                 ILOpCode.Ldloc_s or ILOpCode.Ldloca_s or ILOpCode.Stloc_s {
                encoding = ILOperandEncoding.ShortVar
                return true
            }
            case ILOpCode.Ldc_i4_s {
                encoding = ILOperandEncoding.ShortI
                return true
            }
            case ILOpCode.Unaligned {
                encoding = ILOperandEncoding.ShortU
                return true
            }
            case ILOpCode.Ldarg or ILOpCode.Ldarga or ILOpCode.Starg or
                 ILOpCode.Ldloc or ILOpCode.Ldloca or ILOpCode.Stloc {
                encoding = ILOperandEncoding.Var
                return true
            }
            case ILOpCode.Br_s or ILOpCode.Brfalse_s or ILOpCode.Brtrue_s or
                 ILOpCode.Beq_s or ILOpCode.Bge_s or ILOpCode.Bgt_s or ILOpCode.Ble_s or ILOpCode.Blt_s or
                 ILOpCode.Bne_un_s or ILOpCode.Bge_un_s or ILOpCode.Bgt_un_s or ILOpCode.Ble_un_s or ILOpCode.Blt_un_s or
                 ILOpCode.Leave_s {
                encoding = ILOperandEncoding.ShortBrTarget
                return true
            }
            case ILOpCode.Br or ILOpCode.Brfalse or ILOpCode.Brtrue or
                 ILOpCode.Beq or ILOpCode.Bge or ILOpCode.Bgt or ILOpCode.Ble or ILOpCode.Blt or
                 ILOpCode.Bne_un or ILOpCode.Bge_un or ILOpCode.Bgt_un or ILOpCode.Ble_un or ILOpCode.Blt_un or
                 ILOpCode.Leave {
                encoding = ILOperandEncoding.BrTarget
                return true
            }
            case ILOpCode.Ldc_i4 or ILOpCode.Ldc_r4 or ILOpCode.Ldstr {
                encoding = ILOperandEncoding.Inline4NonToken
                return true
            }
            case ILOpCode.Jmp or ILOpCode.Call or ILOpCode.Calli or ILOpCode.Callvirt or
                 ILOpCode.Cpobj or ILOpCode.Ldobj or ILOpCode.Newobj or
                 ILOpCode.Castclass or ILOpCode.Isinst or ILOpCode.Unbox or
                 ILOpCode.Ldfld or ILOpCode.Ldflda or ILOpCode.Stfld or
                 ILOpCode.Ldsfld or ILOpCode.Ldsflda or ILOpCode.Stsfld or ILOpCode.Stobj or
                 ILOpCode.Box or ILOpCode.Newarr or ILOpCode.Ldelema or
                 ILOpCode.Ldelem or ILOpCode.Stelem or ILOpCode.Unbox_any or
                 ILOpCode.Refanyval or ILOpCode.Mkrefany or ILOpCode.Ldtoken or
                 ILOpCode.Ldftn or ILOpCode.Ldvirtftn or ILOpCode.Initobj or
                 ILOpCode.Constrained or ILOpCode.Sizeof {
                encoding = ILOperandEncoding.InlineToken
                return true
            }
            case ILOpCode.Ldc_i8 or ILOpCode.Ldc_r8 {
                encoding = ILOperandEncoding.Inline8
                return true
            }
            case ILOpCode.Switch {
                encoding = ILOperandEncoding.Switch
                return true
            }
            default {
                encoding = ILOperandEncoding.None
                return false
            }
        }
    }

    public func Decode(assembly ManagedAssembly, method MethodDefinition) DecodedMethodBody? {
        if method.RelativeVirtualAddress == 0 {
            return nil
        }
        if (method.ImplAttributes & MethodImplAttributes.CodeTypeMask) != MethodImplAttributes.IL {
            return nil
        }
        let body = assembly.Image.GetMethodBody(method.RelativeVirtualAddress)
        var reader = body.GetILReader()
        let instructions = List[ILInstruction]()

        while reader.RemainingBytes > 0 {
            let offset = reader.Offset
            let first = reader.ReadByte()
            let opCode = if first == uint8(0xFE) {
                ILOpCode(0xFE00 | int32(reader.ReadByte()))
            } else {
                ILOpCode(int32(first))
            }

            if !TryGetOperandEncoding(opCode, out let encoding) {
                throw BadImageFormatException("Unsupported IL opcode 0x${int32(opCode):X4} at IL_${offset:X4}.")
            }

            var token = EntityHandle()
            var branchTarget = -1
            var switchTargets = Array.Empty[int32]()
            var localOrArgIndex = ImplicitLocalOrArgIndex(opCode)
            var int32Operand = 0

            switch encoding {
                case ILOperandEncoding.None {
                }
                case ILOperandEncoding.ShortVar {
                    localOrArgIndex = int32(reader.ReadByte())
                }
                case ILOperandEncoding.ShortI {
                    int32Operand = int32(reader.ReadSByte())
                }
                case ILOperandEncoding.ShortU {
                    let _ = reader.ReadByte()
                }
                case ILOperandEncoding.Var {
                    localOrArgIndex = int32(reader.ReadUInt16())
                }
                case ILOperandEncoding.ShortBrTarget {
                    let delta = int32(reader.ReadSByte())
                    branchTarget = reader.Offset + delta
                }
                case ILOperandEncoding.BrTarget {
                    let delta = reader.ReadInt32()
                    branchTarget = reader.Offset + delta
                }
                case ILOperandEncoding.Inline4NonToken {
                    int32Operand = reader.ReadInt32()
                }
                case ILOperandEncoding.InlineToken {
                    token = MetadataTokens.EntityHandle(reader.ReadInt32())
                }
                case ILOperandEncoding.Inline8 {
                    let _ = reader.ReadInt64()
                }
                case ILOperandEncoding.Switch {
                    let count = int32(reader.ReadUInt32())
                    let deltas = [count]int32
                    for i in 0 ... count {
                        deltas[i] = reader.ReadInt32()
                    }
                    let baseOffset = reader.Offset
                    let targets = [count]int32
                    for i in 0 ... count {
                        targets[i] = baseOffset + deltas[i]
                    }
                    switchTargets = targets
                }
            }

            instructions.Add(ILInstruction(offset, reader.Offset, opCode, token, branchTarget, switchTargets, localOrArgIndex, int32Operand))
        }

        return DecodedMethodBody(instructions.ToArray(), body.ExceptionRegions)
    }

    private func ImplicitLocalOrArgIndex(opCode ILOpCode) int32 {
        return switch opCode {
            case ILOpCode.Ldarg_0 or ILOpCode.Ldloc_0 or ILOpCode.Stloc_0: 0
            case ILOpCode.Ldarg_1 or ILOpCode.Ldloc_1 or ILOpCode.Stloc_1: 1
            case ILOpCode.Ldarg_2 or ILOpCode.Ldloc_2 or ILOpCode.Stloc_2: 2
            case ILOpCode.Ldarg_3 or ILOpCode.Ldloc_3 or ILOpCode.Stloc_3: 3
            default: -1
        }
    }
}
