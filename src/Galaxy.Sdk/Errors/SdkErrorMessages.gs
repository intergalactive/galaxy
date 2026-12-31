package Galaxy.Sdk

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System.Collections.Generic
import System.Globalization

internal shared class SdkErrorMessages {
    internal func RequestCancelled() string -> InterfaceStrings.Format("SX-004", 2)

    internal func RequestFailedWithoutDetails(method string) string ->
        InterfaceStrings.Format("SX-009", []StringSlot{StringSlot("method", method)})

    internal func S16012(milliseconds int32) string ->
        InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", milliseconds.ToString(CultureInfo.InvariantCulture))})

    internal func S16013() string -> InterfaceStrings.Format(StringKeys.S16_013)

    internal func AutopilotFailed() GalaxyError -> GalaxyError(InterfaceStrings.Format(StringKeys.S16_014))

    internal func S16023(problem string) string ->
        InterfaceStrings.Format(StringKeys.S16_023, []StringSlot{StringSlot("first problem", problem)})

    internal func InitializationReentry(id string) GalaxyError ->
        GalaxyError(InterfaceStrings.Format(StringKeys.S16_011, []StringSlot{StringSlot("id", id)}))

    internal func DetachReconnectRequired(id string) GalaxyError ->
        GalaxyError("Session '$id' has an unanswered detach request. Reconnect before retrying.")

    internal func DisconnectedWait(structured bool) GalaxyError ->
        GalaxyError(InterfaceStrings.Format(structured ? StringKeys.S16_016 : StringKeys.S16_015))

    internal func SessionDisconnected() string -> InterfaceStrings.Format(StringKeys.S16_027)

    internal func S16021(feature string) string ->
        InterfaceStrings.Format(StringKeys.S16_021, []StringSlot{StringSlot("feature", feature)})

    internal func S16022(fields IEnumerable[string]) string ->
        InterfaceStrings.Format(StringKeys.S16_022, []StringSlot{StringSlot("fields", string.Join(", ", fields))})

    internal func ProtocolMismatch(version string?) string {
        let min = StringSlot("min", Limits.MinimumProtocolVersion.ToString(CultureInfo.InvariantCulture))
        let max = StringSlot("max", SdkContractInfo.ProtocolVersion.ToString(CultureInfo.InvariantCulture))
        return version == nil ? InterfaceStrings.Format(StringKeys.S16_007, 1, []StringSlot{min, max}) :
            InterfaceStrings.Format(StringKeys.S16_007, []StringSlot{min, max, StringSlot("n", version)})
    }

    internal func RuntimeExited(code int32?) string ->
        InterfaceStrings.Format(StringKeys.S16_024, []StringSlot{StringSlot("n", code?.ToString(CultureInfo.InvariantCulture) ?? "unknown")})

    internal func StartupTimedOut(stdout string, stderr string) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_025) +
            (stdout.Length == 0 ? "" : "\nstdout:\n" + stdout) + (stderr.Length == 0 ? "" : "\nstderr:\n" + stderr))

    internal func ConnectTimedOut() GalaxyStartupException -> GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_026))

    internal func CannotStart(error Exception) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_032, []StringSlot{StringSlot("error", error.Message)}), error)

    internal func CannotConnect(error Exception) GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_033, []StringSlot{StringSlot("error", error.Message)}), error)

    internal func PreviousRuntimeStillOwned() GalaxyStartupException ->
        GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_034))

    internal func StartupClosed() GalaxyStartupException -> GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_008))

    internal func InitializationInterrupted() GalaxyStartupException -> GalaxyStartupException(InterfaceStrings.Format(StringKeys.S16_009))
}
