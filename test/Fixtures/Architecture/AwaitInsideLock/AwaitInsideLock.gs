package Fixture.Async

import System
import System.Threading.Tasks

public class AwaitInsideLockFixture {
    private let gate object = Object()

    public async func BadAwaitInsideLockAsync() Task {
        lock gate {
            await Task.Yield()
        }
    }
}
