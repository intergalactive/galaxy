package Galaxy.ProcessSupport

import System.Runtime.InteropServices

@StructLayout(LayoutKind.Sequential)
internal struct WindowsStartupInfoEx {
    public var Size uint32
    public var Reserved nint
    public var Desktop nint
    public var Title nint
    public var X uint32
    public var Y uint32
    public var Width uint32
    public var Height uint32
    public var Columns uint32
    public var Rows uint32
    public var Fill uint32
    public var Flags uint32
    public var Show uint16
    public var ReservedSize uint16
    public var Reserved2 nint
    public var Input nint
    public var Output nint
    public var Error nint
    public var Attributes nint
}

@StructLayout(LayoutKind.Sequential)
internal struct WindowsProcessInfo {
    public var Process nint
    public var Thread nint
    public var Pid uint32
    public var Tid uint32
}
