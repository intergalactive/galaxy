package Galaxy.Base.Configuration

internal interface IRedactionEnvironmentSink {
    func RegisterSecretValue(value string);
}

internal shared class OperationalKnobEnvironment {
    internal func TryRegisterRedactionSink(sink IRedactionEnvironmentSink) bool -> false
}

internal shared class RedactionRegistrationProbe {
    internal func Install(sink IRedactionEnvironmentSink) bool -> OperationalKnobEnvironment.TryRegisterRedactionSink(sink)
}
