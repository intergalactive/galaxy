package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import Xunit

public class RegistrationGuardTests {
    private data class Binding(Seam string, Provider string)
    private data class Slot(Contract string, ContractDefinition string, Wrapper string, IsSingle bool)
    private data class RegistryShape(Key string, Slots Dictionary[string, Slot])
    private data class ProductType(Assembly ManagedAssembly, Definition TypeDefinition)

    private class CatalogTrace {
        internal let Registered List[Binding] = List[Binding]()
        internal let Constructed Dictionary[string, ResolvedType] = Dictionary[string, ResolvedType](StringComparer.Ordinal)

        internal func Track(type ResolvedType) {
            if type.GenericArgs.Length > 0 {
                let _ = Constructed.TryAdd(type.Format(), type)
            }
        }
    }

    // Key each exception by seam and assembly-qualified provider; the value explains the omission.
    private let exceptions Dictionary[Binding, string] = Dictionary[Binding, string]()
    private let registryType string = "[Galaxy.Runtime.Core]Galaxy.Runtime.Core.SeamRegistry"
    private let wireContract string = "[Galaxy.Runtime.Core]Galaxy.Runtime.Core.INativeHandlerRegistrar"
    private let hookMarker string = "[Galaxy.Runtime.Core]Galaxy.Runtime.Core.IFeatureHook"
    private let flagMixin string = "[Galaxy.Runtime.Core]Galaxy.Runtime.Core.IFeatureFlagConsumer"

    @Fact
    public func EveryProductHookIsRegisteredOrExplicitlyExempted() {
        let types = Dictionary[string, ProductType](StringComparer.Ordinal)
        let assemblies = List[ManagedAssembly]()
        try {
            let outputs = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "registration-guard-products.txt"))
            Assert.NotEmpty(outputs)
            for path in outputs {
                Assert.True(File.Exists(path), "Expected product assembly is missing: $path.")
                let assembly = ManagedAssembly(path)
                assemblies.Add(assembly)
                IndexTypes(assembly, types)
            }

            let registry = ReadRegistry(registryType, types[registryType])
            let missing = MissingCoreContracts(types, registry.Slots.Values, "Galaxy.Runtime.Core")
            Assert.True(missing.Count == 0, "Core seams without registry slots: ${string.Join(", ", missing)}.")
            let catalogType = types["[Galaxy.Runtime]Galaxy.Runtime.FeatureRegistrationCatalog"]
            let errors = CheckCatalog(types, registry, catalogType, "CreateRegistry")
            Assert.True(errors.Count == 0, string.Join("\n", errors))
        } finally {
            for assembly in assemblies {
                assembly.Dispose()
            }
        }
    }

    @Theory
    @InlineData("PassRegistryToConstructor", "SeamRegistry")
    @InlineData("PassSlotToConstructor", "SessionConstruction")
    @InlineData("PassSlotToHelper", "SessionConstruction")
    public func RegistryAndSlotsCannotEscapeCatalogCalls(method string, escaped string) {
        using let core = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))
        using let fixture = OpenFixtureAssembly()
        let types = Dictionary[string, ProductType](StringComparer.Ordinal)
        IndexTypes(core, types)
        IndexTypes(fixture, types)
        let registry = ReadRegistry(registryType, types[registryType])
        let catalog = FindMethod(types["[${fixture.Name}]Galaxy.Architecture.Tests.RegistrationGuardFixture"], method)
        let error = Assert.Throws[InvalidOperationException](() -> ReadBody(fixture, catalog, types, registry, CatalogTrace(), Array.Empty[ResolvedType](), 0))
        Assert.Contains("cannot escape an untraced catalog call", error.Message)
        Assert.Contains(escaped, error.Message)
    }

    @Fact
    public func IndirectHookDeclarationNeedsARegistrySlot() {
        using let core = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))
        using let fixture = OpenFixtureAssembly()
        let types = Dictionary[string, ProductType](StringComparer.Ordinal)
        IndexTypes(core, types)
        IndexTypes(fixture, types)
        let seam = "[${fixture.Name}]Galaxy.Architecture.Tests.IIndirectRegistrationGuardSeam"
        let declaration = types[seam].Definition
        let names = UninstantiatedTypeNames(fixture, qualifyTypes: true)
        let directParents = declaration.GetInterfaceImplementations().Select(handle -> names.ResolveType(fixture.Metadata.GetInterfaceImplementation(handle).Interface).Name)
        Assert.Equal([]string{flagMixin}, directParents)
        Assert.Contains(seam, MissingCoreContracts(types, Array.Empty[Slot](), fixture.Name))
    }

    @Theory
    @InlineData("Generic", "RegisterBoth", nil, nil)
    @InlineData("Generic", "RegisterIntOnly", "GenericHook", "IGenericGuardHook`1<String>")
    @InlineData("Factory", "RegisterFactoryResult", nil, nil)
    @InlineData("Factory", "RegisterOtherFactoryResult", "FactoryHook", "IFactoryGuardHook")
    @InlineData("Struct", "RegisterBoxedStruct", nil, nil)
    @InlineData("Struct", "RegisterOtherBoxedStruct", "StructHook", "IStructGuardHook")
    @InlineData("Struct", "RegisterBoxedNonProvider", nil, nil)
    public func CatalogRecognizesProviderShapes(shape string, method string, missingProvider string?, missingSeam string?) {
        using let core = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Runtime.Core.dll"))
        using let fixture = OpenFixtureAssembly()
        let types = Dictionary[string, ProductType](StringComparer.Ordinal)
        IndexTypes(core, types)
        IndexTypes(fixture, types)
        let prefix = "[${fixture.Name}]Galaxy.Architecture.Tests.RegistrationGuardFixture+"
        let registryKey = "$prefix${shape}GuardRegistry"
        let registry = ReadRegistry(registryKey, types[registryKey])
        if shape == "Generic" {
            let seam = "${prefix}IGenericGuardHook`1"
            Assert.Contains(seam, MissingCoreContracts(types, Array.Empty[Slot](), fixture.Name))
            Assert.DoesNotContain(seam, MissingCoreContracts(types, registry.Slots.Values, fixture.Name))
        }
        let catalog = types["${prefix}RegistrationShapeFixture"]
        if method == "RegisterBoxedNonProvider" {
            let error = Assert.Throws[InvalidOperationException](() -> CheckCatalog(types, registry, catalog, method))
            Assert.Equal("Cannot cast catalog value ${prefix}NonProviderStruct to ${prefix}IStructGuardHook.", error.Message)
            return
        }
        let expected = List[string]()
        if shape == "Generic" {
            expected.Add("No slot for closed seam ${prefix}IGenericGuardHook`1<Boolean> implemented by ${prefix}OtherClosedHook.")
        }
        if method == "RegisterIntOnly" {
            expected.Add("Unregistered implementation: ${prefix}ConstructedHook`1 for ${prefix}IGenericGuardHook`1<!0>.")
        }
        if missingProvider != nil {
            expected.Add("Unregistered implementation: $prefix$missingProvider for $prefix$missingSeam.")
        }
        if method == "RegisterOtherFactoryResult" {
            expected.Add("Unregistered implementation: ${prefix}GenericFactoryHook`1 for ${prefix}IFactoryGuardHook.")
        }
        Assert.Equal(expected, CheckCatalog(types, registry, catalog, method))
    }

    private func OpenFixtureAssembly() ManagedAssembly ->
        ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Architecture.Tests.dll"))

    private func IndexTypes(assembly ManagedAssembly, types Dictionary[string, ProductType]) {
        for handle in assembly.Metadata.TypeDefinitions {
            let definition = assembly.Metadata.GetTypeDefinition(handle)
            types.Add("[${assembly.Name}]${assembly.TypeName(definition)}", ProductType(assembly, definition))
        }
    }

    private func FindMethod(type ProductType, name string) MethodDefinition ->
        Assert.Single(type.Definition.GetMethods().Select(handle -> type.Assembly.Metadata.GetMethodDefinition(handle))
            .Where(method -> type.Assembly.Metadata.GetString(method.Name) == name))

    @Fact
    public func RegistrationForOneContractDoesNotCoverAnother() {
        let first = Binding("First", "Provider")
        let second = Binding("Second", "Provider")
        let stale = Binding("Second", "RemovedProvider")
        let exempt = Binding("Second", "Decorator")
        let allowed = Dictionary[Binding, string]()
        allowed.Add(stale, "Removed adapter")
        allowed.Add(exempt, "Wrapped by the registered provider")
        let errors = Check(HashSet[Binding]([]Binding{first, second, exempt}), []Binding{first},
            HashSet[string](), allowed)
        Assert.Equal([]string{"Stale allowlist entry: RemovedProvider for Second.", "Unregistered implementation: Provider for Second."}, errors)
    }

    @Fact
    public func DuplicateSingleSlotAndNowRegisteredExceptionAreRejected() {
        let first = Binding("Single", "First")
        let second = Binding("Single", "Second")
        let manyFirst = Binding("Many", "First")
        let manySecond = Binding("Many", "Second")
        let bindings = []Binding{first, second, manyFirst, manySecond}
        let allowed = Dictionary[Binding, string]()
        allowed.Add(first, "Previously only used by another seam")
        let errors = Check(HashSet[Binding](bindings), bindings, HashSet[string]([]string{"Single"}), allowed)
        Assert.Equal([]string{"Duplicate registration for single seam Single: First, Second.", "Stale allowlist entry: First for Single."}, errors)
    }

    private func Check(required HashSet[Binding], registered IEnumerable[Binding], singleSeams HashSet[string],
                       allowed Dictionary[Binding, string]) List[string] {
        let errors = List[string]()
        let registrations = HashSet[Binding](registered)
        for binding in required {
            if !registrations.Contains(binding) && !allowed.ContainsKey(binding) {
                errors.Add("Unregistered implementation: ${binding.Provider} for ${binding.Seam}.")
            }
        }
        for binding in registrations {
            if !required.Contains(binding) {
                errors.Add("Unexpected registration: ${binding.Provider} for ${binding.Seam}.")
            }
        }
        for entry in allowed {
            if !required.Contains(entry.Key) || registrations.Contains(entry.Key) {
                errors.Add("Stale allowlist entry: ${entry.Key.Provider} for ${entry.Key.Seam}.")
            }
            if string.IsNullOrWhiteSpace(entry.Value) {
                errors.Add("Missing allowlist reason: ${entry.Key.Provider} for ${entry.Key.Seam}.")
            }
        }
        for group in registered.GroupBy(binding -> binding.Seam) {
            if singleSeams.Contains(group.Key) && group.Count() > 1 {
                let providers = group.Select(binding -> binding.Provider).OrderBy(name -> name, StringComparer.Ordinal)
                errors.Add("Duplicate registration for single seam ${group.Key}: ${string.Join(", ", providers)}.")
            }
        }
        errors.Sort(StringComparer.Ordinal)
        return errors
    }

    private func CheckCatalog(types Dictionary[string, ProductType], registry RegistryShape,
                              catalogType ProductType, method string) List[string] {
        let slots = registry.Slots.Values
        let contracts = HashSet[string](slots.Select(slot -> slot.Contract), StringComparer.Ordinal)
        let _ = contracts.Remove(wireContract)
        let genericSeams = HashSet[string](slots.Where(slot -> slot.Contract != slot.ContractDefinition)
            .Select(slot -> slot.ContractDefinition), StringComparer.Ordinal)
        let trace = CatalogTrace()
        let catalog = FindMethod(catalogType, method)
        Assert.Equal(registry.Key, ReadBody(catalogType.Assembly, catalog, types, registry, trace, Array.Empty[ResolvedType](), 0).Name)

        let required = HashSet[Binding]()
        let missing = List[string]()
        let inherited = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let constructedDefinitions = HashSet[string](trace.Constructed.Values.Select(type -> type.Name), StringComparer.Ordinal)
        let providers = types.Keys.Where(key -> !constructedDefinitions.Contains(key))
            .Select(key -> ResolvedType(key)).Concat(trace.Constructed.Values)
        for provider in providers {
            if !types.TryGetValue(provider.Name, out let type) ||
               (type.Definition.Attributes & (TypeAttributes.Abstract | TypeAttributes.Interface)) != 0 {
                continue
            }
            let unconstructedGeneric = provider.GenericArgs.Length == 0 && type.Definition.GetGenericParameters().Count > 0
            for contract in MatchingContracts(provider, types,
                candidate -> contracts.Contains(candidate.Format()) ||
                    (candidate.GenericArgs.Length > 0 && genericSeams.Contains(candidate.Name)), inherited) {
                if contracts.Contains(contract) || unconstructedGeneric {
                    let _ = required.Add(Binding(contract, provider.Format()))
                } else {
                    missing.Add("No slot for closed seam $contract implemented by ${provider.Format()}.")
                }
            }
        }

        let singleSeams = HashSet[string](slots.Where(slot -> slot.IsSingle).Select(slot -> slot.Contract), StringComparer.Ordinal)
        let errors = Check(required, trace.Registered, singleSeams, exceptions)
        errors.AddRange(missing)
        errors.Sort(StringComparer.Ordinal)
        return errors
    }

    private func ReadRegistry(key string, registry ProductType) RegistryShape {
        let slots = Dictionary[string, Slot](StringComparer.Ordinal)
        let names = UninstantiatedTypeNames(registry.Assembly, qualifyTypes: true)
        let prefix = "[Galaxy.Runtime.Core]Galaxy.Runtime.Core."
        for field in registry.Definition.GetFields().Select(handle -> registry.Assembly.Metadata.GetFieldDefinition(handle)) {
            let signature = field.DecodeSignature[ResolvedType, GenericTypeContext](names, GenericTypeContext.Empty)
            let wrapper = signature.Name
            let single = wrapper == prefix + "SingleRequired`1" || wrapper == prefix + "SingleOptional`1"
            if !single && wrapper != prefix + "Many`1" {
                continue
            }
            let contract = Assert.Single(signature.GenericArgs)
            let name = registry.Assembly.Metadata.GetString(field.Name)
            slots.Add(name, Slot(contract.Format(), contract.Name, signature.Format(), single))
        }
        Assert.NotEmpty(slots)
        return RegistryShape(key, slots)
    }

    private func MissingCoreContracts(types Dictionary[string, ProductType], slots IEnumerable[Slot], coreAssembly string) List[string] {
        let definitions = HashSet[string](slots.Select(slot -> slot.ContractDefinition), StringComparer.Ordinal)
        let inherited = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let missing = List[string]()
        for entry in types {
            let type = entry.Value
            if type.Assembly.Name == coreAssembly && (type.Definition.Attributes & TypeAttributes.Interface) != 0 &&
               entry.Key != hookMarker && entry.Key != flagMixin && !definitions.Contains(entry.Key) &&
               MatchingContracts(ResolvedType(entry.Key), types, candidate -> candidate.Name == hookMarker, inherited).Contains(hookMarker) {
                missing.Add(entry.Key)
            }
        }
        missing.Sort(StringComparer.Ordinal)
        return missing
    }

    private func MatchingContracts(resolved ResolvedType, types Dictionary[string, ProductType], matches Func[ResolvedType, bool],
                                   cache Dictionary[string, HashSet[string]]) HashSet[string] {
        let key = resolved.Format()
        if cache.TryGetValue(key, out let cached) {
            return cached
        }
        let result = HashSet[string](StringComparer.Ordinal)
        if matches(resolved) {
            let _ = result.Add(key)
        }
        if types.TryGetValue(resolved.Name, out let type) {
            let metadata = type.Assembly.Metadata
            let names = UninstantiatedTypeNames(type.Assembly, qualifyTypes: true)
            let context = GenericTypeContext(resolved.GenericArgs, ImmutableArray[ResolvedType].Empty)
            for handle in type.Definition.GetInterfaceImplementations() {
                let parent = names.ResolveType(metadata.GetInterfaceImplementation(handle).Interface, context)
                result.UnionWith(MatchingContracts(parent, types, matches, cache))
            }
            if !type.Definition.BaseType.IsNil {
                let parent = names.ResolveType(type.Definition.BaseType, context)
                result.UnionWith(MatchingContracts(parent, types, matches, cache))
            }
            cache.Add(key, result)
        }
        return result
    }

    private func MethodOwner(assembly ManagedAssembly, names UninstantiatedTypeNames, token EntityHandle) ResolvedType {
        let metadata = assembly.Metadata
        let owner = switch token.Kind {
            case HandleKind.MethodDefinition: EntityHandle(metadata.GetMethodDefinition(MethodDefinitionHandle(token)).GetDeclaringType())
            case HandleKind.MemberReference: metadata.GetMemberReference(MemberReferenceHandle(token)).Parent
            default: throw InvalidOperationException("Unsupported catalog method token: ${token.Kind}.")
        }
        return names.ResolveType(owner)
    }

    private func RejectEscapingRegistry(stack Stack[ResolvedType], count int32, registry RegistryShape, target string) {
        for value in stack.Take(count) {
            if value.Name == registry.Key || registry.Slots.ContainsKey(value.Name) {
                throw InvalidOperationException("${value.Name} cannot escape an untraced catalog call to $target.")
            }
        }
    }

    // Deliberately interpret only the straight-line catalog and static provider factories.
    // Track the actual Register receiver and argument, not incidental mentions of provider types.
    private func ReadBody(assembly ManagedAssembly, method MethodDefinition, types Dictionary[string, ProductType],
                          registry RegistryShape, trace CatalogTrace, args []ResolvedType, depth int32) ResolvedType {
        let context = "${assembly.Name}::${assembly.Metadata.GetString(method.Name)}"
        Assert.True(depth < 8, "Unexpected catalog factory recursion in $context.")
        let body = ILDecoder.Decode(assembly, method) ?? throw InvalidOperationException("No IL in $context.")
        Assert.Empty(body.ExceptionRegions)
        let names = UninstantiatedTypeNames(assembly)
        let qualified = UninstantiatedTypeNames(assembly, qualifyTypes: true)
        let locals = Dictionary[int32, ResolvedType]()
        let stack = Stack[ResolvedType]()
        var created = false
        var built = false
        var localToInitialize = -1
        for instruction in body.Instructions {
            let op = instruction.OpCode
            if localToInitialize >= 0 {
                Assert.True(op == ILOpCode.Initobj, "Unsupported local address use in $context.")
                let value = qualified.ResolveType(instruction.Token)
                var provider = ResolvedType("")
                if types.TryGetValue(value.Name, out let type) && !type.Definition.BaseType.IsNil &&
                   UninstantiatedTypeNames(type.Assembly).TypeName(type.Definition.BaseType) == "System.ValueType" {
                    provider = value
                    trace.Track(provider)
                }
                locals[localToInitialize] = provider
                localToInitialize = -1
            } else if instruction.IsLocalAddressLoad {
                localToInitialize = instruction.LocalOrArgIndex
            } else if (op >= ILOpCode.Ldarg_0 && op <= ILOpCode.Ldarg_3) || op == ILOpCode.Ldarg || op == ILOpCode.Ldarg_s {
                stack.Push(args[instruction.LocalOrArgIndex])
            } else if instruction.IsLocalLoad {
                stack.Push(locals[instruction.LocalOrArgIndex])
            } else if instruction.IsLocalStore {
                locals[instruction.LocalOrArgIndex] = stack.Pop()
            } else if op == ILOpCode.Nop || ((op == ILOpCode.Br || op == ILOpCode.Br_s) && instruction.BranchTarget == instruction.NextOffset) {
                continue
            } else if op == ILOpCode.Dup {
                stack.Push(stack.Peek())
            } else if op == ILOpCode.Box {
                // Boxing preserves the concrete provider already on the stack.
                let _ = stack.Peek()
            } else if op == ILOpCode.Castclass {
                let value = stack.Peek()
                let target = qualified.ResolveType(instruction.Token).Format()
                let inherited = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
                if !MatchingContracts(value, types, candidate -> candidate.Format() == target, inherited).Contains(target) {
                    throw InvalidOperationException("Cannot cast catalog value ${value.Format()} to $target.")
                }
            } else if op == ILOpCode.Ldfld {
                let field = names.ResolveFieldTarget(instruction.Token)
                    ?? throw InvalidOperationException("Unresolved field in $context.")
                Assert.Equal(registry.Key, stack.Pop().Name)
                Assert.Equal(registry.Key.Substring(registry.Key.IndexOf(']') + 1), field.OwnerType)
                Assert.True(registry.Slots.ContainsKey(field.FieldName), "Unknown seam slot ${field.FieldName} in $context.")
                stack.Push(ResolvedType(field.FieldName))
            } else if op == ILOpCode.Call || op == ILOpCode.Callvirt || op == ILOpCode.Newobj {
                let call = names.ResolveCallInfo(op, instruction.Token)
                    ?? throw InvalidOperationException("Unresolved catalog call in $context.")
                let owner = MethodOwner(assembly, qualified, instruction.Token)
                if op == ILOpCode.Newobj {
                    RejectEscapingRegistry(stack, call.PopCount, registry, call.Target.FullKey())
                    for _ in 0 ... call.PopCount {
                        let _ = stack.Pop()
                    }
                    if owner.Name == registry.Key {
                        Assert.True(depth == 0 && !created, "Expected a single catalog registry in $context.")
                        created = true
                    }
                    trace.Track(owner)
                    stack.Push(owner)
                } else if call.Target.MethodName == "Register" && registry.Slots.Values.Any(slot -> slot.Wrapper == owner.Format()) {
                    let provider = stack.Pop()
                    let slot = registry.Slots[stack.Pop().Name]
                    Assert.Equal(slot.Wrapper, owner.Format())
                    Assert.True(depth == 0 && !built, "Registration must be in the catalog before Build.")
                    if slot.Contract != wireContract {
                        trace.Registered.Add(Binding(slot.Contract, provider.Format()))
                    }
                } else if owner.Name == registry.Key && call.Target.MethodName == "Build" {
                    Assert.Equal(registry.Key, stack.Pop().Name)
                    Assert.True(depth == 0 && !built, "Expected a single Build in the catalog.")
                    built = true
                } else {
                    RejectEscapingRegistry(stack, call.PopCount, registry, call.Target.FullKey())
                    Assert.True(op == ILOpCode.Call && !call.HasReceiver && call.PushesResult && owner.GenericArgs.Length == 0,
                        "Unsupported catalog call ${call.Target.FullKey()} in $context.")
                    let factoryArgs = [call.PopCount]ResolvedType
                    for i in 0 ... call.PopCount {
                        factoryArgs[call.PopCount - i - 1] = stack.Pop()
                    }
                    let factoryType = types[owner.Name]
                    let factoryNames = UninstantiatedTypeNames(factoryType.Assembly)
                    let factory = Assert.Single(factoryType.Definition.GetMethods().Select(handle -> factoryType.Assembly.Metadata.GetMethodDefinition(handle))
                        .Where(candidate -> factoryType.Assembly.Metadata.GetString(candidate.Name) == call.Target.MethodName &&
                            factoryNames.FormatMethodSignature(candidate) == call.Target.Signature))
                    stack.Push(ReadBody(factoryType.Assembly, factory, types, registry, trace, factoryArgs, depth + 1))
                }
            } else if op == ILOpCode.Ldnull || op == ILOpCode.Ldstr || instruction.Int32Constant() != nil ||
                      op == ILOpCode.Ldc_i8 || op == ILOpCode.Ldc_r4 || op == ILOpCode.Ldc_r8 {
                stack.Push(ResolvedType(""))
            } else if op == ILOpCode.Ret {
                Assert.True(depth != 0 || (created && built), "The catalog must create and build its registry before returning.")
                Assert.Equal(body.Instructions[body.Instructions.Length - 1].Offset, instruction.Offset)
                return stack.Pop()
            } else {
                throw InvalidOperationException("Unsupported catalog IL $op at ${instruction.Offset} in $context.")
            }
        }
        throw InvalidOperationException("No return in $context.")
    }
}

internal interface IIndirectRegistrationGuardSeam : IFeatureFlagConsumer { }

internal shared class RegistrationGuardFixture {
    internal func PassRegistryToConstructor() SeamRegistry {
        let registry = SeamRegistry()
        let hooks = DuplicateHook(registry)
        registry.SessionConstruction.Register(hooks)
        registry.Build()
        return registry
    }

    internal func PassSlotToConstructor() SeamRegistry {
        let registry = SeamRegistry()
        let hooks = DuplicateHook(registry.SessionConstruction)
        registry.SessionConstruction.Register(hooks)
        registry.Build()
        return registry
    }

    internal func PassSlotToHelper() SeamRegistry {
        let registry = SeamRegistry()
        let hooks = MakeHook(registry.SessionConstruction)
        registry.SessionConstruction.Register(hooks)
        registry.Build()
        return registry
    }

    private func MakeHook(slot SingleRequired[ISessionConstruction]) DuplicateHook -> DuplicateHook(slot)

    private class DuplicateHook : ISessionConstruction {
        public prop FeatureId string -> "duplicate"
        internal init(registry SeamRegistry) { registry.SessionConstruction.Register(this) }
        internal init(slot SingleRequired[ISessionConstruction]) { slot.Register(this) }
    }

    internal interface IGenericGuardHook[T] : IFeatureHook { }

    internal abstract class GenericHookBase[T] : IGenericGuardHook[T] {
        public prop FeatureId string -> "generic"
    }

    internal class GenericHook : GenericHookBase[string], IGenericGuardHook[int32] { }
    internal class OtherClosedHook : GenericHookBase[bool] { }
    internal class ConstructedHook[T] : GenericHookBase[T] { }

    internal interface IFactoryGuardHook : IFeatureHook { }

    internal class FactoryHook : IFactoryGuardHook {
        public prop FeatureId string -> "factory"
    }

    internal class OtherFactoryHook : IFactoryGuardHook {
        public prop FeatureId string -> "other"
    }

    internal class GenericFactoryHook[T] : IFactoryGuardHook {
        public prop FeatureId string -> "generic-factory"
    }

    internal interface IStructGuardHook : IFeatureHook { }

    internal struct StructHook : IStructGuardHook {
        public prop FeatureId string -> "struct"
    }

    internal struct OtherStructHook : IStructGuardHook {
        public prop FeatureId string -> "other-struct"
    }

    internal struct NonProviderStruct { }

    internal class GenericGuardRegistry {
        private let state RegistrationState = RegistrationState()
        internal let Integers Many[IGenericGuardHook[int32]]
        internal let Strings SingleOptional[IGenericGuardHook[string]]

        internal init() {
            Integers = Many[IGenericGuardHook[int32]](state, "Integers", nil)
            Strings = SingleOptional[IGenericGuardHook[string]](state, "Strings")
        }

        internal func Build() -> state.Build()
    }

    internal class FactoryGuardRegistry {
        private let state RegistrationState = RegistrationState()
        internal let Hooks Many[IFactoryGuardHook]

        internal init() { Hooks = Many[IFactoryGuardHook](state, "Hooks", nil) }
        internal func Build() -> state.Build()
    }

    internal class StructGuardRegistry {
        private let state RegistrationState = RegistrationState()
        internal let Hooks Many[IStructGuardHook]

        internal init() { Hooks = Many[IStructGuardHook](state, "Hooks", nil) }
        internal func Build() -> state.Build()
    }

    internal shared class RegistrationShapeFixture {
        internal func RegisterBoth() GenericGuardRegistry {
            let registry = GenericGuardRegistry()
            let hook = GenericHook()
            registry.Integers.Register(hook)
            registry.Integers.Register(ConstructedHook[int32]())
            registry.Strings.Register(hook)
            registry.Build()
            return registry
        }

        internal func RegisterIntOnly() GenericGuardRegistry {
            let registry = GenericGuardRegistry()
            registry.Integers.Register(GenericHook())
            registry.Build()
            return registry
        }

        internal func RegisterFactoryResult() FactoryGuardRegistry {
            let registry = FactoryGuardRegistry()
            registry.Hooks.Register(PickHook(OtherFactoryHook(), FactoryHook()))
            registry.Hooks.Register(OtherFactoryHook())
            registry.Hooks.Register(GenericFactoryHook[int32]())
            registry.Build()
            return registry
        }

        internal func RegisterOtherFactoryResult() FactoryGuardRegistry {
            let registry = FactoryGuardRegistry()
            registry.Hooks.Register(PickHook(FactoryHook(), OtherFactoryHook()))
            registry.Build()
            return registry
        }

        private func PickHook(unused IFactoryGuardHook, selected IFactoryGuardHook) IFactoryGuardHook -> selected

        internal func RegisterBoxedStruct() StructGuardRegistry {
            let registry = StructGuardRegistry()
            registry.Hooks.Register(default(StructHook))
            registry.Hooks.Register(default(OtherStructHook))
            registry.Build()
            return registry
        }

        internal func RegisterOtherBoxedStruct() StructGuardRegistry {
            let registry = StructGuardRegistry()
            registry.Hooks.Register(default(OtherStructHook))
            registry.Build()
            return registry
        }

        internal func RegisterBoxedNonProvider() StructGuardRegistry {
            let registry = StructGuardRegistry()
            let boxed object = default(NonProviderStruct)
            registry.Hooks.Register(IStructGuardHook(boxed))
            registry.Build()
            return registry
        }
    }
}
