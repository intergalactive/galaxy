package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Prompts
import System
import System.Globalization
import System.IO
import System.Text
import System.Threading
import UglyToad.PdfPig
import UglyToad.PdfPig.DocumentLayoutAnalysis.TextExtractor
import UglyToad.PdfPig.Exceptions

internal shared class ViewPdf {
    internal const MaxBytes int32 = 100 * ViewTool.MiB
    internal const MaxNativeBytes int32 = 32 * ViewTool.MiB
    internal const MimeType string = "application/pdf"

    internal func Oversize(path string, length int64) TurnToolEffect ->
        ViewTool.Failure(InterfaceStrings.Format("S08-118", []StringSlot{
            StringSlot("path", path), StringSlot("size", LargeOutputMessage.FormatSize(length))
        }))

    internal func Read(bytes []uint8, path string, selection ViewRange?, native bool, budget int32,
                       contextFailure Func[string, TurnToolEffect?], token CancellationToken) TurnToolEffect {
        try {
            token.ThrowIfCancellationRequested()
            using let pdf = PdfDocument.Open(bytes)
            let count = pdf.NumberOfPages
            if native && selection == nil && bytes.Length <= MaxNativeBytes && count <= 100 {
                let name = Path.GetFileName(path)
                return ViewTool.Binary(InterfaceStrings.Format("S08-120", []StringSlot{
                    StringSlot("path", path), ViewTool.Number("n", count)
                }), "resource", MimeType, bytes, name)
            }
            let start = selection?.Start ?? 1
            let end = Math.Min(selection?.End ?? count, count)
            if start > count { return ViewTool.Beyond(start, count) }
            let output = StringBuilder()
            var size = 0L
            var next = 0
            var cutPage string? = nil
            var hasText = false
            var extracted = false
            for pageNumber in start ... end + 1 {
                token.ThrowIfCancellationRequested()
                if pageNumber - start == 500 {
                    next = pageNumber
                    break
                }
                let page = pdf.GetPage(pageNumber)
                let text = ContentOrderTextExtractor.GetText(page, false).Replace("\r\n", "\n").TrimEnd('\n')
                let empty = string.IsNullOrWhiteSpace(text)
                let detail = pageNumber.ToString(CultureInfo.InvariantCulture) + " of " + count.ToString(CultureInfo.InvariantCulture)
                let header = ModelVisibleTags.ViewPage(detail, empty)
                let pageSize = Encoding.UTF8.GetByteCount(header) + (if empty { 0L } else { 1L + Encoding.UTF8.GetByteCount(text) })
                let separator = if output.Length == 0 { 0L } else { 1L }
                if size + separator + pageSize > budget {
                    if extracted {
                        next = pageNumber
                    } else {
                        let shown = AppendPrefix(output, if empty { header } else { header + "\n" + text }, budget)
                        cutPage = "Page ${pageNumber.ToString(CultureInfo.InvariantCulture)} truncated after " +
                            "${shown.ToString(CultureInfo.InvariantCulture)} bytes. Use other tools to examine the rest of this page."
                        if pageNumber < end { next = pageNumber + 1 }
                        extracted = true
                        hasText = !empty
                    }
                    break
                }
                extracted = true
                size += separator + pageSize
                if separator != 0 { let _ = output.Append('\n') }
                let _ = output.Append(header)
                if !empty {
                    hasText = true
                    let _ = output.Append('\n').Append(text)
                }
            }
            let body = output.ToString()
            if let refusal = contextFailure(body) { return refusal }
            if cutPage != nil || next != 0 {
                let continuation = if next == 0 { "" }
                    else { InterfaceStrings.Format("S08-121", []StringSlot{ViewTool.Number("i", next)}) }
                let notice = if cutPage == nil { continuation }
                    else if next == 0 { cutPage } else { cutPage + " " + continuation }
                AppendNote(output, ModelVisibleTags.ViewTruncation(notice))
            }
            if extracted && !hasText { AppendNote(output, InterfaceStrings.Format("S08-122")) }
            return ViewTool.Success(output.ToString(), ViewTool.Log(path, body))
        } catch (PdfDocumentEncryptedException) {
            return ViewTool.Failure(InterfaceStrings.Format("S08-119", []StringSlot{StringSlot("path", path)}))
        } catch (OperationCanceledException) {
            rethrow
        } catch (OutOfMemoryException) {
            rethrow
        } catch (Exception) {
            return ViewTool.Failure("Cannot read PDF $path.")
        }
    }

    private func AppendPrefix(output StringBuilder, page string, budget int32) int32 {
        var bytes = 0
        var chars = 0
        for rune in page.EnumerateRunes() {
            if rune.Utf8SequenceLength > budget - bytes { break }
            bytes += rune.Utf8SequenceLength
            chars += rune.Utf16SequenceLength
        }
        let _ = output.Append(page.AsSpan(0, chars))
        return bytes
    }

    private func AppendNote(output StringBuilder, note string) {
        if output.Length != 0 { let _ = output.Append("\n\n") }
        let _ = output.Append(note)
    }
}
