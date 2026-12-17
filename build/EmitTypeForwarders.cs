using System;
using System.IO;
using System.Linq;
using Microsoft.Build.Framework;
using Microsoft.Build.Utilities;
using Mono.Cecil;
using Mono.Cecil.Cil;

public sealed class EmitTypeForwarders : Task
{
    [Required]
    public string AssemblyPath { get; set; }

    public override bool Execute()
    {
        try
        {
            using var assembly = AssemblyDefinition.ReadAssembly(AssemblyPath, new ReaderParameters
            {
                InMemory = true,
                ReadSymbols = true,
                SymbolReaderProvider = new DefaultSymbolReaderProvider(false),
            });
            var forwarders = assembly.CustomAttributes
                .Where(a => a.AttributeType.FullName == "System.Runtime.CompilerServices.TypeForwardedToAttribute")
                .ToArray();
            if (forwarders.Length == 0)
                return true;

            var module = assembly.MainModule;
            foreach (var attribute in forwarders)
            {
                var type = (TypeReference)attribute.ConstructorArguments[0].Value;
                module.ExportedTypes.Add(new ExportedType(type.Namespace, type.Name, module, type.Scope)
                {
                    Attributes = TypeAttributes.Public,
                    IsForwarder = true,
                });
                assembly.CustomAttributes.Remove(attribute);
            }

            var pdbPath = Path.ChangeExtension(AssemblyPath, ".pdb");
            var hasSidecar = module.HasSymbols && File.Exists(pdbPath);
            using var pe = new MemoryStream();
            using var pdb = hasSidecar ? new MemoryStream() : null;
            assembly.Write(pe, new WriterParameters
            {
                DeterministicMvid = true,
                Timestamp = 0,
                WriteSymbols = module.HasSymbols,
                SymbolStream = pdb,
                SymbolWriterProvider = hasSidecar
                    ? (ISymbolWriterProvider)new PortablePdbWriterProvider()
                    : new EmbeddedWriter(Path.GetFileName(AssemblyPath)),
            });
            File.WriteAllBytes(AssemblyPath, pe.ToArray());
            if (pdb != null)
                File.WriteAllBytes(pdbPath, pdb.ToArray());
            return true;
        }
        catch (Exception error)
        {
            Log.LogErrorFromException(error, showStackTrace: true);
            return false;
        }
    }

    private sealed class EmbeddedWriter : ISymbolWriterProvider
    {
        private readonly string _name;
        public EmbeddedWriter(string name) => _name = name;

        public ISymbolWriter GetSymbolWriter(ModuleDefinition module, string fileName) =>
            new EmbeddedPortablePdbWriterProvider().GetSymbolWriter(module, _name);

        public ISymbolWriter GetSymbolWriter(ModuleDefinition module, Stream symbolStream) =>
            GetSymbolWriter(module, _name);
    }
}
