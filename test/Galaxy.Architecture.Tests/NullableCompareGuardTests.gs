package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import Xunit

public class NullableCompareGuardTests {
    @Fact
    public func FlagsNullableValuesButNotAddressesOrBoxedValues() {
        using let directory = TestTempDirectory("nullable-comparisons")
        let builder = PersistedAssemblyBuilder(AssemblyName("NullableComparisons"), typeof(Object).Assembly)
        let fixture = builder.DefineDynamicModule("NullableComparisons").DefineType("Fixture.Comparisons", TypeAttributes.Public)
        let nullable = typeof(Int32?)
        let ctor = nullable.GetConstructor([]Type{typeof(Int32)})!!
        let staticField = fixture.DefineField("Cached", nullable, FieldAttributes.Static)
        let instanceField = fixture.DefineField("Current", nullable, FieldAttributes.Public)
        let getter = fixture.DefineMethod("Read", MethodAttributes.Public | MethodAttributes.Static, nullable, Type.EmptyTypes)
        let getterIl = getter.GetILGenerator()
        getterIl.Emit(OpCodes.Ldsfld, staticField)
        getterIl.Emit(OpCodes.Ret)

        let badPattern = Method(fixture, "BadPattern", Type.EmptyTypes)
        for _ in 0 ... 4 {
            let _ = badPattern.DeclareLocal(typeof(Int32))
        }
        let local = badPattern.DeclareLocal(nullable)
        badPattern.Emit(OpCodes.Ldloc_S, local)
        badPattern.Emit(OpCodes.Ldc_I4_5)
        badPattern.Emit(OpCodes.Newobj, ctor)
        Finish(badPattern, OpCodes.Ceq)

        let localOnly = Method(fixture, "Local", Type.EmptyTypes)
        let cell = localOnly.DeclareLocal(nullable)
        localOnly.Emit(OpCodes.Ldc_I4_0)
        localOnly.Emit(OpCodes.Ldloc, int16(cell.LocalIndex))
        Finish(localOnly, OpCodes.Cgt)

        let constructed = Method(fixture, "Constructed", Type.EmptyTypes)
        constructed.Emit(OpCodes.Ldc_I4_0)
        constructed.Emit(OpCodes.Ldc_I4_1)
        constructed.Emit(OpCodes.Newobj, ctor)
        Finish(constructed, OpCodes.Cgt_Un)

        let argument = Method(fixture, "Argument", []Type{nullable})
        argument.Emit(OpCodes.Ldarg_0)
        argument.Emit(OpCodes.Ldc_I4_0)
        Finish(argument, OpCodes.Clt_Un)

        let branch = Method(fixture, "FieldOnBranch", []Type{fixture})
        branch.Emit(OpCodes.Ldarg_0)
        branch.Emit(OpCodes.Ldfld, instanceField)
        branch.Emit(OpCodes.Ldc_I4_0)
        FinishBranch(branch, OpCodes.Bne_Un_S)

        let joined = Method(fixture, "StaticFieldAtJoin", []Type{typeof(Boolean)})
        let useField = joined.DefineLabel()
        let compare = joined.DefineLabel()
        joined.Emit(OpCodes.Ldc_I4_0)
        joined.Emit(OpCodes.Ldarg_0)
        joined.Emit(OpCodes.Brfalse, useField)
        joined.Emit(OpCodes.Ldc_I4_1)
        joined.Emit(OpCodes.Br, compare)
        joined.MarkLabel(useField)
        joined.Emit(OpCodes.Nop)
        joined.Emit(OpCodes.Nop)
        joined.Emit(OpCodes.Ldsfld, staticField)
        joined.MarkLabel(compare)
        FinishBranch(joined, OpCodes.Beq)

        let returned = Method(fixture, "Returned", Type.EmptyTypes)
        returned.Emit(OpCodes.Call, getter)
        returned.Emit(OpCodes.Dup)
        Finish(returned, OpCodes.Clt)

        let virtualCall = Method(fixture, "GenericVirtualReturn", []Type{typeof(List[Int32?])})
        virtualCall.Emit(OpCodes.Ldarg_0)
        virtualCall.Emit(OpCodes.Ldc_I4_0)
        virtualCall.Emit(OpCodes.Callvirt, typeof(List[Int32?]).GetMethod("get_Item")!!)
        virtualCall.Emit(OpCodes.Ldc_I4_0)
        Finish(virtualCall, OpCodes.Ceq)

        let address = Method(fixture, "Address", []Type{nullable.MakeByRefType()})
        address.Emit(OpCodes.Ldarg_0)
        address.Emit(OpCodes.Ldloca_S, address.DeclareLocal(nullable))
        Finish(address, OpCodes.Ceq)

        let boxed = Method(fixture, "Boxed", []Type{nullable})
        boxed.Emit(OpCodes.Ldarg_0)
        boxed.Emit(OpCodes.Box, nullable)
        boxed.Emit(OpCodes.Ldnull)
        Finish(boxed, OpCodes.Ceq)

        let belowOperands = Method(fixture, "BelowOperands", []Type{nullable})
        belowOperands.Emit(OpCodes.Ldarg_0)
        belowOperands.Emit(OpCodes.Ldc_I4_0)
        belowOperands.Emit(OpCodes.Ldc_I4_1)
        belowOperands.Emit(OpCodes.Ceq)
        belowOperands.Emit(OpCodes.Pop)
        belowOperands.Emit(OpCodes.Pop)
        belowOperands.Emit(OpCodes.Ldc_I4_0)
        belowOperands.Emit(OpCodes.Ret)

        let _ = fixture.CreateType()
        let path = Path.Combine(directory.Path, "NullableComparisons.dll")
        builder.Save(path)
        using let assembly = ManagedAssembly(path)
        let findings = NullableCompareGuard.Check(assembly)
        Assert.True(findings.Length == 8, string.Join("\n", findings))
        Assert.True(findings.Contains("NullableCompare: NullableComparisons|Fixture.Comparisons::BadPattern at IL_0008: ceq on a Nullable<T> value"),
            string.Join("\n", findings))
        for (name, op) in [](string, string){
            ("Local", "cgt"), ("Constructed", "cgt.un"), ("Argument", "clt.un"), ("FieldOnBranch", "bne.un.s"),
            ("StaticFieldAtJoin", "beq"), ("Returned", "clt"), ("GenericVirtualReturn", "ceq")
        } {
            let finding = Assert.Single(findings.Where(line -> line.Contains("::$name at IL_", StringComparison.Ordinal)))
            Assert.EndsWith(": $op on a Nullable<T> value", finding, StringComparison.Ordinal)
        }
    }

    private func Method(fixture TypeBuilder, name string, parameters []Type) ILGenerator ->
        fixture.DefineMethod(name, MethodAttributes.Public | MethodAttributes.Static, typeof(Boolean), parameters).GetILGenerator()

    private func Finish(il ILGenerator, compare OpCode) {
        il.Emit(compare)
        il.Emit(OpCodes.Ret)
    }

    private func FinishBranch(il ILGenerator, compare OpCode) {
        let target = il.DefineLabel()
        il.Emit(compare, target)
        il.Emit(OpCodes.Ldc_I4_0)
        il.Emit(OpCodes.Ret)
        il.MarkLabel(target)
        il.Emit(OpCodes.Ldc_I4_1)
        il.Emit(OpCodes.Ret)
    }
}
