package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import Xunit
import Xunit.Sdk

public class RegistrationTests {
    private let clock ManualTimeProvider = ManualTimeProvider()

    @Fact
    public func RawPaddedUtf8AndBothJsonEscapesAreOneWayAndCaseSensitive() {
        let filter = RedactionFilter(clock)
        let raw = "Aé\"\\\n<>&"
        let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(raw))
        let escaped = JsonEncodedText.Encode(raw).ToString()
        let relaxed = JsonEncodedText.Encode(raw, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).ToString()
        let input = "$raw/$encoded/$escaped/$relaxed"
        using let handle = filter.Register(raw)
        Assert.Equal("******/******/******/******", filter.Redact(input))
        Assert.Equal(raw.ToLowerInvariant(), filter.Redact(raw.ToLowerInvariant()))
        handle.Dispose()
        handle.Dispose()
        Assert.Equal(input, filter.Redact(input))
    }

    @Fact
    public func ExpiryAndDisposalAreIndependentOfOverlappingRegistrations() {
        let filter = RedactionFilter(clock)
        using let a = filter.Register("first", clock.GetUtcNow().AddSeconds(1))
        using let b = filter.RegisterProviderKey("host", "second", clock.GetUtcNow().AddSeconds(2))
        using let other = filter.Register("second")
        Assert.Equal("****** ******", filter.Redact("first second"))
        clock.Advance(TimeSpan.FromMilliseconds(1001))
        Assert.Equal("first ******", filter.Redact("first second"))
        clock.Advance(TimeSpan.FromSeconds(1))
        Assert.Equal("first ******", filter.Redact("first second"))
        other.Dispose()
        Assert.Equal("first second", filter.Redact("first second"))
        using let old = filter.RegisterProviderKey("host", "elapsed", clock.GetUtcNow())
        Assert.Equal("elapsed", filter.Redact("elapsed"))
    }

    @Fact
    public func RotationIsFifoPerProviderAndStaleHandlesCannotRemoveReplacements() {
        let filter = RedactionFilter(clock)
        using let oldest = filter.RegisterProviderKey("a", "key-a-00")
        for i in 0 ... 16 {
            let _ = filter.RegisterProviderKey("b", "key-b-${i:D2}")
            let _ = filter.RegisterProviderKey("a", "key-a-${i + 1:D2}")
        }
        Assert.Equal("key-a-00 ****** ******", filter.Redact("key-a-00 key-a-01 key-a-16"))
        for i in 0 ... 16 {
            Assert.Equal("******", filter.Redact("key-b-${i:D2}"))
        }
        using let newLease = filter.RegisterProviderKey("a", "key-a-00")
        oldest.Dispose()
        Assert.Equal("****** key-a-01", filter.Redact("key-a-00 key-a-01"))
    }

    private func RegisterForCaller(filter RedactionFilter) {
        Assert.True(filter.AddClientValues([]string{"", "caller-left", ""}))
    }

    @Fact
    public func ClientBatchIsAtomicAtByteAndProcessCaps() {
        let filter = RedactionFilter(clock)
        let max = String('é', 4096)
        Assert.False(filter.AddClientValues([]string{"not-added", max + "x"}))
        Assert.Equal("not-added $max", filter.Redact("not-added $max"))
        RegisterForCaller(filter)
        Assert.True(filter.AddClientValues([]string{max}))
        Assert.Equal("******:******", filter.Redact("caller-left:$max"))
        let batch = List[string]()
        for i in 0 ... 1021 {
            batch.Add("client-${i:D4}-item")
        }
        Assert.True(filter.AddClientValues(batch))
        Assert.False(filter.AddClientValues([]string{"reject-first", "reject-last"}))
        Assert.Equal("reject-first reject-last ******", filter.Redact("reject-first reject-last client-1020-item"))
        Assert.True(filter.AddClientValues([]string{"", "last-slot"}))
        Assert.True(filter.AddClientValues([]string{"", ""}))
        Assert.False(filter.AddClientValues([]string{"extra"}))
        Assert.Equal("****** extra", filter.Redact("last-slot extra"))

        let empty = RedactionFilter(clock)
        batch.AddRange([]string{"one", "two", "three", "four"})
        Assert.False(empty.AddClientValues(batch))
        Assert.Equal("client-0000-item four", empty.Redact("client-0000-item four"))
    }

    @Fact
    public func CanaryDetectsEachLeakWithoutPrintingItAndAlwaysDeregisters() {
        let filter = RedactionFilter(clock)
        let seen = HashSet[string]()
        for mode in 0 ... 3 {
            var captured = ""
            let failure = Assert.Throws[XunitException](() -> RedactionCanary.AssertSink(filter, value -> {
                captured = value
                return switch mode {
                    case 0: value
                    case 1: Convert.ToBase64String(Encoding.UTF8.GetBytes(value))
                    default: JsonEncodedText.Encode(value).ToString()
                }
            }))
            Assert.True(seen.Add(captured))
            Assert.DoesNotContain(captured, failure.Message, StringComparison.Ordinal)
            Assert.Equal(captured, filter.Redact(captured))
        }
        RedactionCanary.AssertSink(filter, value -> {
            let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(value))
            return filter.Redact("$value $encoded ${JsonEncodedText.Encode(value)}")
        })
    }
}
