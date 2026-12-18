package Galaxy.Spikes.S5.Keychain

import Galaxy.Base.Time
import System
import System.IO
import System.Text
import System.Threading

internal class FakeHangKeychainBackend : IKeychainBackend {
    private let hangDurationMs int32

    public prop Name string -> "fake-hang"

    public init(hangDurationMs int32) {
        this.hangDurationMs = hangDurationMs
    }

    public func Probe() KeychainResult -> Hang("probe")
    public func Put(service string, account string, secret string) KeychainResult -> Hang("put")
    public func Get(service string, account string) KeychainResult -> Hang("get")
    public func Delete(service string, account string) KeychainResult -> Hang("delete")

    private func Hang(action string) KeychainResult {
        Console.Error.WriteLine("FAKE_HANG_ENTERED action=$action")
        Console.Error.Flush()
        Thread.Sleep(hangDurationMs)
        return KeychainResult.Unavailable("Fake hang completed after ${hangDurationMs}ms.")
    }
}

func Main(args[]string) int32 {
    var mode string? = nil
    var dataDir string? = nil
    var action string? = nil
    var service string? = nil
    var account string? = nil
    var secretArg string? = nil
    var secretBase64 string? = nil
    var secretFromStdin = false
    var fakeHang = false
    var fakeHangMs = 60000

    var i = 0
    while i < args.Length {
        let arg = args[i]
        if arg == "-h" || arg == "--help" {
            PrintUsage()
            return 0
        }
        if arg == "--mode" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--mode'.")
                return 2
            }
            mode = args[i + 1]
            i += 2
            continue
        }
        if arg == "--data-dir" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--data-dir'.")
                return 2
            }
            dataDir = args[i + 1]
            i += 2
            continue
        }
        if arg == "--action" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--action'.")
                return 2
            }
            action = args[i + 1]
            i += 2
            continue
        }
        if arg == "--service" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--service'.")
                return 2
            }
            service = args[i + 1]
            i += 2
            continue
        }
        if arg == "--account" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--account'.")
                return 2
            }
            account = args[i + 1]
            i += 2
            continue
        }
        if arg == "--secret" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--secret'.")
                return 2
            }
            secretArg = args[i + 1]
            i += 2
            continue
        }
        if arg == "--secret-base64" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--secret-base64'.")
                return 2
            }
            secretBase64 = args[i + 1]
            i += 2
            continue
        }
        if arg == "--secret-stdin" {
            secretFromStdin = true
            i += 1
            continue
        }
        if arg == "--fake-hang" {
            fakeHang = true
            i += 1
            continue
        }
        if arg == "--fake-hang-ms" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--fake-hang-ms'.")
                return 2
            }
            if !int32.TryParse(args[i + 1], out let parsed) || parsed <= 0 {
                Console.Error.WriteLine("Invalid '--fake-hang-ms' value: '${args[i + 1]}'.")
                return 2
            }
            fakeHang = true
            fakeHangMs = parsed
            i += 2
            continue
        }
        Console.Error.WriteLine("Unknown argument: '$arg'.")
        PrintUsage()
        return 2
    }

    if mode != "os-keychain" {
        Console.Error.WriteLine(
            "Unsupported or missing '--mode' ('${mode ?? "<missing>"}'). Only '--mode os-keychain' is supported (no file fallback)."
        )
        return 2
    }

    // --data-dir is accepted so callers can assert zero fallback files are ever written into it.
    let _ = dataDir

    let normalizedAction = (action ?? "probe").Trim().ToLowerInvariant()
    if normalizedAction != "probe" &&
       normalizedAction != "put" &&
       normalizedAction != "get" &&
       normalizedAction != "delete" {
        Console.Error.WriteLine("Unsupported '--action' '$normalizedAction'. Expected probe, put, get, or delete.")
        return 2
    }

    using let clockScope = RuntimeClock.CreateForProcess()
    let backend IKeychainBackend = if fakeHang {
        FakeHangKeychainBackend(fakeHangMs)
    } else {
        KeychainFactory.CreateOsBackend()
    }
    let client = KeychainClient(backend, clockScope.Clock)

    if normalizedAction == "probe" {
        let result = client.Probe()
        return EmitNonGetResult("probe", result)
    }

    if service == nil || string.IsNullOrEmpty(service) || account == nil || string.IsNullOrEmpty(account) {
        Console.Error.WriteLine("Action '$normalizedAction' requires both '--service' and '--account'.")
        return 2
    }

    if normalizedAction == "put" {
        var secret string? = nil
        try {
            secret = ResolveSecretInput(secretArg, secretBase64, secretFromStdin)
        } catch (ex FormatException) {
            Console.Error.WriteLine("Invalid '--secret-base64' value: ${ex.Message}")
            return 2
        } catch (ex DecoderFallbackException) {
            Console.Error.WriteLine("Invalid UTF-8 byte sequence in secret input: ${ex.Message}")
            return 2
        }
        if secret == nil {
            Console.Error.WriteLine("Action 'put' requires one of '--secret', '--secret-base64', or '--secret-stdin'.")
            return 2
        }
        let result = client.Put(service, account, secret)
        return EmitNonGetResult("put", result)
    }

    if normalizedAction == "get" {
        let result = client.Get(service, account)
        if result.Status == KeychainStatus.Success {
            let utf8Bytes = Encoding.UTF8.GetBytes(result.Secret ?? "")
            let stdout = Console.OpenStandardOutput()
            stdout.Write(utf8Bytes, 0, utf8Bytes.Length)
            stdout.Flush()
            return 0
        }
        return EmitFailureResult("get", result)
    }

    let deleteResult = client.Delete(service, account)
    return EmitNonGetResult("delete", deleteResult)
}

func ResolveSecretInput(secretArg string?, secretBase64 string?, secretFromStdin bool) string? {
    let strictUtf8 = UTF8Encoding(false, true)
    if let s = secretArg {
        return s
    }
    if let b64 = secretBase64 {
        let bytes = Convert.FromBase64String(b64)
        return strictUtf8.GetString(bytes)
    }
    if secretFromStdin {
        using let stdin = Console.OpenStandardInput()
        using let ms = MemoryStream()
        stdin.CopyTo(ms)
        return strictUtf8.GetString(ms.ToArray())
    }
    return nil
}

func EmitNonGetResult(action string, result KeychainResult) int32 {
    if result.Status == KeychainStatus.Success {
        let statusToken = if action == "probe" {
            "available"
        } else if action == "delete" {
            "deleted"
        } else {
            "ok"
        }
        Console.WriteLine("STATUS=$statusToken")
        return 0
    }
    return EmitFailureResult(action, result)
}

func EmitFailureResult(action string, result KeychainResult) int32 {
    let statusToken = switch result.Status {
        case KeychainStatus.Unavailable: "unavailable"
        case KeychainStatus.TimedOut: "timeout"
        case KeychainStatus.SecretTooLarge: "secret_too_large"
        case KeychainStatus.NotFound: "not_found"
        default: "error"
    }
    Console.Error.WriteLine("STATUS=$statusToken ACTION=$action CODE=${result.NativeErrorCode} MESSAGE=${result.Message}")
    return switch result.Status {
        case KeychainStatus.Unavailable: 3
        case KeychainStatus.TimedOut: 4
        case KeychainStatus.SecretTooLarge: 5
        case KeychainStatus.NotFound: 6
        default: 1
    }
}

func PrintUsage() {
    Console.Error.WriteLine(
        "Usage: Spike.S5.Keychain --mode os-keychain [--data-dir <dir>] --action <probe|put|get|delete> [--service <svc> --account <acct>] [--secret <val> | --secret-base64 <b64> | --secret-stdin] [--fake-hang] [--fake-hang-ms <ms>]"
    )
}
