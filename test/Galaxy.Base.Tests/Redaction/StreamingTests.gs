package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Redaction
import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import Xunit

public class StreamingTests {
    @Fact
    public func EveryTwoAndThreeChunkSplitAndSingleCharactersProduceOneMarker() {
        let filter = RedactionFilter(TimeProvider.System)
        let raw = "unique-\"\\\n🌠"
        using let lease = filter.Register(raw)
        for token in []string{raw, Convert.ToBase64String(Encoding.UTF8.GetBytes(raw)),
                JsonEncodedText.Encode(raw).ToString(), "ghp_" + String('Z', 36), "Bearer opaque.value"} {
            for a in 0 ... token.Length + 1 {
                for b in a ... token.Length + 1 {
                    using let dest = StringWriter()
                    using let stream = filter.CreateStream(dest)
                    stream.Write("<" + token.Substring(0, a))
                    stream.Write(token.Substring(a, b - a))
                    stream.Write(token.Substring(b) + ">")
                    stream.Complete()
                    Assert.Equal("<******>", dest.ToString())
                }
            }
            using let output = StringWriter()
            using let writer = filter.CreateStream(output)
            for c in token {
                writer.Write(c.ToString())
            }
            writer.Flush()
            writer.Dispose()
            Assert.Equal("******", output.ToString())
        }
    }

    @Fact
    public func InternalDrainBoundariesPreserveBothLookbehindAndOverlaps() {
        let filter = RedactionFilter(TimeProvider.System)
        using let one = filter.Register("abcdef")
        using let two = filter.Register("defghi")
        using let three = filter.Register("efg")
        for token in []string{"abcdefghi", String('Q', 76) + "APIM12345Q==", "galaxyrd_" + String('a', 43)} {
            for i in 0 ... token.Length + 1 {
                let prefix = String('-', 8000 - i)
                let suffix = String('!', 512)
                using let dest = StringWriter()
                let writer = filter.CreateStream(dest)
                writer.Write(prefix + token + suffix)
                Assert.True(dest.ToString().Length > 0)
                writer.Dispose()
                Assert.Equal(prefix + "******" + suffix, dest.ToString())
                Assert.Equal("******", filter.Redact(token))
            }
        }
    }

    @Fact
    public func SasSignaturesUseSourceQueryBoundariesAcrossDrains() {
        let filter = RedactionFilter(TimeProvider.System)
        for signature in []string{"sig=", "dsas_secret="} {
            let token = signature + String('X', 43) + "="
            let suffix = String('!', 192 - token.Length)
            for prefix in []string{"", String('x', 8000), String('x', 7999) + "?"} {
                let expected = prefix + (if prefix.EndsWith("x", StringComparison.Ordinal) { token } else { "******" }) + suffix
                let input = prefix + token + suffix
                Assert.Equal(expected, filter.Redact(input))
                using let output = StringWriter()
                using let stream = filter.CreateStream(output)
                stream.Write(input)
                Assert.Equal(prefix, output.ToString())
                stream.Complete()
                Assert.Equal(expected, output.ToString())
            }
        }
    }

    @Fact
    public func AdjacentTokensAreValidatedBeyondTheDrainBoundary() {
        let filter = RedactionFilter(TimeProvider.System)
        let token = "github_pat_" + String('n', 82)
        let prefix = String('.', 7999)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(prefix + token + token + token + " end")
        stream.Complete()
        Assert.Equal(prefix + "****************** end", output.ToString())
    }

    @Fact
    public func AdjacentTokensWaitForTheTerminalBoundaryAcrossDrains() {
        let filter = RedactionFilter(TimeProvider.System)
        let token = "github_pat_" + String('n', 82)
        for prefixLength in []int32{7999, 8192 - 3 * token.Length} {
            let prefix = String('.', prefixLength)
            let chain = prefix + token + token + token
            for boundary in []string{"z", "!"} {
                using let output = StringWriter()
                using let stream = filter.CreateStream(output)
                stream.Write(chain)
                Assert.StartsWith(prefix, output.ToString())
                Assert.DoesNotContain(RedactionFilter.Marker, output.ToString())
                let suffix = boundary + String('!', 512)
                stream.Write(suffix)
                stream.Complete()
                Assert.Equal(filter.Redact(chain + suffix), output.ToString())
            }
        }
    }

    @Fact
    public func AdjacentTokensWaitForVariableArgumentEvidence() {
        let filter = RedactionFilter(TimeProvider.System)
        let token = "github_pat_" + String('n', 82)
        let prefix = String('.', 7999)
        for signature in []string{"Bearer ", "Password=", "Pwd=", "x-ghcr-signature=", "eyJhbGciOiA", "eyJhbGciOiA."} {
            let jwt = signature.StartsWith("eyJ", StringComparison.Ordinal)
            let pad = String(if jwt { 'x' } else { ' ' }, 8192 - prefix.Length - token.Length - signature.Length)
            let partial = prefix + token + signature + pad
            let reject = if signature == "Bearer " || jwt { "!" } else { ";" }
            let valid = if !jwt { "secret;" } else if signature.EndsWith(".", StringComparison.Ordinal) { ".signature!" } else { ".payload.signature!" }
            for suffix in []string{reject, valid} {
                using let output = StringWriter()
                using let stream = filter.CreateStream(output)
                stream.Write(partial)
                Assert.Equal(prefix, output.ToString())
                stream.Write(suffix + String('!', 4096))
                stream.Complete()
                let expected = filter.Redact(partial + suffix + String('!', 4096))
                if suffix == reject {
                    Assert.StartsWith(partial + reject, expected)
                } else {
                    Assert.StartsWith(prefix + "************", expected)
                }
                Assert.Equal(expected, output.ToString())
            }
        }
    }

    @Fact
    public func UnconfirmedArgumentsSealAtTheSameBoundInTextAndStreams() {
        let filter = RedactionFilter(TimeProvider.System)
        let prefix = String('.', 7999)
        let token = "github_pat_" + String('n', 82)
        for argument in []string{"Bearer " + String(' ', 8192), "eyJhbGciOiA" + String('x', 8192)} {
            using let output = StringWriter()
            using let stream = filter.CreateStream(output)
            stream.Write(prefix + token)
            stream.Write(argument)
            stream.Write("!")
            stream.Complete()
            let expected = filter.Redact(prefix + token + argument + "!")
            Assert.StartsWith(prefix + "************", expected)
            Assert.Equal(expected, output.ToString())
        }
    }

    @Fact
    public func VeryLongAmbiguousChainsSealTheSameBoundedBlockInTextAndStreams() {
        let filter = RedactionFilter(TimeProvider.System)
        let token = "github_pat_" + String('n', 82)
        let prefix = String('.', 7999)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        let raw = StringBuilder(prefix)
        stream.Write(prefix)
        for i in 0 ... 60 {
            let _ = raw.Append(token)
            stream.Write(token)
        }
        stream.Write("z!")
        stream.Complete()
        let safe = filter.Redact(raw.ToString() + "z!")
        Assert.StartsWith(prefix + RedactionFilter.Marker, safe)
        Assert.EndsWith(token + "z!", safe)
        Assert.Equal(safe, output.ToString())
    }

    @Fact
    public func OverlappingJwtSegmentsExtendTheMaskAcrossADrain() {
        let filter = RedactionFilter(TimeProvider.System)
        let token = "eyJhbGciOiA.eyJraWQiOiB.payload.signature"
        Assert.Equal("<******>", filter.Redact("<$token>"))
        for i in 0 ... token.Length + 1 {
            let prefix = String('!', 8000 - i)
            let suffix = String('!', 512)
            using let output = StringWriter()
            using let stream = filter.CreateStream(output)
            stream.Write(prefix + token + suffix)
            Assert.NotEmpty(output.ToString())
            stream.Complete()
            Assert.Equal(prefix + "******" + suffix, output.ToString())
        }
        using let continued = StringWriter()
        using let writer = filter.CreateStream(continued)
        writer.Write("eyJhbGciOiA.eyJraWQiOiB." + String('p', 16000))
        Assert.Equal("******", continued.ToString())
        writer.Write(".signature!")
        writer.Complete()
        Assert.Equal("******!", continued.ToString())
    }

    @Fact
    public func ProviderRotationsShareClientIndexAndDoNotRescanLongClientTail() {
        let filter = RedactionFilter(TimeProvider.System)
        let partial = String('x', 8190)
        Assert.True(filter.AddClientValues([]string{partial + "yz"}))
        let client = filter.Snapshot().Client
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(partial)
        for i in 0 ... 32 {
            using let lease = filter.RegisterProviderKey("host", "provider-key-$i")
            Assert.Same(client, filter.Snapshot().Client)
            stream.Write("x")
        }
        stream.Write("yz")
        stream.Complete()
        Assert.Equal(String('x', 32) + "******", output.ToString())
        Assert.Equal(32L, stream.LiteralSteps)
        Assert.InRange(stream.ClientSteps, 8192L, 2L * (8192L + 64L))
    }

    @Fact
    public func RepeatedJwtHeadersCoalesceAtEveryDrain() {
        let filter = RedactionFilter(TimeProvider.System)
        let header = "eyJhbGciOiA"
        let block = header + String('x', 8192 - header.Length)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        for i in 0 ... 32 {
            stream.Write(block)
            Assert.Equal(1, stream.ContinuationCount)
        }
        stream.Write(".payload.signature!")
        stream.Complete()
        Assert.Equal("******!", output.ToString())
    }

    @Fact
    public func DistinctPasswordQuoteStatesSurviveTheSameDrain() {
        let filter = RedactionFilter(TimeProvider.System)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write("Password='prefix Pwd=\"" + String('x', 8192))
        Assert.Equal(2, stream.ContinuationCount)
        stream.Write("' still inside\";end")
        stream.Complete()
        Assert.Equal("******;end", output.ToString())
    }

    @Fact
    public func InterleavedClientAdditionsShareShardsAndKeepOneWindow() {
        let filter = RedactionFilter(TimeProvider.System)
        let partial = String('x', 8190)
        Assert.True(filter.AddClientValues([]string{partial + "yz"}))
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(partial)
        let capacity = stream.ClientWindowCapacity
        Assert.InRange(capacity, 8192, 16384)
        for i in 1 ... 64 {
            let first = filter.Snapshot().Client.Shards[0]
            Assert.True(filter.AddClientValues([]string{"fresh-$i"}))
            let matcher = filter.Snapshot().Client
            if matcher.Shards[0].Count == first.Count {
                Assert.Same(first.Index, matcher.Shards[0].Index)
            }
            stream.Write("x")
            Assert.Equal(capacity, stream.ClientWindowCapacity)
            Assert.InRange(stream.ClientCursorCount, 1, 7)
        }
        stream.Write("yz")
        stream.Complete()
        Assert.Equal(String('x', 63) + "******", output.ToString())
        Assert.InRange(stream.ClientSteps, 8192L, 16000L)
    }

    @Fact
    public func MergedClientShardRejectsNewStartsBeforeActivationButStillMasksOlderSuffixes() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{"prefix-oldundefined", "tail!"}))
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write("prefix-old")
        Assert.True(filter.AddClientValues([]string{"prefix-oldtail!", "padding"}))
        stream.Write("tail! prefix-oldtail!")
        stream.Complete()
        Assert.Equal("prefix-old****** ******", output.ToString())
    }

    @Fact
    public func DistinctLengthClientMissesTakeLinearAutomatonSteps() {
        let filter = RedactionFilter(TimeProvider.System)
        let prefix = String('x', 160)
        let values = [1024]string
        for i in 0 ... values.Length {
            values[i] = prefix + String('y', i + 1)
        }
        Assert.True(filter.AddClientValues(values))
        let block = prefix + "!"
        let source = StringBuilder()
        while source.Length < 1024 * 1024 {
            let _ = source.Append(block)
        }
        let input = source.ToString()
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(input)
        stream.Complete()
        Assert.Equal(input, output.ToString())
        Assert.Equal(0L, stream.ClientOutputVisits)
        Assert.InRange(stream.ClientSteps, int64(input.Length), 16L * input.Length)
    }

    @Fact
    public func LongEscapedRegistrationDoesNotDelayUnrelatedOutput() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{String(char(1), 8192)}))
        let input = String('.', 8192)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(input)
        Assert.Equal(input.Substring(0, input.Length - 192), output.ToString())
        stream.Complete()
        Assert.Equal(input, output.ToString())
    }

    @Fact
    public func DecodedMatchesMapThroughSplitEscapesAndRespectActivation() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{String(char(1), 1) + "old", "tail!"}))
        let prefix = String('.', 8190)
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(prefix + "\\u")
        Assert.True(filter.AddClientValues([]string{String(char(1), 1) + "tail", "other"}))
        stream.Write("000")
        stream.Write("1tail! \\u0001old \\u0001tail!")
        stream.Complete()
        Assert.Equal(prefix + "\\u0001****** ****** ******", output.ToString())
    }

    @Fact
    public func EscapedClientMatchesCanStartAtEitherBackslashParity() {
        for secret in []string{"🌠-secret", "\\🌠-secret"} {
            let filter = RedactionFilter(TimeProvider.System)
            Assert.True(filter.AddClientValues([]string{secret}))
            let spelling = JsonEncodedText.Encode(secret).ToString()
            Assert.Contains("\\uD83C\\uDF20", spelling, StringComparison.OrdinalIgnoreCase)
            let notRecursive = "\\u005cuD83C\\uDF20-secret"
            Assert.Equal(notRecursive, filter.Redact(notRecursive))
            for lead in []string{"", "\\", "\\\\", "\\u005c"} {
                for split in []int32{1, 2, 5, 8, 11} {
                    let prefix = String('.', 8192 - split)
                    let suffix = "!end"
                    let expected = prefix + lead + "******" + suffix
                    Assert.Equal(expected, filter.Redact(prefix + lead + spelling + suffix))
                    using let output = StringWriter()
                    using let stream = filter.CreateStream(output)
                    stream.Write(prefix)
                    for c in lead + spelling {
                        stream.Write(String(c, 1))
                    }
                    Assert.StartsWith(prefix.Substring(0, prefix.Length - 192), output.ToString())
                    stream.Write(suffix)
                    stream.Complete()
                    Assert.Equal(expected, output.ToString())
                }
            }
        }
    }

    @Fact
    public func CanonicallyAlignedClientSpellingMatchesAcrossBackslashRuns() {
        let filter = RedactionFilter(TimeProvider.System)
        let secret = "\nA\\u0042/end\tB\\\\tail\r"
        Assert.True(filter.AddClientValues([]string{secret}))
        let spelling = JsonEncodedText.Encode(secret).ToString()
        let prefix = String('.', 8191)
        let suffix = "!end"
        let expected = prefix + "******" + suffix
        Assert.Equal(expected, filter.Redact(prefix + spelling + suffix))
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(prefix)
        for c in spelling {
            stream.Write(String(c, 1))
        }
        stream.Write(suffix)
        stream.Complete()
        Assert.Equal(expected, output.ToString())
    }

    @Fact
    public func OddAlignedMatchDisplacedByLaterBackslashRunIsARecordedGap() {
        let filter = RedactionFilter(TimeProvider.System)
        let body = String('p', 8192 - 12)
        Assert.True(filter.AddClientValues([]string{"\nA\\u0042/end" + body, "B/end"}))
        let prefix = String('.', 8187)
        let collision = "\\\\nA\\\\"
        let unrelated = String('.', 8192)
        let trailing = "u0042/end" + body + unrelated
        // https://github.com/intergalactive/galaxy/issues/106: the second
        // run re-anchors the alternate before the odd-aligned match finishes.
        // Only the independently matched B/end spelling is masked.
        let expected = prefix + "\\\\nA\\******" + body + unrelated
        Assert.Equal(expected, filter.Redact(prefix + collision + trailing))
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(prefix + collision)
        stream.Write(trailing)
        Assert.StartsWith(prefix + "\\\\nA\\******" + body + String('.', 1024), output.ToString())
        stream.Complete()
        Assert.Equal(expected, output.ToString())
    }

    @Fact
    public func MatchesStartingInsideUnicodeEscapesAreARecordedGap() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{"41private\n", "20private\n"}))
        // https://github.com/intergalactive/galaxy/issues/106: the decoder
        // does not restart inside the hex digits of a Unicode escape.
        for retained in []string{"\\u00", "\\uD83C\\uDF"} {
            let ending = if retained.EndsWith("DF", StringComparison.Ordinal) { "20" } else { "41" }
            let secret = ending + "private\\n"
            for split in []int32{1, 3, 5, 9} {
                let prefix = String('.', 8192 - split)
                let expected = prefix + retained + secret + "!end"
                Assert.Equal(expected, filter.Redact(prefix + retained + secret + "!end"))
                using let output = StringWriter()
                using let stream = filter.CreateStream(output)
                stream.Write(prefix)
                for c in retained + secret {
                    stream.Write(String(c, 1))
                }
                stream.Write("!end")
                stream.Complete()
                Assert.Equal(expected, output.ToString())
            }
        }
    }

    @Fact
    public func EscapeMissesTakeBoundedStepsRegardlessOfPrefixLength() {
        let escaped = StringBuilder()
        for _ in 0 ... 16384 {
            let _ = escaped.Append("\\n")
        }
        let input = escaped.ToString()
        for length in []int32{32, 8190} {
            let filter = RedactionFilter(TimeProvider.System)
            Assert.True(filter.AddClientValues([]string{"n" + String('\n', length) + "?"}))
            using let output = StringWriter()
            using let stream = filter.CreateStream(output)
            // Restarting at each interior 'n' would keep length + 1
            // histories alive and advance them on every later escape.
            stream.Write(input)
            Assert.InRange(stream.ClientSteps, int64(input.Length), 4L * input.Length)
            Assert.NotEmpty(output.ToString())
            stream.Complete()
            Assert.Equal(input, output.ToString())
        }
    }

    @Fact
    public func PendingAlternateKeepsItsActivationAcrossCompaction() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{"🌠-old"}))
        let spelling = "\\uD83C\\uDF20"
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write("\\\\uD8")
        Assert.True(filter.AddClientValues([]string{"🌠-new"}))
        stream.Write("3C\\uDF20-new \\" + spelling + "-old \\" + spelling + "-new")
        stream.Complete()
        Assert.Equal("\\" + spelling + "-new \\****** \\******", output.ToString())
    }

    @Fact
    public func MergedClientShardSkipsIneligibleSuffixGroups() {
        let filter = RedactionFilter(TimeProvider.System)
        Assert.True(filter.AddClientValues([]string{String('x', 766) + "!"}))
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        stream.Write(String('x', 383))

        let suffixes = List[string]()
        for length in 257 ... 384 {
            suffixes.Add(String('x', length))
        }
        Assert.True(filter.AddClientValues(suffixes))
        // None of the 127 new literal lengths can start after activation
        // during these 256 characters.
        let before = stream.ClientOutputVisits
        stream.Write(String('x', 256))
        Assert.InRange(stream.ClientOutputVisits - before, 1L, 5120L)

        // One suffix becomes eligible per character; the longest eligible
        // one must still win without repeatedly walking every rejected one.
        stream.Write(String('x', 127) + "?")
        stream.Complete()
        Assert.Equal(String('x', 383) + "******?", output.ToString())
        Assert.InRange(stream.ClientOutputVisits, 127L, 7680L)
    }

    @Fact
    public func AcceptedSecretsSurviveDisposalExpiryAndRotationButLaterOccurrencesDoNot() {
        for mode in 0 ... 3 {
            let clock = ManualTimeProvider()
            let filter = RedactionFilter(clock)
            using let lease = filter.RegisterProviderKey("host", "buffered-secret", clock.GetUtcNow().AddSeconds(1))
            using let output = StringWriter()
            using let writer = filter.CreateStream(output)
            writer.Write("buffered-secret buffered-")
            switch mode {
                case 0 { lease.Dispose() }
                case 1 { clock.Advance(TimeSpan.FromSeconds(2)) }
                case 2 {
                    for i in 0 ... 16 {
                        let _ = filter.RegisterProviderKey("host", "new-key-$i")
                    }
                }
            }
            writer.Write("secret buffered-secret")
            writer.Flush()
            Assert.Equal("****** ****** buffered-secret", output.ToString())
        }
    }

    @Fact
    public func OlderSnapshotsProtectLongPartialValuesAcrossMultipleDrains() {
        let filter = RedactionFilter(TimeProvider.System)
        let body = String('x', 10000)
        using let lease = filter.Register("old-$body-end")
        using let output = StringWriter()
        using let stream = filter.CreateStream(output)
        let prefix = String('.', 32760)
        stream.Write(prefix + "old-")
        lease.Dispose()
        using let next = filter.Register("other-value")
        stream.Write("$body-end other-")
        next.Dispose()
        stream.Write("value other-value")
        stream.Complete()
        Assert.Equal(prefix + "****** ****** other-value", output.ToString())
    }

    @Fact
    public func DoubledPasswordQuotesCanStraddleBothInputAndDrainBoundaries() {
        let filter = RedactionFilter(TimeProvider.System)
        for quote in []string{"\"", "'"} {
            let shortValue = "Password=${quote}before${quote}${quote}after$quote;next"
            Assert.Equal("******;next", filter.Redact(shortValue))
            let first = "Pwd=" + quote + String('a', 8186) + quote
            using let output = StringWriter()
            using let stream = filter.CreateStream(output)
            stream.Write(first)
            stream.Write(quote + "after" + quote + ";next")
            stream.Complete()
            Assert.Equal("******;next", output.ToString())
        }
    }

    @Fact
    public func NestedPasswordUsingTheSameQuoteCanExtendAcrossADrain() {
        let filter = RedactionFilter(TimeProvider.System)
        for quote in []string{"\"", "'"} {
            let outer = "Password=$quote"
            let nested = "Pwd="
            for argumentOffset in []int32{8189, 8190, 8191} {
                for nestedOffset in []int32{7984, argumentOffset - nested.Length} {
                    let first = outer + String('x', nestedOffset - outer.Length) + nested +
                        String(' ', argumentOffset - nestedOffset - nested.Length)
                    using let output = StringWriter()
                    using let stream = filter.CreateStream(output)
                    stream.Write(first)
                    for _ in 0 ... 3 {
                        stream.Write(quote)
                    }
                    Assert.Equal("******", output.ToString())
                    stream.Write("secret" + quote + ";next")
                    stream.Complete()
                    Assert.Equal("******;next", output.ToString())
                }
            }
        }
    }

    @Fact
    public func LongOpenRunsAndLongRegisteredValuesDoNotLeakAtWindowEdges() {
        let filter = RedactionFilter(TimeProvider.System)
        let longValue = "head" + String('x', 18000) + "tail"
        using let lease = filter.Register(longValue)
        let input = String('.', 50001) + longValue + "!"
        using let dest = StringWriter()
        let stream = filter.CreateStream(dest)
        for c in input {
            stream.Write(c.ToString())
        }
        stream.Complete()
        Assert.Equal(String('.', 50001) + "******!", dest.ToString())
        lease.Dispose()
        let body = String('a', 50000)
        for value in []string{"Bearer $body", "-Password \"a $body b\"", "x-ghcr-signature=$body",
                "eyJhbGciOiA.$body.end"} {
            using let output = StringWriter()
            let writer = filter.CreateStream(output)
            writer.Write("safe $value ok")
            writer.Complete()
            Assert.Equal("safe ****** ok", output.ToString())
        }
    }
}
