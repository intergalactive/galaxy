package Spike.S11.Tests

import System
import System.Collections.Generic
import System.IO
import System.Security.Cryptography
import System.Text.Json
import Xunit

internal shared class S7AotManifest {
    internal func Write(path string, commit string, rid string, executable string) {
        let publishDir = Path.GetDirectoryName(executable)!!
        let files = CollectFiles(DirectoryInfo(publishDir))
        var executableHash string? = nil
        using let output = File.Create(path)
        using let writer = Utf8JsonWriter(output)
        writer.WriteStartObject()
        writer.WriteString("commit", commit)
        writer.WriteString("rid", rid)
        writer.WriteString("form", "aot")
        writer.WriteStartArray("files")
        for file in files {
            using let stream = File.OpenRead(file)
            let hash = Convert.ToHexStringLower(SHA256.HashData(stream))
            let relative = Path.GetRelativePath(publishDir, file).Replace(Path.DirectorySeparatorChar, '/')
            writer.WriteStartObject()
            writer.WriteString("path", relative)
            writer.WriteNumber("bytes", stream.Length)
            writer.WriteString("sha256", hash)
            writer.WriteEndObject()
            if relative == Path.GetFileName(executable) {
                executableHash = hash
            }
        }
        writer.WriteEndArray()
        Assert.NotNull(executableHash)
        writer.WriteString("executableSha256", executableHash)
        writer.WriteEndObject()
    }

    private func CollectFiles(root DirectoryInfo) []string {
        RejectLink(root)
        let dirs = Stack[DirectoryInfo]()
        let files = List[string]()
        dirs.Push(root)
        while dirs.Count > 0 {
            for entry in dirs.Pop().EnumerateFileSystemInfos() {
                RejectLink(entry)
                if entry is DirectoryInfo child {
                    dirs.Push(child)
                } else {
                    files.Add(entry.FullName)
                }
            }
        }
        files.Sort(StringComparer.Ordinal)
        return files.ToArray()
    }

    private func RejectLink(entry FileSystemInfo) {
        if (entry.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None || entry.LinkTarget != nil {
            throw IOException("Symlinks and reparse points are not allowed in an S7 publish: '${entry.FullName}'.")
        }
    }
}
