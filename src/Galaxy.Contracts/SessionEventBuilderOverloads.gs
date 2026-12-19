package Galaxy.Contracts

public partial class SessionStartEventBuilder {
    public func WithContextTier(value string?) SessionStartEventBuilder -> WithContextTier(ContractWire.StringElement(value))
}

public partial class SessionResumeEventBuilder {
    public func WithContextTier(value string?) SessionResumeEventBuilder -> WithContextTier(ContractWire.StringElement(value))
}
