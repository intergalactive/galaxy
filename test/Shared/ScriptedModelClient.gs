package Galaxy.Testing.Common

import Galaxy.Base.Configuration
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal abstract class ModelStep {
    internal sealed class Chunk(value StreamingChunk) : ModelStep {
        internal let Value StreamingChunk = value
    }

    internal sealed class Delay(duration TimeSpan) : ModelStep {
        private let armed Channel[CancellationToken] = Channel.CreateUnbounded[CancellationToken]()
        internal func NextArmingAsync() ValueTask[CancellationToken] -> armed.Reader.ReadAsync()

        internal func WaitAsync(clock TimeProvider, token CancellationToken) Task {
            let pending = Task.Delay(duration, clock, token)
            let _ = armed.Writer.TryWrite(token)
            return pending
        }
    }

    internal sealed class Error(create Func[Exception]) : ModelStep {
        internal func Create() Exception -> create()
    }
}

internal data class ModelScript(Outcome AttemptOutcome, Steps IReadOnlyList[ModelStep]? = nil,
                                Continuation ContinuationState? = nil, Response ModelCompletionResult? = nil)

internal sealed class ScriptedModelClient(clock TimeProvider, scripts IEnumerable[ModelScript],
                                          markDispatched bool = true) : IModelClient {
    private let pending ConcurrentQueue[ModelScript] = ConcurrentQueue[ModelScript](scripts)
    private let dispatched ConcurrentQueue[TurnAttemptContext] = ConcurrentQueue[TurnAttemptContext]()
    internal prop Calls []TurnAttemptContext -> dispatched.ToArray()
    internal var OnDispatch Action[TurnAttemptContext]? = nil

    shared {
        internal func Config() TurnLoopConfig ->
            TurnLoopConfig(ImmutableArray[RetryStatusRange].Empty, false, true,
                RateLimitRetryPolicy(5.0, 1.0, 2.0, 180.0), ImmutableHashSet[string].Empty)
    }

    public async func AttemptAsync(context TurnAttemptContext, onChunk Func[StreamingChunk, ValueTask],
                                   httpToken CancellationToken) Task[ModelAttemptResult] {
        httpToken.ThrowIfCancellationRequested()
        if let drain = context.DrainImmediate { await drain(context, httpToken).ConfigureAwait(false) }
        OnDispatch?.Invoke(context)
        if markDispatched { context.DispatchState?.Written.MarkDispatched() }
        dispatched.Enqueue(context)
        if !pending.TryDequeue(out let script) {
            throw InvalidOperationException("The scripted model has no remaining attempt.")
        }
        if let steps = script.Steps {
            for step in steps {
                httpToken.ThrowIfCancellationRequested()
                switch step {
                    case chunk is ModelStep.Chunk { await onChunk(chunk.Value).ConfigureAwait(false) }
                    case delay is ModelStep.Delay { await delay.WaitAsync(clock, httpToken).ConfigureAwait(false) }
                    case error is ModelStep.Error { throw error.Create() }
                }
            }
        }
        return ModelAttemptResult(script.Outcome, script.Continuation ?? context.Continuation, Response: script.Response)
    }
}
