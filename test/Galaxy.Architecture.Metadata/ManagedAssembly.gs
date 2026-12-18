package Galaxy.Architecture.Metadata

import System
import System.Collections.Generic
import System.IO
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

// The image owns the metadata and IL; consumers must finish reading before Dispose.
public class ManagedAssembly : IDisposable {
    public let FilePath string
    public let Image PEReader
    public let Metadata MetadataReader
    public let Name string

    public init(path string) {
        FilePath = path
        using let stream = File.OpenRead(path)
        Image = PEReader(stream, PEStreamOptions.PrefetchEntireImage | PEStreamOptions.LeaveOpen)
        try {
            Metadata = Image.GetMetadataReader()
            Name = Metadata.GetString(Metadata.GetAssemblyDefinition().Name)
        } catch (Exception) {
            Image.Dispose()
            rethrow
        }
    }

    public func References() []string {
        let names = List[string]()
        for handle in Metadata.AssemblyReferences {
            names.Add(Metadata.GetString(Metadata.GetAssemblyReference(handle).Name))
        }
        names.Sort(StringComparer.Ordinal)
        return names.ToArray()
    }

    public func UserStrings() []string {
        let strings = List[string]()
        var handle = Metadata.GetNextHandle(MetadataTokens.UserStringHandle(0))
        while !handle.IsNil {
            strings.Add(Metadata.GetUserString(handle))
            handle = Metadata.GetNextHandle(handle)
        }
        return strings.ToArray()
    }

    public func AttributeName(attribute CustomAttribute) string {
        let ctor = attribute.Constructor
        if ctor.Kind == HandleKind.MethodDefinition {
            let owner = Metadata.GetMethodDefinition(MethodDefinitionHandle(ctor)).GetDeclaringType()
            return TypeName(Metadata.GetTypeDefinition(owner))
        }
        let parent = Metadata.GetMemberReference(MemberReferenceHandle(ctor)).Parent
        if parent.Kind == HandleKind.TypeDefinition {
            return TypeName(Metadata.GetTypeDefinition(TypeDefinitionHandle(parent)))
        }
        if parent.Kind == HandleKind.TypeReference {
            let reference = Metadata.GetTypeReference(TypeReferenceHandle(parent))
            return QualifiedName(Metadata.GetString(reference.Namespace), Metadata.GetString(reference.Name))
        }
        return ""
    }

    public func TypeName(definition TypeDefinition) string {
        let name = Metadata.GetString(definition.Name)
        if definition.IsNested {
            let parent = Metadata.GetTypeDefinition(definition.GetDeclaringType())
            return "${TypeName(parent)}+$name"
        }
        return QualifiedName(Metadata.GetString(definition.Namespace), name)
    }

    private func QualifiedName(ns string, name string) string {
        return if ns.Length == 0 { name } else { "$ns.$name" }
    }

    public func Dispose() -> Image.Dispose()
}
