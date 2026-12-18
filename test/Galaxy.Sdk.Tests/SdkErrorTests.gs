package Galaxy.Sdk.Tests

import Galaxy.Base.Strings
import Galaxy.Sdk
import System
import System.Linq
import System.Text.Json
import System.Threading
import Xunit

public class SdkErrorTests {
    @Fact
    public func LocalFeatureAndExperimentalErrorsUseTheExactCatalogMessages() {
        let unavailable = FeatureUnavailableException("sessionFs")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_021, []StringSlot{StringSlot("feature", "sessionFs")}), unavailable.Message)
        Assert.Equal("Feature 'sessionFs' is not available on this runtime", unavailable.Message)
        Assert.Equal("sessionFs", unavailable.Feature)

        let fields = []string{"replay", "settings"}
        let experimental = ExperimentalNotEnabledException("session.create", fields)
        fields[0] = "replaced"

        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_022, []StringSlot{StringSlot("fields", "replay, settings")}), experimental.Message)
        Assert.Equal("Experimental surfaces need the client option experimental: replay, settings", experimental.Message)
        Assert.Equal("session.create", experimental.Method)
        Assert.Equal([]string{"replay", "settings"}, experimental.Fields.ToArray())
    }

    @Theory
    @InlineData("{\"method\":\"session.create\",\"field\":\"replay\"}", "replay")
    @InlineData("{\"method\":\"session.create\"}", "")
    public func ExperimentalWireErrorMapsTheOptionalFieldToAList(json string, field string) {
        using let payload = JsonDocument.Parse(json)
        let mapped = Assert.IsType[ExperimentalNotEnabledException](RpcErrors.FromResponse(-32020, "remote text", payload.RootElement))

        Assert.Equal("session.create", mapped.Method)
        if field.Length == 0 {
            Assert.Empty(mapped.Fields)
        } else {
            Assert.Equal(field, Assert.Single(mapped.Fields))
        }
        Assert.Equal("Experimental surfaces need the client option experimental: " + field, mapped.Message)
    }

    @Theory
    @InlineData(-32602, "{\"large\":1152921504606846976}")
    @InlineData(-32020, "{\"method\":\"session.create\",\"field\":42}")
    @InlineData(-32020, "{\"method\":\"\\uD800\"}")
    @InlineData(-32020, "{\"method\":\"session.create\",\"field\":\"\\uD800\"}")
    @InlineData(-32001, "null")
    public func UnmappedWireErrorsPreserveCodeAndDataBeyondTheJsonDocumentLifetime(code int32, json string) {
        let mapped = MapGenericError(code, json)
        Assert.Equal(code, mapped.Code)
        Assert.Equal("remote error", mapped.Message)
        Assert.Equal(json, mapped.Data!!.GetRawText())
    }

    @Fact
    public func CancellationSurfacesWithoutAnSdkWrapperAndRetainsTheCallToken() {
        using let source = CancellationTokenSource()
        source.Cancel()

        let error = Assert.Throws[OperationCanceledException](() -> {
            throw RpcErrors.FromResponse(-32800, "request cancelled", cancellationToken: source.Token)
        })
        Assert.Equal(source.Token, error.CancellationToken)
        Assert.Null(error.InnerException)
    }

    @Fact
    public func DeadlineMapsToTheStandardTimeoutExceptionAndExactCatalogText() {
        let error = Assert.Throws[TimeoutException](() -> { throw RpcErrors.SendAndWaitTimeout() })
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", "60000")}), error.Message)
        Assert.Equal("Timeout after 60000ms waiting for a response", error.Message)
    }

    private func MapGenericError(code int32, json string) GalaxyRpcException {
        using let payload = JsonDocument.Parse(json)
        return Assert.IsType[GalaxyRpcException](RpcErrors.FromResponse(code, "remote error", payload.RootElement))
    }
}
