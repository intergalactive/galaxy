package Galaxy.Runtime.Core.Providers

import System
import System.Text.Json

internal sealed class AnthropicConverter(readResponse Func[JsonElement, CanonicalCompletion]) : IProviderConverter {
    public prop SystemMessages SystemMessageKind -> SystemMessageKind.Multiple

    public func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement ->
        AnthropicRequest.Convert(canonicalRequest, options)

    public func FromWireResponse(wireResponse JsonElement) CanonicalCompletion -> readResponse(wireResponse)
}
