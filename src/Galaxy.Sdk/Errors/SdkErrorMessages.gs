package Galaxy.Sdk

import Galaxy.Base.Strings
import System.Collections.Generic
import System.Globalization

internal shared class SdkErrorMessages {
    internal func RequestCancelled() string -> InterfaceStrings.Format("SX-004", 2)

    internal func RequestFailedWithoutDetails(method string) string ->
        InterfaceStrings.Format("SX-009", []StringSlot{StringSlot("method", method)})

    internal func S16012(milliseconds int32) string ->
        InterfaceStrings.Format(StringKeys.S16_012, []StringSlot{StringSlot("n", milliseconds.ToString(CultureInfo.InvariantCulture))})

    internal func S16021(feature string) string ->
        InterfaceStrings.Format(StringKeys.S16_021, []StringSlot{StringSlot("feature", feature)})

    internal func S16022(fields IEnumerable[string]) string ->
        InterfaceStrings.Format(StringKeys.S16_022, []StringSlot{StringSlot("fields", string.Join(", ", fields))})
}
