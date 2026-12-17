package Galaxy.Conformance.Dotnet

import System
import System.Collections.Generic
import System.IO
import System.Text

internal class Entry {
    internal let Created DateTimeOffset
    internal var Modified DateTimeOffset
    internal var Content ([]uint8)?

    internal init(now DateTimeOffset, content ([]uint8)?) {
        Created = now
        Modified = now
        Content = content
    }
}

// Session-local fixture backing for the provider adapter. Paths never touch
// the host filesystem. No SQLite capability is advertised.
public class MemorySessionStore {
    private let entries Dictionary[string, Entry] = Dictionary[string, Entry](StringComparer.Ordinal)
    private let clock TimeProvider

    internal init(clock TimeProvider) {
        this.clock = clock
        entries[""] = Entry(clock.GetUtcNow(), nil)
    }

    private func Key(path string) string {
        let parts = List[string]()
        for part in path.Replace('\\', '/').Split('/') {
            if part == "" || part == "." { continue }
            if part == ".." {
                if parts.Count == 0 { throw IOException("path outside session root") }
                parts.RemoveAt(parts.Count - 1)
            } else {
                parts.Add(part)
            }
        }
        return if parts.Count == 0 { "" } else { "/" + string.Join("/", parts) }
    }

    private func Parent(key string) string -> key.Substring(0, key.LastIndexOf('/'))

    private func Lookup(key string) Entry {
        if !entries.TryGetValue(key, out let entry) {
            throw FileNotFoundException("missing session path '$key'")
        }
        return entry
    }

    private func RequireDirectory(key string) {
        if Lookup(key).Content != nil { throw IOException("not a directory: '$key'") }
    }

    public func Exists(path string) bool {
        lock entries {
            return entries.ContainsKey(Key(path))
        }
    }

    public func Stat(path string) (bool, int32, DateTimeOffset, DateTimeOffset) {
        lock entries {
            let entry = Lookup(Key(path))
            return (entry.Content == nil, entry.Content?.Length ?? 0, entry.Modified, entry.Created)
        }
    }

    public func Mkdir(path string, recursive bool) {
        lock entries {
            var key = ""
            let target = Key(path)
            if !recursive && entries.ContainsKey(target) { throw IOException("path already exists") }
            for part in target.Split('/', StringSplitOptions.RemoveEmptyEntries) {
                key += "/" + part
                if entries.ContainsKey(key) {
                    RequireDirectory(key)
                } else if recursive || key == target {
                    entries.Add(key, Entry(clock.GetUtcNow(), nil))
                } else {
                    throw FileNotFoundException("missing parent directory")
                }
            }
        }
    }

    public func ReadDirWithTypes(path string) SortedDictionary[string, string] {
        lock entries {
            let key = Key(path)
            RequireDirectory(key)
            let children = SortedDictionary[string, string](StringComparer.Ordinal)
            for child, entry in entries {
                if child != "" && Parent(child) == key {
                    children[child.Substring(key.Length + 1)] = if entry.Content == nil { "directory" } else { "file" }
                }
            }
            return children
        }
    }

    public func ReadDir(path string) []string -> List[string](ReadDirWithTypes(path).Keys).ToArray()

    public func ReadFile(path string) string -> Encoding.UTF8.GetString(ReadFileBytes(path))

    public func ReadFileBytes(path string) []uint8 {
        lock entries {
            let content = Lookup(Key(path)).Content ?? throw IOException("cannot read a directory")
            return cast[[]uint8](content.Clone())
        }
    }

    public func WriteFile(path string, content string) {
        WriteFileBytes(path, Encoding.UTF8.GetBytes(content))
    }

    public func AppendFile(path string, content string) {
        lock entries {
            let before = if Exists(path) { ReadFileBytes(path) } else { Array.Empty[uint8]() }
            let bytes = List[uint8](before)
            bytes.AddRange(Encoding.UTF8.GetBytes(content))
            WriteFileBytes(path, bytes.ToArray())
        }
    }

    public func WriteFileBytes(path string, content []uint8) {
        lock entries {
            let key = Key(path)
            let copy = cast[[]uint8](content.Clone())
            if entries.TryGetValue(key, out let entry) {
                if entry.Content == nil { throw IOException("cannot write a directory") }
                entry.Content = copy
                entry.Modified = clock.GetUtcNow()
            } else {
                RequireDirectory(Parent(key))
                entries.Add(key, Entry(clock.GetUtcNow(), copy))
            }
        }
    }

    public func Rm(path string, recursive bool, force bool) {
        lock entries {
            let key = Key(path)
            if key == "" { throw IOException("cannot remove session root") }
            if force && !entries.ContainsKey(key) { return }
            let _ = Lookup(key)
            for item in List[string](entries.Keys) {
                if item.StartsWith(key + "/", StringComparison.Ordinal) {
                    if !recursive { throw IOException("directory is not empty") }
                    let _ = entries.Remove(item)
                }
            }
            let _ = entries.Remove(key)
        }
    }

    public func Rename(src string, dest string) {
        lock entries {
            let key = Key(src)
            let target = Key(dest)
            let source = Lookup(key)
            if key == target { return }
            if key == "" || target == "" || target.StartsWith(key + "/", StringComparison.Ordinal) {
                throw IOException("invalid rename")
            }
            RequireDirectory(Parent(target))
            if entries.TryGetValue(target, out let existing) {
                if (source.Content == nil) != (existing.Content == nil) { throw IOException("incompatible path types") }
                Rm(target, false, false)
            }
            for item in List[string](entries.Keys) {
                if item == key || item.StartsWith(key + "/", StringComparison.Ordinal) {
                    entries.Add(target + item.Substring(key.Length), entries[item])
                    let _ = entries.Remove(item)
                }
            }
        }
    }
}
