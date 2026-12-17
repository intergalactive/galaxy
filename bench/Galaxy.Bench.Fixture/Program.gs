package Galaxy.Bench.Fixture

import System
import System.Diagnostics
import System.IO
import System.Threading

func Main(args []string) {
    if args.Length == 1 && args[0] == "--helper" {
        Console.WriteLine(Environment.ProcessId)
        Thread.Sleep(TimeSpan.FromMinutes(1))
        return
    }
    // Only the cold target starts a helper. Wait for it to start before accepting a probe.
    if args.Length == 2 && args[0] == "--spawn-once" && !File.Exists(args[1]) {
        let info = ProcessStartInfo(Environment.ProcessPath!!)
        if string.Equals(Path.GetFileNameWithoutExtension(info.FileName), "dotnet", StringComparison.OrdinalIgnoreCase) {
            info.ArgumentList.Add(typeof(LoadFixture).Assembly.Location)
        }
        info.ArgumentList.Add("--helper")
        info.RedirectStandardOutput = true
        using let helper = Process.Start(info)!!
        File.WriteAllText(args[1], helper.StandardOutput.ReadLine()!!)
    }

    let prefix = Environment.GetEnvironmentVariable("ECHO_PREFIX") ?? ""
    var pages = Array.Empty[uint8]()
    Console.WriteLine("ready")
    while let frame = Console.ReadLine() {
        if frame == "quit" {
            break
        }
        if frame == "load" && pages.Length == 0 {
            pages = LoadFixture.Start()
        }
        if frame == "cwd" {
            Console.WriteLine(prefix + Directory.GetCurrentDirectory())
        } else {
            Console.WriteLine(prefix + frame)
        }
    }
    GC.KeepAlive(pages)
}

public shared class LoadFixture {
    public func Start() []uint8 {
        let pages = [64 * 1024 * 1024]uint8
        for var offset = 0; offset < pages.Length; offset += Environment.SystemPageSize {
            pages[offset] = uint8(1)
        }

        using let ready = CountdownEvent(8)
        for i in 0 ... 8 {
            let thread = Thread(() -> {
                let _ = ready.Signal()
                Thread.Sleep(Timeout.Infinite)
            })
            thread.IsBackground = true
            thread.Start()
        }
        ready.Wait()
        return pages
    }
}
