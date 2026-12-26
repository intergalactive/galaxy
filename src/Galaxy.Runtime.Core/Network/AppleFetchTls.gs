package Galaxy.Runtime.Core

import System
import System.IO
import System.Net
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Security.Authentication
import System.Text
import System.Threading
import System.Threading.Tasks

internal sealed class AppleFetchTls : Stream {
    private const WouldBlock int32 = -9803
    private const ClosedGraceful int32 = -9805
    private const ClosedAbort int32 = -9806
    private const ClosedNoNotify int32 = -9816
    private const PeerProtocolVersion int32 = -9836
    private const PeerAuthCompleted int32 = -9841
    private const BreakOnServerAuth int32 = 0
    private const AllowRenegotiation int32 = 8
    private const Tls12 int32 = 8
    private enum Operation { Handshake, Read, Write }
    private let gate object = Object()
    private let transport Stream
    private let input []uint8 = [16384]uint8
    private let records AppleTlsRecordBoundary = AppleTlsRecordBoundary()
    private let output MemoryStream = MemoryStream()
    private var start int32
    private var end int32
    private var eof bool
    private let native ContextReference = ContextReference()

    private init(transport Stream) { this.transport = transport }

    private func Initialize(host string) {
        // Client stream, with server authentication handled at the peer-auth break.
        let context = native.Initialize(this)
        CheckSetup(SSLSetSessionOption(context, BreakOnServerAuth, 1))
        CheckSetup(SSLSetSessionOption(context, AllowRenegotiation, 0))
        CheckSetup(SSLSetProtocolVersionMin(context, Tls12))
        if !IPAddress.IsValid(host) {
            let name = Encoding.UTF8.GetBytes(host.TrimEnd('.'))
            CheckSetup(SSLSetPeerDomainName(context, name, nuint(name.Length)))
        }
        Callbacks.Install(context)
    }

    private async func HandshakeAsync(host string, roots FetchTrustRoots, token CancellationToken) Task {
        var authenticated = false
        while true {
            token.ThrowIfCancellationRequested()
            let status = Step(Operation.Handshake, Array.Empty[uint8](), out let _, out let outgoing)
            if outgoing.Length != 0 { await transport.WriteAsync(outgoing.AsMemory(), token).ConfigureAwait(false) }
            if status == PeerAuthCompleted && !authenticated {
                let result = SSLCopyPeerTrust(native.DangerousGetHandle(), out let trust)
                try {
                    if result != 0 || trust == IntPtr.Zero || !AppleCachedRevocation.AcceptsPeer(trust, host, roots) {
                        throw AuthenticationException("The macOS TLS peer certificate was rejected.")
                    }
                    authenticated = true
                } finally {
                    if trust != IntPtr.Zero { CFRelease(trust) }
                }
            } else if status == 0 && authenticated {
                return
            } else if status == WouldBlock {
                await ReceiveAsync(token).ConfigureAwait(false)
            } else if status == PeerProtocolVersion {
                throw TlsVersionUnsupportedException()
            } else {
                throw AuthenticationException("The macOS TLS handshake did not authenticate the peer (${status}).")
            }
        }
    }

    private async func ReceiveAsync(token CancellationToken) ValueTask {
        // When the callback returns WouldBlock it has consumed all buffered input.
        let count = await transport.ReadAsync(input.AsMemory(), token).ConfigureAwait(false)
        lock gate {
            records.Append(input.AsSpan(0, count))
            start = 0
            end = count
            eof = count == 0
        }
    }

    private func Step(operation Operation, data []uint8, out processed nuint, out outgoing []uint8) int32 {
        lock gate {
            ObjectDisposedException.ThrowIf(native.IsClosed, this)
            let context = native.DangerousGetHandle()
            processed = 0
            let status = switch operation {
                case Operation.Handshake: SSLHandshake(context)
                case Operation.Read: SSLRead(context, data, nuint(data.Length), out processed)
                default: SSLWrite(context, data, nuint(data.Length), out processed)
            }
            outgoing = output.ToArray()
            output.SetLength(0)
            return status
        }
    }

    public override async func ReadAsync(buffer Memory[uint8], cancellationToken CancellationToken = default(CancellationToken)) ValueTask[int32] {
        if buffer.IsEmpty {
            var ready bool
            lock gate {
                ObjectDisposedException.ThrowIf(native.IsClosed, this)
                ready = start != end || eof ||
                    (SSLGetBufferedReadSize(native.DangerousGetHandle(), out let buffered) == 0 && buffered != 0)
            }
            if !ready { await ReceiveAsync(cancellationToken).ConfigureAwait(false) }
            return 0
        }
        let bytes = [Math.Min(buffer.Length, 16384)]uint8
        while true {
            cancellationToken.ThrowIfCancellationRequested()
            let status = Step(Operation.Read, bytes, out let processed, out let outgoing)
            // Renegotiation is disabled. Normal application reads never send records.
            // Secure Transport can translate callback EOF to different statuses depending on the read phase.
            let transportClosed = eof && (status == ClosedAbort || status == ClosedNoNotify)
            if transportClosed && !records.AtBoundary {
                throw IOException("The macOS TLS transport ended in a partial record.")
            }
            if !transportClosed && status != 0 && status != WouldBlock && status != ClosedGraceful {
                throw IOException("macOS TLS read failed (${status}).")
            }
            if processed != 0 {
                bytes.AsMemory(0, int32(processed)).CopyTo(buffer)
                return int32(processed)
            }
            if transportClosed || status == ClosedGraceful || (status == 0 && outgoing.Length == 0) { return 0 }
            if outgoing.Length != 0 { throw IOException("Unexpected macOS TLS control record.") }
            await ReceiveAsync(cancellationToken).ConfigureAwait(false)
        }
    }

    public override async func WriteAsync(buffer ReadOnlyMemory[uint8], cancellationToken CancellationToken = default(CancellationToken)) ValueTask {
        var offset = 0
        while offset < buffer.Length {
            cancellationToken.ThrowIfCancellationRequested()
            let bytes = buffer.Slice(offset, Math.Min(16384, buffer.Length - offset)).ToArray()
            let status = Step(Operation.Write, bytes, out let processed, out let outgoing)
            if status != 0 || processed != nuint(bytes.Length) { throw IOException("macOS TLS write failed (${status}).") }
            await transport.WriteAsync(outgoing.AsMemory(), cancellationToken).ConfigureAwait(false)
            offset += bytes.Length
        }
    }

    protected override func Dispose(disposing bool) {
        if disposing {
            lock gate {
                native.Dispose()
                output.Dispose()
            }
            transport.Dispose()
        }
        base.Dispose(disposing)
    }

    public override prop CanRead bool -> true
    public override prop CanWrite bool -> true
    public override prop CanSeek bool -> false
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get { throw NotSupportedException() }
        set { throw NotSupportedException() }
    }
    public override func Flush() {}
    public override func FlushAsync(cancellationToken CancellationToken) Task -> Task.CompletedTask
    public override func Read(buffer []uint8, offset int32, count int32) int32 -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) -> throw NotSupportedException()
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func SetLength(value int64) -> throw NotSupportedException()

    private sealed class ContextReference : SafeHandle {
        private var reference GCHandle

        internal init() : base(IntPtr.Zero, true) {}

        public override prop IsInvalid bool -> handle == IntPtr.Zero

        internal func Initialize(owner AppleFetchTls) nint {
            let context = SSLCreateContext(IntPtr.Zero, 1, 0)
            if context == IntPtr.Zero { throw AuthenticationException("Could not create macOS TLS context.") }
            SetHandle(context)
            reference = GCHandle.Alloc(owner, GCHandleType.WeakTrackResurrection)
            CheckSetup(SSLSetConnection(context, GCHandle.ToIntPtr(reference)))
            return context
        }

        protected override func ReleaseHandle() bool {
            CFRelease(handle)
            if reference.IsAllocated { reference.Free() }
            return true
        }
    }

    private unsafe sealed class Callbacks {
        shared {
            internal func Install(context nint) { CheckSetup(SSLSetIOFuncs(context, nint(&Receive), nint(&Send))) }

            @UnmanagedCallersOnly(CallConvs: []Type{typeof(CallConvCdecl)})
            private func Receive(state nint, destination nint, length nint) int32 {
                try {
                    let tls = (GCHandle.FromIntPtr(state).Target as AppleFetchTls)!!
                    let requested = Marshal.ReadIntPtr(length).ToInt64()
                    let count = int32(Math.Min(requested, int64(tls.end - tls.start)))
                    if count != 0 { Marshal.Copy(tls.input, tls.start, destination, count) }
                    tls.start += count
                    let result = if int64(count) == requested { 0 }
                        else if !tls.eof { WouldBlock }
                        else if tls.records.AtBoundary { ClosedNoNotify }
                        else { ClosedAbort }
                    Marshal.WriteIntPtr(length, nint(count))
                    return result
                } catch (Exception) {
                    Marshal.WriteIntPtr(length, IntPtr.Zero)
                    return ClosedAbort
                }
            }

            @UnmanagedCallersOnly(CallConvs: []Type{typeof(CallConvCdecl)})
            private func Send(state nint, source nint, length nint) int32 {
                try {
                    let tls = (GCHandle.FromIntPtr(state).Target as AppleFetchTls)!!
                    let bytes = [Marshal.ReadIntPtr(length).ToInt32()]uint8
                    Marshal.Copy(source, bytes, 0, bytes.Length)
                    tls.output.Write(bytes, 0, bytes.Length)
                    return 0
                } catch (Exception) {
                    Marshal.WriteIntPtr(length, IntPtr.Zero)
                    return ClosedAbort
                }
            }
        }
    }

    shared {
        internal async func OpenAsync(transport Stream, host string, roots FetchTrustRoots,
                                     token CancellationToken) ValueTask[Stream] {
            let tls = AppleFetchTls(transport)
            try {
                tls.Initialize(host)
                await tls.HandshakeAsync(host, roots, token).ConfigureAwait(false)
                return tls
            } catch (Exception) {
                tls.Dispose(true)
                rethrow
            }
        }

        private func CheckSetup(status int32) {
            if status != 0 { throw AuthenticationException("Could not configure macOS TLS (${status}).") }
        }

        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLCreateContext(allocator nint, side int32, kind int32) nint;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLSetSessionOption(context nint, option int32, enabled uint8) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLSetProtocolVersionMin(context nint, version int32) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLSetPeerDomainName(context nint, name []uint8, length nuint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLSetIOFuncs(context nint, read nint, write nint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLSetConnection(context nint, connection nint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLHandshake(context nint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLCopyPeerTrust(context nint, out trust nint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLRead(context nint, @Out data []uint8, length nuint, out processed nuint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLGetBufferedReadSize(context nint, out size nuint) int32;
        @DllImport("/System/Library/Frameworks/Security.framework/Security")
        private func SSLWrite(context nint, data []uint8, length nuint, out processed nuint) int32;
        @DllImport("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        private func CFRelease(handle nint);
    }
}

internal sealed class AppleTlsRecordBoundary {
    private var headerBytes int32
    private var remaining int32

    internal prop AtBoundary bool -> headerBytes == 0 && remaining == 0

    internal func Append(bytes ReadOnlySpan[uint8]) {
        var offset = 0
        while offset < bytes.Length {
            if remaining != 0 && headerBytes == 0 {
                let count = Math.Min(remaining, bytes.Length - offset)
                remaining -= count
                offset += count
            } else {
                // The final two bytes of the five-byte header encode the payload length.
                if headerBytes == 3 { remaining = int32(bytes[offset]) << 8 }
                if headerBytes == 4 { remaining |= int32(bytes[offset]) }
                headerBytes = (headerBytes + 1) % 5
                offset++
            }
        }
    }
}
