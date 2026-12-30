package Galaxy.Base.Tools

import System
import System.Collections.Generic
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public data class TurnToolCall(Id string, Name string?, Input string, Custom bool, Caller string?,
                               Occurrence string?, PrecomputedFailure string? = nil, PrecomputedOrder int32? = nil)

public data class TurnToolDefinition(Name string, Source string, Definition JsonElement, OverridesBuiltin bool,
                                    Terminal bool, InputSchema JsonElement?)

public data class TurnToolBatch(Calls IReadOnlyList[TurnToolCall], Tools IReadOnlyList[TurnToolDefinition],
                               TurnId string, CallId string?, Model string?, InteractionId string?,
                               Claude bool, Flags IReadOnlyDictionary[string, bool]?, Vision bool,
                               Validate Func[TurnToolCall, JsonElement, string?]?,
                               Invoke Func[TurnToolCall, CancellationToken, Task[TurnToolEffect]],
                               Publish Func[JsonElement, JsonElement, Task])

public enum TurnToolResult { Success, Failure, Timeout, Rejected, Denied }

// Answer carries an external tool's raw result (a string or a result object) for the phase to normalize.
public data class TurnToolEffect(Text string, ResultType TurnToolResult, NewMessages JsonElement? = nil,
                                Dispatched bool = true, Answer JsonElement? = nil, SessionLog string? = nil)
public data class TurnToolInjection(CallId string, Message JsonElement)
public data class TurnToolOutcome(UserHalted bool, ResponseEmitted bool,
                                 EffectiveToolCalls IReadOnlyList[TurnToolCall], NewMessages IReadOnlyList[TurnToolInjection])

public interface ITurnToolPhase {
    func RunAsync(batch TurnToolBatch, token CancellationToken) Task[TurnToolOutcome];
}
