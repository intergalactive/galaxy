package Galaxy.Runtime.Core.Providers

internal class ReasoningReplay {
    shared {
        internal func NativeEnvelope(message CanonicalMessage, destinationFamily string,
                                     sourceProviderType string?, destinationProviderType string?) ReasoningEnvelope? {
            let envelope = message.ReasoningBlocks
            return if envelope != nil && envelope.CanReplayTo(destinationFamily, sourceProviderType, destinationProviderType) {
                envelope
            } else { nil }
        }

        internal func IsMessageBound(message CanonicalMessage) bool {
            let envelope = message.ReasoningBlocks
            return message.ReasoningOpaque != nil || (envelope != nil &&
                (envelope.Provider != ReasoningFamily.OpenAiResponses || envelope.OrderedBlocks != nil))
        }
    }
}
