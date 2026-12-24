package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Reflection
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading
import Xunit
import Xunit.Sdk

public class RegistrationTests {
    private let clock ManualTimeProvider = ManualTimeProvider()

    // Model expiry between the pre-lock and commit instants deterministically,
    // without scheduling a second thread or depending on real time.
    private class CommitClock : TimeProvider {
        internal var Gate object = Object()

        public override func GetUtcNow() DateTimeOffset {
            return if Monitor.IsEntered(Gate) { DateTimeOffset.UnixEpoch.AddSeconds(2) } else { DateTimeOffset.UnixEpoch }
        }
    }

    @Fact
    public func ExpiredAtCommitCannotEvictAnActiveProviderSlot() {
        let time = CommitClock()
        let filter = RedactionFilter(time)
        let field = typeof(RedactionFilter).GetField("gate", BindingFlags.Instance | BindingFlags.NonPublic)!!
        time.Gate = field.GetValue(filter)!!
        for i in 0 ... 16 {
            let _ = filter.RegisterProviderKey("host", "key-${i:D2}")
        }
        using let late = filter.RegisterProviderKey("host", "too-late", DateTimeOffset.UnixEpoch.AddSeconds(1))
        Assert.Equal("****** too-late", filter.Redact("key-00 too-late"))
    }

    @Fact
    public func StoredValuesKeepOnlyTheNewestSixteenPerItem() {
        let filter = RedactionFilter(clock)
        let owner = Object()
        filter.RegisterStoredValue(owner, "svc", "other", "other-item")
        using let provider = filter.RegisterProviderKey("svc", "provider-key")
        for i in 0 ... 17 {
            filter.RegisterStoredValue(owner, "svc", "acct", "value-${i:D2}")
        }
        Assert.Equal("value-00 ****** ****** ****** ******",
            filter.Redact("value-00 value-01 value-16 other-item provider-key"))
    }

    @Fact
    public func RepeatedStoredValuesRefreshOneSlotWithoutNewLeases() {
        let filter = RedactionFilter(clock)
        let owner = Object()
        let entries = typeof(RedactionFilter).GetField("entries", BindingFlags.Instance | BindingFlags.NonPublic)!!
        for _ in 0 ... 50 {
            filter.RegisterStoredValue(owner, "svc", "acct", "kept")
        }
        Assert.Equal(1, (entries.GetValue(filter) as System.Collections.ICollection)!!.Count)
        for i in 0 ... 15 {
            filter.RegisterStoredValue(owner, "svc", "acct", "value-${i:D2}")
        }
        filter.RegisterStoredValue(owner, "svc", "acct", "kept")
        filter.RegisterStoredValue(owner, "svc", "acct", "newest")
        Assert.Equal("****** value-00 ******", filter.Redact("kept value-00 newest"))
    }

    @Fact
    public func DuplicateProviderLeasesShareOneSlotWithIndependentLifetimes() {
        let filter = RedactionFilter(clock)
        using let first = filter.RegisterProviderKey("host", "first-key")
        for i in 0 ... 15 {
            let _ = filter.RegisterProviderKey("host", "key-${i:D2}")
        }
        using let shortLease = filter.RegisterProviderKey("host", "key-14", clock.GetUtcNow().AddSeconds(1))
        Assert.Equal("****** ******", filter.Redact("first-key key-14"))
        using let refresh = filter.RegisterProviderKey("host", "first-key")
        first.Dispose()
        clock.Advance(TimeSpan.FromSeconds(2))
        Assert.Equal("****** ****** ******", filter.Redact("first-key key-14 key-00"))
        using let next = filter.RegisterProviderKey("host", "new-key")
        Assert.Equal("****** ****** key-00", filter.Redact("first-key key-14 key-00"))
        refresh.Dispose()
        Assert.Equal("first-key", filter.Redact("first-key"))
    }

    @Fact
    public func SharedLongPrefixesDistinguishAllLeavesAndRetainSuffixMatches() {
        let filter = RedactionFilter(clock)
        let prefix = String('x', 200)
        let values = List[string]()
        for i in 0 ... 1024 {
            values.Add("$prefix-${i:D4}-end")
        }
        Assert.True(filter.AddClientValues(values))
        let misses = "$prefix-1024-end"
        Assert.Equal(misses, filter.Redact(misses))
        let redacted = filter.Redact(string.Join(" ", values))
        Assert.Equal(String('x', 1024).Replace("x", "****** ").TrimEnd(), redacted)
        using let suffix = filter.Register("023-end!")
        Assert.Equal("x******", filter.Redact("x" + values[1023] + "!"))
    }

    @Fact
    public func CanaryDecodesNonCanonicalJsonAndJsonLines() {
        let filter = RedactionFilter(clock)
        for prefix in []string{"", "{\"ok\":true}\n"} {
            for depth in []int32{0, 65} {
                let _ = Assert.Throws[XunitException](() -> RedactionCanary.AssertSink(filter, value -> {
                    let escaped = StringBuilder()
                    for c in value {
                        let _ = escaped.Append("\\u${int32(c):x4}")
                    }
                    return prefix + String('[', depth) + "\"prefix $escaped suffix\"" + String(']', depth)
                }))
            }
        }
        RedactionCanary.AssertSink(filter, value -> filter.RedactJson("{\"value\":\"${JsonEncodedText.Encode(value)}\"}"))
    }

    @Fact
    public func CanaryRecursesIntoJsonInPropertyNames() {
        let filter = RedactionFilter(clock)
        let _ = Assert.Throws[XunitException](() -> RedactionCanary.AssertSink(filter, value -> {
            let escaped = StringBuilder()
            for c in value {
                let _ = escaped.Append("\\u${int32(c):x4}")
            }
            let key = JsonEncodedText.Encode("{\"nested\":\"$escaped\"}").ToString()
            return "{\"$key\":\"safe\"}"
        }))
    }

    @Fact
    public func CanaryRejectsEmptyCapture() {
        let filter = RedactionFilter(clock)
        let _ = Assert.Throws[XunitException](() -> RedactionCanary.AssertSink(filter, _ -> ""))
    }

    @Fact
    public func FullClientQuotaCompilesAndScansControlCharacterFormsWithinBound() {
        let filter = RedactionFilter(clock)
        let values = [1024]string
        let controls = String(char(1), 8187)
        for i in 0 ... values.Length {
            values[i] = "${i:D4}<$controls"
        }
        let before = GC.GetAllocatedBytesForCurrentThread()
        Assert.True(filter.AddClientValues(values))
        Assert.False(filter.AddClientValues([]string{"not-admitted"}))
        Assert.Equal("******!not-admitted", filter.Redact(values[0] + "!not-admitted"))
        Assert.InRange(GC.GetAllocatedBytesForCurrentThread() - before, 1L, 256L * 1024L * 1024L)
        let matcher = filter.Snapshot().Client
        let worstStates = 1024 * (8192 + 10924) + 8
        var states = 0
        var bytes = 0L
        Assert.Equal(8, matcher.Shards.Length)
        for shard in matcher.Shards {
            states += shard.Index.States
            bytes += shard.Index.StateBytes
        }
        Assert.InRange(states, 19000000, worstStates)
        Assert.InRange(bytes, 190000000L, int64(worstStates) * 10L)
        let plain = String('x', 16384)
        let plainBefore = GC.GetAllocatedBytesForCurrentThread()
        let unchanged = filter.Redact(plain)
        let plainBytes = GC.GetAllocatedBytesForCurrentThread() - plainBefore
        Assert.Equal(plain, unchanged)
        Assert.InRange(plainBytes, 0L, 64L * 1024L)
        Assert.Equal("******", filter.Redact(Convert.ToBase64String(Encoding.UTF8.GetBytes(values[511]))))
        let encoded = JsonEncodedText.Encode(values[1023]).ToString()
        let relaxed = JsonEncodedText.Encode(values[1023], JavaScriptEncoder.UnsafeRelaxedJsonEscaping).ToString()
        Assert.NotEqual(encoded, relaxed)
        Assert.Equal("******", filter.Redact(relaxed))
        let twice = JsonEncodedText.Encode(encoded).ToString()
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write("!" + twice.Substring(0, 30000))
        stream.Write(twice.Substring(30000) + "!")
        Assert.InRange(stream.ClientWindowCapacity, 10924, 16384)
        stream.Complete()
        Assert.Equal("!******!", output.ToString())
        Assert.InRange(stream.ClientSteps, 1L, 32L * (twice.Length + 2))
    }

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
    public func PlainTextCombinesRawAndBase64MatchesUnderTheSameBudget() {
        let filter = RedactionFilter(clock)
        Assert.True(filter.AddClientValues([]string{"client-tail"}))
        using let suffix = filter.Register("tail")
        using let disposable = filter.Register("disposable!")
        let client64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("client-tail"))
        let rotating64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("disposable!"))
        let text = "[xclient-tail!y${rotating64}z $client64]"
        let snapshot = filter.Snapshot()
        Assert.Equal("[x******!y******z ******]", snapshot.Redact(text, MatchBudget(3), false))
        let _ = Assert.Throws[RedactionLimitException](() -> snapshot.Redact(text, MatchBudget(2), false))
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
