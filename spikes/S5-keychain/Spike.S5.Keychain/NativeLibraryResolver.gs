package Galaxy.Spikes.S5.Keychain

import System
import System.Collections.Generic
import System.Reflection
import System.Runtime.InteropServices
import System.Threading

internal shared class NativeLibraryResolver {
    private let gate object = Object()
    private var registered bool = false
    private let handles Dictionary[string, nint] = Dictionary[string, nint](StringComparer.Ordinal)

    internal func RegisterHandle(libraryName string, handle nint) {
        lock gate {
            handles[libraryName] = handle
            if !registered {
                registered = true
                NativeLibrary.SetDllImportResolver(
                    typeof(NativeLibraryResolver).Assembly,
                    (name string, assembly Assembly, searchPath DllImportSearchPath?) -> Resolve(name, assembly, searchPath)
                )
            }
        }
    }

    private func Resolve(libraryName string, assembly Assembly, searchPath DllImportSearchPath?) nint {
        lock gate {
            if handles.TryGetValue(libraryName, out let handle) && handle != IntPtr.Zero {
                return handle
            }
        }
        return IntPtr.Zero
    }
}
