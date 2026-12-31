package Galaxy.Base.Processes

import System
import System.Collections.Generic

internal class MacPidListing {
    internal let Succeeded bool
    internal let Pids IReadOnlyList[int32]

    internal init(succeeded bool, pids IReadOnlyList[int32]) {
        Succeeded = succeeded
        Pids = pids
    }
}

internal class MacIdentityRead {
    internal let Identity UnixIdentity?
    internal let Gone bool

    internal init(identity UnixIdentity?, gone bool) {
        Identity = identity
        Gone = gone
    }
}

// The reserved root authorizes group signaling independently of libproc
// identity reads. A numeric per-PID signal always needs a verified start token.
internal class MacTreeTracker {
    private let root int32
    private let owner int32
    private let list Func[int32, bool, MacPidListing]
    private let read Func[int32, MacIdentityRead]
    private let known Dictionary[int32, UnixIdentity] = Dictionary[int32, UnixIdentity]()
    private let pending Dictionary[int32, HashSet[(int64, int64)?]] = Dictionary[int32, HashSet[(int64, int64)?]]()
    private let unreadableKnown HashSet[int32] = HashSet[int32]()
    private let live HashSet[int32] = HashSet[int32]()
    private let groupSurvivors HashSet[int32] = HashSet[int32]()
    private var scanUncertain bool

    internal init(root int32, owner int32, list Func[int32, bool, MacPidListing], read Func[int32, MacIdentityRead]) {
        this.root = root
        this.owner = owner
        this.list = list
        this.read = read
    }

    internal prop Live IReadOnlyCollection[int32] -> live
    internal prop Unconfirmed bool -> scanUncertain || pending.Count != 0 || unreadableKnown.Count != 0 || groupSurvivors.Count != 0

    internal func Suspects() HashSet[int32] {
        let suspects = HashSet[int32](pending.Keys)
        suspects.UnionWith(unreadableKnown)
        suspects.UnionWith(groupSurvivors)
        suspects.ExceptWith(live)
        return suspects
    }

    internal func Refresh(rootExited bool = false) {
        scanUncertain = false
        live.Clear()
        unreadableKnown.Clear()
        groupSurvivors.Clear()
        let group = list(root, true)
        if !group.Succeeded {
            scanUncertain = true
        }
        for pid in group.Pids {
            if pid == root && rootExited {
                continue
            }
            if pid != root && IsCandidate(pid) {
                groupSurvivors.Add(pid)
            }
            Observe(pid, root, true)
        }
        if rootExited {
            // waitid confirmed this reserved identity even if libproc cannot read it.
            let _ = known.Remove(root)
            let _ = pending.Remove(root)
        }

        for pid in List[int32](pending.Keys) {
            let observation = read(pid)
            if observation.Gone {
                let _ = pending.Remove(pid)
            } else if let identity = observation.Identity {
                let tokens = pending[pid]
                let current = identity.StartToken()
                if !identity.Live || (!tokens.Contains(current) && !tokens.Contains(nil)) {
                    let _ = pending.Remove(pid)
                } else {
                    // This lookup retires older incarnations and pins any unreadable sighting.
                    tokens.Clear()
                    let _ = tokens.Add(current)
                }
            }
        }

        let queue = Queue[int32]()
        for pid in List[int32](known.Keys) {
            let observation = read(pid)
            if let identity = observation.Identity {
                if known[pid].SameProcess(identity) && identity.Live {
                    ConfirmPending(pid, identity.StartToken())
                    let _ = live.Add(pid)
                    queue.Enqueue(pid)
                    continue
                }
            } else if !observation.Gone {
                let _ = unreadableKnown.Add(pid)
                continue
            }
            let _ = known.Remove(pid)
            if observation.Gone || !(observation.Identity?.Live ?? true) {
                let _ = pending.Remove(pid)
            }
        }

        let expanded = HashSet[int32]()
        for queue.Count != 0 {
            let parent = queue.Dequeue()
            if !expanded.Add(parent) {
                continue
            }
            let children = list(parent, false)
            if !children.Succeeded {
                scanUncertain = true
                continue
            }
            if !MatchesLive(parent, known[parent]) {
                scanUncertain = true
                for pid in children.Pids {
                    if IsCandidate(pid) {
                        RememberPending(pid, read(pid))
                    }
                }
                continue
            }
            for pid in children.Pids {
                Observe(pid, parent, false)
                if known.ContainsKey(pid) && !pending.ContainsKey(pid) {
                    let _ = live.Add(pid)
                    queue.Enqueue(pid)
                }
            }
        }
    }

    internal func SignalMembers(send Action[int32]) {
        for pid in TreeSignalOrder.DescendantsFirst(known.Keys, item -> known[item].Parent, root) {
            if MatchesLive(pid, known[pid]) {
                send(pid)
            }
        }
    }

    private func Observe(pid int32, groupOrParent int32, inGroup bool) {
        if !IsCandidate(pid) {
            return
        }
        let observation = read(pid)
        if let identity = observation.Identity {
            if !identity.Live {
                return
            }
            if (inGroup && identity.Group == groupOrParent) || (!inGroup && identity.Parent == groupOrParent) {
                if !inGroup && !MatchesLive(groupOrParent, known[groupOrParent]) {
                    scanUncertain = true
                    RememberPending(pid, observation)
                    return
                }
                known[pid] = identity
                ConfirmPending(pid, identity.StartToken())
                return
            }
            if known.TryGetValue(pid, out let previous) && previous.SameProcess(identity) {
                return
            }
        }
        RememberPending(pid, observation)
    }

    private func RememberPending(pid int32, observation MacIdentityRead) {
        if !observation.Gone && (observation.Identity?.Live ?? true) {
            if !pending.TryGetValue(pid, out var tokens) {
                tokens = HashSet[(int64, int64)?]()
                pending.Add(pid, tokens)
            }
            let token (int64, int64)? = if let identity = observation.Identity { identity.StartToken() } else { nil }
            let _ = tokens.Add(token)
        }
    }

    private func ConfirmPending(pid int32, token (int64, int64)) {
        if pending.TryGetValue(pid, out let tokens) {
            let _ = tokens.Remove(nil)
            let _ = tokens.Remove(token)
            if tokens.Count == 0 {
                let _ = pending.Remove(pid)
            }
        }
    }

    private func MatchesLive(pid int32, identity UnixIdentity) bool {
        if let current = read(pid).Identity {
            return current.Live && identity.SameProcess(current)
        }
        return false
    }

    private func IsCandidate(pid int32) bool -> pid > 1 && pid != owner
}
