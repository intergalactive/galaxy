# ADR-0040: Launch-time process containment

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Evaluation requires killing the whole process tree on timeout (23 §13;
00 §7) and cleaning up whatever remains in the process group or job after
the session (23 §5.5). Unix attached shutdown sends SIGTERM to the group,
waits five seconds, then sends SIGKILL (08 §10.9). But SDKs launch their
runtimes in their **own** Unix process groups (16 §4.4 and §13), and a
driver can exit before a runtime does. Neither root exit nor EOF on any
particular pipe confirms cleanup. This is the ownership gap in
[issue #25](https://github.com/intergalactive/galaxy/issues/25).

## Decision

`Galaxy.Base.Processes.ProcessContainment` is a Tier 1 primitive
([ADR-0005](0005-layering-exposure-and-seam-registry.md)). It owns one
launch and its OS containment from before the driver starts through
cleanup. Each driver and supervisor uses an immutable `ContainmentLaunch`
snapshot of its absolute executable path, arguments, working directory, and
environment. The caller can reuse a snapshot for concurrent launches; no
launch reads a caller-owned `ProcessStartInfo`. The primitive exposes
redirected streams, the root exit code independently
of live membership, and read-only snapshots. Consumers do not signal
snapshot PIDs. A single owner serializes lifecycle calls.

| Platform | Launch and ownership | Shutdown |
| --- | --- | --- |
| Windows | Re-enter the owning executable as a dedicated launcher with handle inheritance disabled. It creates a non-inheritable Job Object with `KILL_ON_JOB_CLOSE`; `PROC_THREAD_ATTRIBUTE_JOB_LIST` binds the driver atomically at creation. Breakaway is not enabled. The native process handle supplies root exit; live members come from the job. | Close driver stdin for cooperative EOF, then `TerminateJobObject`; closing the job is the final backstop. Windows has no job-scoped equivalent of SIGTERM. A caller with a shutdown protocol can use it before termination. |
| Linux | Re-enter the owning executable as a dedicated launcher for this containment. It enables `PR_SET_CHILD_SUBREAPER` before `posix_spawn` starts the driver in a private session and process group. Its only child tree is the driver's, so it can reliably attribute and reap adopted orphans without mixing launches or consuming other child statuses. It walks `/proc/<pid>/task/*/children` from the subreaper (including the root and adopted orphans), verifies parent and start identity, and pins members with pidfds when available. | Signal safely addressable owned groups first with `pidfd_send_signal(PIDFD_SIGNAL_PROCESS_GROUP)` where available, then individual members. Retry discovery and hard kill until the tree drains; `waitpid` must report no children before success. On older or restricted kernels, use individual pidfds or identity-checked numeric signals only for direct, unreaped children, whose PIDs cannot be reused. Other descendants are picked up after adoption. A cgroup is not required. |
| macOS | The launcher also starts a private session. It reserves the root PID with `waitid(WNOWAIT)`, enumerates the initial group, and periodically snapshots descendants via `proc_listchildpids`. Tracked children can remain in the set after reparenting. | Signal the reserved original group and observed descendants whose BSD start time still matches. This is best effort: a daemonized grandchild can escape before a snapshot. Darwin offers no pidfd equivalent here; the start-time check narrows, but cannot eliminate, the race before a numeric signal to a tracked descendant outside the reserved group. |

The Linux supervisor rejects a procfs mount unless `/proc/self` resolves
to its native PID and both `NStgid` and `NSpid` in `/proc/self/status`
report only that PID. A coincidental numeric match across nested namespaces
is not sufficient. It reaps periodically while idle and latches the
root's first exit status; PID reuse cannot overwrite it. A denied pidfd
signal does not stop cleanup of other members. The fallback can use a
numeric PID only for a verified direct child the supervisor has not reaped.
A zombie thread-group leader still counts as live while other threads
remain. The supervisor uses the group thread count and retains a pinned
identity until pidfd readiness or reaping confirms whole-process exit.

On macOS, a failed lookup is not evidence that a process exited. Unresolved
sightings and unreadable tracked members block confirmation, as does a
failed or nonempty independent listing of the original group (except for
the reserved root). If a parent exits during a successful child listing,
the returned PIDs stay pending and cannot authorize signaling. A pending
start token, when readable, lets a later scan distinguish the original
sighting from PID reuse. Each incarnation has its own pending entry: retiring
an older token does not resolve a newer sighting of the same PID. A timeout
reports what is still observed or unresolved.

On Windows, only the supervisor opens inheritable driver pipe clients,
passes them via an explicit handle list, and closes its copies immediately
after creation, including on failure. The owner's endpoints are never
inheritable, so an unrelated `Process.Start` in the owner cannot inherit
them. This preserves an unmodified driver's standard handles without relying
on a process-wide lock or writing into a suspended process.
On control EOF the supervisor explicitly terminates its job and waits
within the cleanup bound for its active-process count to reach zero.
Kill-on-close remains a backstop, not confirmation.
The job's PID list is a set of candidates, not a liveness check. The
supervisor excludes a signaled root using its retained process handle. For
other PIDs it opens a process handle, verifies that the handle belongs to
the job, and checks whether it has signaled. Inaccessible candidates are
unresolved, not confirmed dead. An empty live-members snapshot is not
confirmation while job accounting still reports active processes.

The supervisor uses current-user-only control and stdio channels. It starts
the driver only after the owner acknowledges the stdio connections, so
even a driver that exits immediately cannot race connection setup. Cold
startup has a separate bounded handshake; caller cancellation may end it
earlier. Once the launch command may have reached the supervisor, a startup
failure also reports any unconfirmed cleanup. EOF on the control channel
triggers hard cleanup if the owner disconnects. The supervisor is not a
security sandbox and must remain alive; Linux also needs visible procfs
and permission to signal the tree. The dedicated supervisor uses synchronous
control I/O; in particular Windows does not need a managed ThreadPool
completion to unblock an overlapped operation on the supervisor side. A
cancelable caller controls how long it waits for an observation; cancellation
does not interrupt the wire exchange or transfer cleanup ownership. Calls
without caller cancellation retain a bounded response wait. Hard termination
has a separate bounded confirmation period. If cleanup cannot be confirmed (for example a task
stuck in the kernel), the primitive raises an error rather than declaring
success. Async disposal requests cleanup even after root exit and always
releases resources. On Windows, post-launch command errors are reported on
the control channel; the supervisor exit status reports job cleanup. If the
channel closes after the owner has observed the root's exit, the owner can
use successful job-drain confirmation instead of a final snapshot.
Native declarations use explicit layouts and no
reflection-dependent marshalling.

## Integration with the conformance runner

The [conformance runner](0013-conformance-scenario-format-and-runner.md)
routes `SupervisorArgument` to `RunSupervisorAsync` before normal startup
and supplies both immutable invocations to `StartAsync`. It starts the
stdout and stderr pumps before sending any command and keeps scenario
cancellation separate from containment termination and output draining.

## Alternatives and consequences

- `Process.Kill(entireProcessTree: true)` and a saved root PID both lose
  their ownership anchor on early exit. A single Unix group also misses
  legitimate SDK group changes.
- A subreaper in the runner itself cannot reliably distinguish simultaneous
  launches' adopted orphans. A Windows lock in the runner cannot coordinate
  ordinary native or managed launches. Per-launch isolation costs one process
  but keeps attribution, exit collection, and handle inheritance local.
- A delegated cgroup v2 would offer a stronger kernel boundary, but
  delegation is not guaranteed in CI or on developer hosts.
- The spec describes group and job cleanup but not orphan attribution,
  the availability of race-free Unix identity handles, the macOS
  observation gap, or whether Windows has a cooperative shutdown signal.
  Treat these as explicit platform limits, not as evidence of parity.
- The controlled fixture runs in the existing Base test suite and can also
  exercise Linux launch, orphan detection, cleanup, and EOF in a fully
  trimmed NativeAOT self-test. No CI jobs are added.
