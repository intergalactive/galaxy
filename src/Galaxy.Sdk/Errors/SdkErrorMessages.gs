package Galaxy.Sdk

import System.Collections.Generic
import System.Globalization

internal shared class SdkErrorMessages {
    internal func S16012(milliseconds int32) string ->
        "Timeout after ${milliseconds.ToString(CultureInfo.InvariantCulture)}ms waiting for a response"

    internal func S16021(feature string) string -> "Feature '$feature' is not available on this runtime"

    internal func S16022(fields IEnumerable[string]) string ->
        "Experimental surfaces need the client option experimental: ${string.Join(", ", fields)}"
}
