package System.Diagnostics.CodeAnalysis

import System

@AttributeUsage(AttributeTargets.All, Inherited = false)
internal class ExperimentalAttribute : Attribute {
    public prop DiagnosticId string { get; }
    public init(diagnosticId string) { DiagnosticId = diagnosticId }
}
