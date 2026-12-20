package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import Xunit

public class RegistrationGuardTests {
    private data class Binding(Seam string, Provider string)
    private data class Slot(Contract string, Wrapper string, IsSingle bool)
    private data class ProductType(Assembly ManagedAssembly, Definition TypeDefinition)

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

            let slots = ReadSlots(types[registryType])
            let contracts = HashSet[string](slots.Values.Select(slot -> slot.Contract), StringComparer.Ordinal)
            let missing = MissingCoreContracts(types, contracts, "Galaxy.Runtime.Core")
            Assert.True(missing.Count == 0, "Core seams without registry slots: ${string.Join(", ", missing)}.")
            let _ = contracts.Remove(wireContract)
            let singleSeams = HashSet[string](slots.Values.Where(slot -> slot.IsSingle).Select(slot -> slot.Contract), StringComparer.Ordinal)
            let required = HashSet[Binding]()
            let inherited = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
            for entry in types {
                if (entry.Value.Definition.Attributes & (TypeAttributes.Abstract | TypeAttributes.Interface)) != 0 {
                    continue
                }
                for contract in MatchingContracts(entry.Key, types, contracts, inherited) {
                    let _ = required.Add(Binding(contract, entry.Key))
                }
            }

            let registered = List[Binding]()
            let catalogType = types["[Galaxy.Runtime]Galaxy.Runtime.FeatureRegistrationCatalog"]
            let catalog = FindMethod(catalogType, "CreateRegistry")
            Assert.Equal(registryType, ReadBody(catalogType.Assembly, catalog, types, slots, registered, 0))
            let errors = Check(required, registered, singleSeams, exceptions)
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
        let slots = ReadSlots(types[registryType])
        let catalog = FindMethod(types["[${fixture.Name}]Galaxy.Architecture.Tests.RegistrationGuardFixture"], method)
        let error = Assert.Throws[InvalidOperationException](() -> ReadBody(fixture, catalog, types, slots, List[Binding](), 0))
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
        let directParents = declaration.GetInterfaceImplementations().Select(handle -> TypeKey(fixture, fixture.Metadata.GetInterfaceImplementation(handle).Interface))
        Assert.Equal([]string{flagMixin}, directParents)
        Assert.Equal([]string{seam}, MissingCoreContracts(types, HashSet[string](), fixture.Name))
    }

    private func OpenFixtureAssembly() ManagedAssembly ->
        ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "Galaxy.Architecture.Tests.dll"))

    private func IndexTypes(assembly ManagedAssembly, types Dictionary[string, ProductType]) {
        for handle in assembly.Metadata.TypeDefinitions {
            types.Add(TypeKey(assembly, handle), ProductType(assembly, assembly.Metadata.GetTypeDefinition(handle)))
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

    private func TypeKey(assembly ManagedAssembly, handle EntityHandle) string {
        // A closed generic's definition supplies its base and non-generic seam interfaces.
        if handle.Kind == HandleKind.TypeSpecification {
            var signature = assembly.Metadata.GetBlobReader(assembly.Metadata.GetTypeSpecification(TypeSpecificationHandle(handle)).Signature)
            if signature.ReadSignatureTypeCode() != SignatureTypeCode.GenericTypeInstance ||
               signature.ReadSignatureTypeCode() != SignatureTypeCode.TypeHandle {
                throw InvalidOperationException("Expected a constructed generic in ${assembly.Name}.")
            }
            return TypeKey(assembly, signature.ReadTypeHandle())
        }
        let name = SignatureNames(assembly).TypeName(handle)
        return if name.StartsWith("[", StringComparison.Ordinal) { name } else { "[${assembly.Name}]$name" }
    }

    private func ReadSlots(registry ProductType) Dictionary[string, Slot] {
        let slots = Dictionary[string, Slot](StringComparer.Ordinal)
        let names = SignatureNames(registry.Assembly)
        let prefix = "Galaxy.Runtime.Core."
        for field in registry.Definition.GetFields().Select(handle -> registry.Assembly.Metadata.GetFieldDefinition(handle)) {
            let signature = field.DecodeSignature[string, int32](names, 0)
            let start = signature.IndexOf('<')
            if start < 0 {
                continue
            }
            let wrapper = signature.Substring(0, start)
            let single = wrapper == prefix + "SingleRequired`1" || wrapper == prefix + "SingleOptional`1"
            if !single && wrapper != prefix + "Many`1" {
                continue
            }
            let contract = "[${registry.Assembly.Name}]" + signature.Substring(start + 1, signature.Length - start - 2)
            let name = registry.Assembly.Metadata.GetString(field.Name)
            slots.Add(name, Slot(contract, "[${registry.Assembly.Name}]$wrapper", single))
        }
        Assert.NotEmpty(slots)
        return slots
    }

    private func MissingCoreContracts(types Dictionary[string, ProductType], contracts HashSet[string], coreAssembly string) List[string] {
        let marker = HashSet[string]([]string{hookMarker}, StringComparer.Ordinal)
        let inherited = Dictionary[string, HashSet[string]](StringComparer.Ordinal)
        let missing = List[string]()
        for entry in types {
            let type = entry.Value
            if type.Assembly.Name == coreAssembly && (type.Definition.Attributes & TypeAttributes.Interface) != 0 &&
               entry.Key != hookMarker && entry.Key != flagMixin && !contracts.Contains(entry.Key) &&
               MatchingContracts(entry.Key, types, marker, inherited).Contains(hookMarker) {
                missing.Add(entry.Key)
            }
        }
        missing.Sort(StringComparer.Ordinal)
        return missing
    }

    private func MatchingContracts(key string, types Dictionary[string, ProductType], contracts HashSet[string],
                                   cache Dictionary[string, HashSet[string]]) HashSet[string] {
        if cache.TryGetValue(key, out let cached) {
            return cached
        }
        let result = HashSet[string](StringComparer.Ordinal)
        if contracts.Contains(key) {
            let _ = result.Add(key)
        }
        if types.TryGetValue(key, out let type) {
            let metadata = type.Assembly.Metadata
            for handle in type.Definition.GetInterfaceImplementations() {
                let parent = TypeKey(type.Assembly, metadata.GetInterfaceImplementation(handle).Interface)
                result.UnionWith(MatchingContracts(parent, types, contracts, cache))
            }
            if !type.Definition.BaseType.IsNil {
                let parent = TypeKey(type.Assembly, type.Definition.BaseType)
                result.UnionWith(MatchingContracts(parent, types, contracts, cache))
            }
            cache.Add(key, result)
        }
        return result
    }

    private func MethodOwner(assembly ManagedAssembly, token EntityHandle) string {
        let metadata = assembly.Metadata
        let owner = switch token.Kind {
            case HandleKind.MethodDefinition: EntityHandle(metadata.GetMethodDefinition(MethodDefinitionHandle(token)).GetDeclaringType())
            case HandleKind.MemberReference: metadata.GetMemberReference(MemberReferenceHandle(token)).Parent
            default: throw InvalidOperationException("Unsupported catalog method token: ${token.Kind}.")
        }
        return TypeKey(assembly, owner)
    }

    private func RejectEscapingRegistry(stack Stack[string], count int32, slots Dictionary[string, Slot], target string) {
        for value in stack.Take(count) {
            if value == registryType || slots.ContainsKey(value) {
                throw InvalidOperationException("$value cannot escape an untraced catalog call to $target.")
            }
        }
    }

    // Deliberately interpret only the straight-line catalog and parameterless provider factories.
    // Track the actual Register receiver and argument, not incidental mentions of provider types.
    private func ReadBody(assembly ManagedAssembly, method MethodDefinition, types Dictionary[string, ProductType],
                          slots Dictionary[string, Slot], registered List[Binding], depth int32) string {
        let context = "${assembly.Name}::${assembly.Metadata.GetString(method.Name)}"
        Assert.True(depth < 8, "Unexpected catalog factory recursion in $context.")
        let body = ILDecoder.Decode(assembly, method) ?? throw InvalidOperationException("No IL in $context.")
        Assert.Empty(body.ExceptionRegions)
        let names = UninstantiatedTypeNames(assembly)
        let locals = Dictionary[int32, string]()
        let stack = Stack[string]()
        var created = false
        var built = false
        for instruction in body.Instructions {
            let op = instruction.OpCode
            if instruction.IsLocalLoad {
                stack.Push(locals[instruction.LocalOrArgIndex])
            } else if instruction.IsLocalStore {
                locals[instruction.LocalOrArgIndex] = stack.Pop()
            } else if op == ILOpCode.Nop || ((op == ILOpCode.Br || op == ILOpCode.Br_s) && instruction.BranchTarget == instruction.NextOffset) {
                continue
            } else if op == ILOpCode.Dup {
                stack.Push(stack.Peek())
            } else if op == ILOpCode.Ldfld {
                let field = names.ResolveFieldTarget(instruction.Token)
                    ?? throw InvalidOperationException("Unresolved field in $context.")
                Assert.Equal("Galaxy.Runtime.Core.SeamRegistry", field.OwnerType)
                Assert.Equal(registryType, stack.Pop())
                Assert.True(slots.ContainsKey(field.FieldName), "Unknown seam slot ${field.FieldName} in $context.")
                stack.Push(field.FieldName)
            } else if op == ILOpCode.Call || op == ILOpCode.Callvirt || op == ILOpCode.Newobj {
                let call = names.ResolveCallInfo(op, instruction.Token)
                    ?? throw InvalidOperationException("Unresolved catalog call in $context.")
                let owner = MethodOwner(assembly, instruction.Token)
                if op == ILOpCode.Newobj {
                    RejectEscapingRegistry(stack, call.PopCount, slots, call.Target.FullKey())
                    for _ in 0 ... call.PopCount {
                        let _ = stack.Pop()
                    }
                    if owner == registryType {
                        Assert.True(depth == 0 && !created, "Expected a single catalog registry in $context.")
                        created = true
                    }
                    stack.Push(owner)
                } else if call.Target.MethodName == "Register" && slots.Values.Any(slot -> slot.Wrapper == owner) {
                    let provider = stack.Pop()
                    let slot = slots[stack.Pop()]
                    Assert.Equal(slot.Wrapper, owner)
                    Assert.True(depth == 0 && !built, "Registration must be in the catalog before Build.")
                    if slot.Contract != wireContract {
                        registered.Add(Binding(slot.Contract, provider))
                    }
                } else if owner == registryType && call.Target.MethodName == "Build" {
                    Assert.Equal(registryType, stack.Pop())
                    Assert.True(depth == 0 && !built, "Expected a single Build in the catalog.")
                    built = true
                } else {
                    RejectEscapingRegistry(stack, call.PopCount, slots, call.Target.FullKey())
                    Assert.True(op == ILOpCode.Call && call.PopCount == 0 && call.PushesResult, "Unsupported catalog call ${call.Target.FullKey()} in $context.")
                    let factoryType = types[owner]
                    let factoryNames = UninstantiatedTypeNames(factoryType.Assembly)
                    let factory = Assert.Single(factoryType.Definition.GetMethods().Select(handle -> factoryType.Assembly.Metadata.GetMethodDefinition(handle))
                        .Where(candidate -> factoryType.Assembly.Metadata.GetString(candidate.Name) == call.Target.MethodName &&
                            factoryNames.FormatMethodSignature(candidate) == call.Target.Signature))
                    stack.Push(ReadBody(factoryType.Assembly, factory, types, slots, registered, depth + 1))
                }
            } else if op == ILOpCode.Ldnull || op == ILOpCode.Ldstr || instruction.Int32Constant() != nil {
                stack.Push("")
            } else if op == ILOpCode.Ret {
                Assert.True(depth != 0 || built, "The catalog must build its registry before returning.")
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
}
