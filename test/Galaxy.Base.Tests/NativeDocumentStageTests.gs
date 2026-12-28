package Galaxy.Base.Tests

import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class NativeDocumentStageTests {
    @Theory
    @InlineData("verified", 1, 1, 1)
    @InlineData("xref_stream", 1, 1, 1)
    @InlineData("metadata", 1, 1, 1)
    @InlineData("mislabeled", 1, 1, 0)
    @InlineData("conflicting_metadata", 0, 0, 0)
    @InlineData("missing_detector", 0, 0, 0)
    @InlineData("unsupported", 0, 0, 0)
    @InlineData("range", 0, 0, 0)
    @InlineData("denied", 0, 0, 0)
    @InlineData("intake_denied", 0, 0, 0)
    @InlineData("oversized", 0, 0, 0)
    @InlineData("nonregular", 0, 0, 0)
    @InlineData("replacement", 1, 0, 0)
    @InlineData("growth", 1, 1, 0)
    @InlineData("modified", 1, 1, 0)
    @InlineData("path_replaced", 1, 1, 0)
    @InlineData("read_failure", 1, 1, 0)
    @InlineData("name_only", 0, 0, 0)
    public async func OnlyVerifiedAuthorizedFilesAreInterned(scenario string, opens int32, reads int32, records int32) Task {
        let pdf = if scenario == "xref_stream" { NativeDocumentFixture.XrefStreamPdf() } else { NativeDocumentFixture.Pdf() }
        let path = if scenario is "metadata" or "name_only" { "/work/document.bin" } else { "/work/document&(draft).pdf" }
        let pathLine = if scenario is "metadata" or "name_only" { "* /work/document.bin" }
            else { "* /work/document&amp;&#40;draft&#41;.pdf" }
        let content = if scenario == "mislabeled" { Encoding.UTF8.GetBytes("%PDF-1.4\nmisleading header and %%EOF") }
                      else if scenario == "growth" {
                          let longer = [pdf.Length + 1]uint8
                          pdf.CopyTo(longer, 0)
                          longer
                      } else { pdf }
        let mime = switch scenario {
            case "conflicting_metadata": "image/png"
            case "metadata": "APPLICATION/PDF"
            case "missing_detector": "application/example"
            default: nil
        }
        let size = if scenario == "oversized" { 10L * 1024 * 1024 + 1 } else if scenario == "growth" { pdf.LongLength } else { content.LongLength }
        let before = DocumentFileVersion("version-1", if scenario == "nonregular" { WorkspaceEntryKind.Pipe } else {
            WorkspaceEntryKind.File
        }, size, mime)
        let files = NativeDocumentFixture(content, before,
            opened: if scenario == "replacement" { before with { Version = "replacement" } } else { nil },
            after: if scenario == "modified" { before with { Version = "changed" } } else { nil },
            afterPath: if scenario == "path_replaced" { before with { Version = "replacement" } } else { nil },
            failRead: scenario == "read_failure")
        let supported = List[string]()
        if scenario != "unsupported" { supported.Add("application/pdf") }
        if scenario == "missing_detector" { supported.Add("application/example") }
        let extra = if scenario == "range" { ",\"lineRange\":{\"start\":1,\"end\":2}" } else { "" }
        let frozen = if scenario == "intake_denied" { "$pathLine (error: access denied)" } else { pathLine }
        let attachments = JsonElement.Parse("[{\"type\":\"file\",\"path\":\"$path\",\"displayName\":\"x.pdf\",\"taggedFilesEntry\":\"$frozen\"$extra}]")
        var resolutions = 0
        let stage = NativeDocumentStage((_ string, _ CancellationToken) -> {
            resolutions++
            return ValueTask.FromResult(NativeDocumentAccess(files, AuthorizeVersion: (version DocumentFileVersion, _ CancellationToken) -> {
                Assert.Equal(before, version)
                return ValueTask.FromResult[bool?](scenario != "denied")
            }))
        })
        let assets = List[StagedAttachmentAsset]()
        let prepared = await stage.PrepareAsync(attachments, supported, asset -> {
            assets.Add(asset)
            return Task.CompletedTask
        }, CancellationToken.None)
        Assert.Equal(opens, files.Opens)
        Assert.Equal(reads, files.Reads)
        Assert.Equal(records, assets.Count)
        if scenario is "range" or "unsupported" { Assert.Equal(0, files.Inspections) }
        if scenario == "intake_denied" { Assert.Equal(0, resolutions) }
        let attachment = prepared.Attachments.GetValueOrDefault()[0]
        if records == 1 {
            let asset = Assert.Single(assets)
            Assert.Equal("resource", asset.Payload.GetProperty("type").GetString())
            Assert.Equal("application/pdf", attachment.GetProperty("mimeType").GetString())
            Assert.Equal(asset.AssetId, attachment.GetProperty("assetId").GetString())
            Assert.Equal(pdf.Length, attachment.GetProperty("byteLength").GetInt32())
            Assert.False(attachment.TryGetProperty("taggedFilesEntry", out _))
            Assert.Empty(prepared.FallbackPaths)
        } else {
            Assert.False(attachment.TryGetProperty("assetId", out _))
            Assert.Equal(if scenario is "denied" or "intake_denied" { "$pathLine (error: access denied)" } else { pathLine },
                attachment.GetProperty("taggedFilesEntry").GetString())
            if scenario == "name_only" { Assert.Empty(prepared.FallbackPaths) }
            else { Assert.Equal(path, Assert.Single(prepared.FallbackPaths)) }
        }
    }

    @Theory
    @InlineData(0, 2, 1)
    @InlineData(1, 1, 2)
    public async func ExpandedBudgetCountsEveryOccurrenceOfTheSameAsset(shortfall int32, delivered int32, opens int32) Task {
        let pdf = NativeDocumentFixture.Pdf()
        let files = NativeDocumentFixture(pdf, DocumentFileVersion("fixture", WorkspaceEntryKind.File, pdf.LongLength))
        let size = JsonEncodedText.Encode(Convert.ToBase64String(pdf)).EncodedUtf8Bytes.Length
        let stage = NativeDocumentStage((_ string, _ CancellationToken) -> ValueTask.FromResult(
            NativeDocumentAccess(files, AuthorizeVersion: (_ DocumentFileVersion, _ CancellationToken) -> ValueTask.FromResult[bool?](true))),
            maxExpandedBytes: 2L * size - shortfall)
        let file = "{\"type\":\"file\",\"path\":\"/work/document.pdf\"}"
        let other = "{\"type\":\"file\",\"path\":\"/work/other.pdf\"}"
        let attachments = JsonElement.Parse("[$file,$file,$file,$other]")
        let assets = List[StagedAttachmentAsset]()
        let prepared = await stage.PrepareAsync(attachments, List[string]([]string{"application/pdf"}), asset -> {
            assets.Add(asset)
            return Task.CompletedTask
        }, CancellationToken.None)
        let id = Assert.Single(assets).AssetId
        let rows = prepared.Attachments.GetValueOrDefault()
        for i in 0 ... 3 {
            if i < delivered { Assert.Equal(id, rows[i].GetProperty("assetId").GetString()) }
            else {
                Assert.False(rows[i].TryGetProperty("assetId", out _))
                Assert.Equal("* /work/document.pdf", rows[i].GetProperty("taggedFilesEntry").GetString())
            }
        }
        Assert.False(rows[3].TryGetProperty("assetId", out _))
        Assert.Equal("* /work/other.pdf", rows[3].GetProperty("taggedFilesEntry").GetString())
        Assert.Equal("/work/other.pdf", Assert.Single(prepared.FallbackPaths))
        Assert.Equal(opens, files.Opens)
    }

    @SkippableFact
    public async func LocalUnixSeamVerifiesTheSameVersionItOpened() Task {
        Skip.If(!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
        using let directory = TestTempDirectory("native-document")
        let path = directory.ChildPath("document.pdf")
        let pdf = NativeDocumentFixture.Pdf()
        File.WriteAllBytes(path, pdf)
        let allowed = NativeDocumentAccess(LocalWorkspaceFiles.Instance, AuthorizeVersion:
            (version DocumentFileVersion, _ CancellationToken) ->
                ValueTask.FromResult[bool?](Path.GetFileName(version.ResolvedPath) == "document.pdf" && version.ByteLength == pdf.LongLength))
        let stage = NativeDocumentStage((_ string, _ CancellationToken) -> ValueTask.FromResult(allowed))
        let attachments = JsonElement.Parse("[{\"type\":\"file\",\"path\":${JsonSerializer.Serialize(path)}}]")
        let prepared = await stage.PrepareAsync(attachments, List[string]([]string{"application/pdf"}),
            asset -> {
                Assert.Equal(Convert.ToBase64String(pdf), asset.Payload.GetProperty("data").GetString())
                return Task.CompletedTask
            }, CancellationToken.None)
        Assert.True(prepared.Attachments.GetValueOrDefault()[0].TryGetProperty("assetId", out _))
    }
}

internal sealed class NativeDocumentFixture(bytes []uint8, before DocumentFileVersion, opened DocumentFileVersion? = nil,
    after DocumentFileVersion? = nil, afterPath DocumentFileVersion? = nil, failRead bool = false) : IVersionedDocumentFiles {
    internal var Opens int32
    internal var Reads int32
    internal var Inspections int32

    public func InspectAsync(path string, token CancellationToken) ValueTask[DocumentFileVersion?] {
        Inspections++
        return ValueTask.FromResult[DocumentFileVersion?](if Inspections == 1 { before } else { afterPath ?? before })
    }

    public func OpenReadAsync(path string, expected DocumentFileVersion, token CancellationToken) ValueTask[IVersionedDocumentRead] {
        Assert.Equal(before, expected)
        Opens++
        return ValueTask.FromResult[IVersionedDocumentRead](Handle(this, opened ?? before, after ?? before))
    }

    private sealed class Handle(owner NativeDocumentFixture, opened DocumentFileVersion, after DocumentFileVersion) : IVersionedDocumentRead {
        private let input Stream = MemoryStream(owner.bytes, false)
        private var inspected bool
        public prop Content Stream {
            get {
                owner.Reads++
                if owner.failRead { throw IOException("read failed") }
                return input
            }
        }

        public func InspectAsync(token CancellationToken) ValueTask[DocumentFileVersion?] {
            let version = if inspected { after } else { opened }
            inspected = true
            return ValueTask.FromResult[DocumentFileVersion?](version)
        }

        public func Dispose() { input.Dispose() }
    }

    shared {
        internal func XrefStreamPdf() []uint8 {
            let pdf = StringBuilder("%PDF-1.5\n")
            let catalog = pdf.Length
            let _ = pdf.Append("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
            let pages = pdf.Length
            let _ = pdf.Append("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n")
            let page = pdf.Length
            let _ = pdf.Append("3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\n")
            let xref = pdf.Length
            let _ = pdf.Append("4 0\tobj\n<< /Type /XRef /Size 5 /Root 1 0 R /W [1 2 2] /Length 25 >>\nstream\n")
            let _ = pdf.Append("\0\0\0\u00ff\u00ff")
            for offset in []int32{catalog, pages, page, xref} {
                let _ = pdf.Append('\u0001').Append(char(offset >> 8)).Append(char(offset & 255)).Append("\0\0")
            }
            let _ = pdf.Append("\nendstream\nendobj\nstartxref\n").Append(xref.ToString(CultureInfo.InvariantCulture)).Append("\n%%EOF\n")
            return Encoding.Latin1.GetBytes(pdf.ToString())
        }

        internal func Pdf() []uint8 {
            let objects = []string{
                "<< /Type /Catalog /Pages 2 0 R >>",
                "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"
            }
            let pdf = StringBuilder("%PDF-1.4\n%~~~\n")
            let xref = StringBuilder("xref\n0 4\n0000000000 65535 f \n")
            for i in 0 ... objects.Length {
                let offset = pdf.Length.ToString("D10", CultureInfo.InvariantCulture)
                let _ = xref.Append("$offset 00000 n \n")
                let _ = pdf.Append("${i + 1} 0 obj\n${objects[i]}\nendobj\n")
            }
            let start = pdf.Length.ToString(CultureInfo.InvariantCulture)
            let _ = pdf.Append(xref).Append("trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n$start\n%%EOF\n")
            return Encoding.ASCII.GetBytes(pdf.ToString())
        }
    }
}
