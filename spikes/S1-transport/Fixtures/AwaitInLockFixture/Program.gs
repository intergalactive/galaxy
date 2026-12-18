package AwaitInLockFixture

import System
import System.Threading.Tasks

class LockProbe {
    private let gate object = Object()

    public async func BadAwaitInsideLock() Task {
        lock gate {
            await Task.Yield()
        }
    }
}

func Main() int32 {
    LockProbe().BadAwaitInsideLock().GetAwaiter().GetResult()
    return 0
}
