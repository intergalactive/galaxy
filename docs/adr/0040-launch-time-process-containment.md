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
cleanup. It takes an absolute executable and argument list, not a shell
command. It exposes redirected streams, the root exit code independently
of live membership, and read-only snapshots. Consumers do not signal
snapshot PIDs. A single owner serializes lifecycle calls.

| Platform | Launch and ownership | Shutdown |
| --- | --- | --- |
| Windows | A non-inheritable Job Object with `KILL_ON_JOB_CLOSE`; `PROC_THREAD_ATTRIBUTE_JOB_LIST` binds the process atomically at creation. Breakaway is not enabled. The native process handle supplies root exit; live members come from the job. | Close driver stdin for cooperative EOF, then `TerminateJobObject`; closing the job is the final backstop. Windows has no job-scoped equivalent of SIGTERM. A caller with a shutdown protocol can use it before termination. |
| Linux | Re-enter the owning executable as a dedicated launcher for this containment. It enables `PR_SET_CHILD_SUBREAPER` before `posix_spawn` starts the driver in a private session and process group. Its only child tree is the driver's, so it can reliably attribute and reap adopted orphans without mixing launches or consuming other child statuses. It walks `/proc/<pid>/task/*/children` from the subreaper (including the root and adopted orphans), verifies parent and start identity, and pins members with pidfds when available. | Signal safely addressable owned groups first with `pidfd_send_signal(PIDFD_SIGNAL_PROCESS_GROUP)` where available, then individual members. Retry discovery and hard kill until the tree drains; `waitpid` must report no children before success. On older or restricted kernels, use individual pidfds or identity-checked numeric signals only for direct, unreaped children, whose PIDs cannot be reused. Other descendants are picked up after adoption. A cgroup is not required. |
| macOS | The launcher also starts a private session. It reserves the root PID with `waitid(WNOWAIT)`, enumerates the initial group, and periodically snapshots descendants via `proc_listchildpids`. Tracked children can remain in the set after reparenting. | Signal the reserved original group and observed descendants whose BSD start time still matches. This is best effort: a daemonized grandchild can escape before a snapshot. Darwin offers no pidfd equivalent here; the start-time check narrows, but cannot eliminate, the race before a numeric signal to a tracked descendant outside the reserved group. |

The Linux supervisor rejects a procfs mount whose `/proc/self` does not
match its native PID. It reaps periodically while idle and latches the
root's first exit status; PID reuse cannot overwrite it. A denied pidfd
signal does not stop cleanup of other members. The fallback can use a
numeric PID only for a verified direct child the supervisor has not reaped.

On macOS, a failed lookup is not evidence that a process exited. Unresolved
sightings and unreadable tracked members block confirmation, as does a
failed or nonempty independent listing of the original group (except for
the reserved root). A timeout reports what is still observed or unresolved.

Windows retains non-inheritable pipe handles, making temporary inheritable
duplicates only in the serialized handle-list creation window. They close
as soon as creation returns, including on failure. As with other Win32
handle-list launchers, unrelated code in the same process must not launch
children using unrestricted handle inheritance across this window.

The Unix supervisor uses current-user-only control and stdio channels;
only the driver inherits the stdio endpoints. EOF on the control channel
triggers hard cleanup if the owner disconnects. The supervisor is not a
security sandbox and must remain alive; Linux also needs visible procfs
and permission to signal the tree. Hard termination has a separate bounded
confirmation period. If cleanup cannot be confirmed (for example a task
stuck in the kernel), the primitive raises an error rather than declaring
success. Async disposal requests cleanup even after root exit and always
releases resources. Native declarations use explicit layouts and no
reflection-dependent marshalling.

## Integration with the conformance runner

In the follow-up to [PR #21](https://github.com/intergalactive/galaxy/pull/21)
(ADR-0013), route the reserved Unix supervisor mode before normal runner
initialization and pass the runner's self-invocation as the Unix host.
Replace the driver `Process` with the containment and start independent,
continuously running stdout and stderr pumps **before** sending commands.
On normal exit, timeout, or cancellation, terminate the owned containment
even if the driver already exited, drain the pumps with a deadline, then
dispose. A drain timeout is not EOF: cancel the pumps and report incomplete
output. Keep scenario cancellation separate from cleanup. Report the
macOS limitation from `Limitation` as an advisory, without making it a
scenario failure. No runner behavior changes in this slice.

## Alternatives and consequences

- `Process.Kill(entireProcessTree: true)` and a saved root PID both lose
  their ownership anchor on early exit. A single Unix group also misses
  legitimate SDK group changes.
- A subreaper in the runner itself cannot reliably distinguish simultaneous
  launches' adopted orphans. Per-launch isolation costs one Unix process
  but keeps attribution, exit collection, and ownership local.
- A delegated cgroup v2 would offer a stronger kernel boundary, but
  delegation is not guaranteed in CI or on developer hosts.
- The spec describes group and job cleanup but not orphan attribution,
  the availability of race-free Unix identity handles, the macOS
  observation gap, or whether Windows has a cooperative shutdown signal.
  Treat these as explicit platform limits, not as evidence of parity.
- The controlled fixture runs in the existing Base test suite and can also
  exercise Linux launch, orphan detection, cleanup, and EOF in a fully
  trimmed NativeAOT self-test. No CI jobs are added.
