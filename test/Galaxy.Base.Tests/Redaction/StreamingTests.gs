package Galaxy.Base.Tests.Redaction

import Galaxy.Base.Redaction
import System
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
                let prefix = String('-', 8032 - i)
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
