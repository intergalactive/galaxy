package Galaxy.Tools.SettingsGen

import Galaxy.Base.Configuration
import System
import System.IO

func Main(args []string) int32 {
    if args.Length != 2 || (args[0] != "--check" && args[0] != "--update") {
        Console.Error.WriteLine("Usage: Galaxy.SettingsGen --check|--update <dir>")
        return 2
    }

    let update = args[0] == "--update"
    let directory = args[1]
    try {
        var stale = false
        if update { let _ = Directory.CreateDirectory(directory) }
        for artifact in [](string, []uint8){
            (SettingsArtifacts.SchemaFile, SettingsArtifacts.GenerateSchema()),
            (SettingsArtifacts.MetadataFile, SettingsArtifacts.GenerateMetadata())} {
            let (name, bytes) = artifact
            let path = Path.Combine(directory, name)
            if update { File.WriteAllBytes(path, bytes) }
            else if !File.Exists(path) || !bytes.AsSpan().SequenceEqual(File.ReadAllBytes(path)) {
                Console.Error.WriteLine("SETTINGS: missing or stale generated file: $path")
                stale = true
            }
        }
        return if stale { 1 } else { 0 }
    } catch (e IOException) {
        Console.Error.WriteLine(e.Message)
    } catch (e UnauthorizedAccessException) {
        Console.Error.WriteLine(e.Message)
    }
    return 1
}
