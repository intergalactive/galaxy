package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Reflection.Metadata
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SendAdmissionBoundaryTests {
    private sealed class RecordingDriver : IRunDriver {
        internal let Handled List[FifoItem.Message] = List[FifoItem.Message]()

        public func RunAsync(work FifoWork, token CancellationToken) Task[DrainStep] {
            Handled.Add(Assert.IsType[FifoItem.Message](work.Item))
            return Task.FromResult[DrainStep](DrainStep.TurnCompleted())
        }
    }

    @Fact
    public async func IdleSendReachesTheDriverOnlyThroughTheQueueDrainer() Task {
        let key = RegistryKey.Issue("trace")
        let clock = ManualTimeProvider()
        let stateLock = RecursiveReadWriteLock.CreateSessionLock(clock)
        using let events = SessionEventCore(key, stateLock, clock, () -> true)
        await using let tasks = OwnedTaskScope(clock)
        using let feed = events.SubscribeBroadcast()
        let queue = SessionQueue(events, stateLock)
        let drainer = SessionQueueDrainer(queue, events, tasks, () -> true, () -> false,
            () -> "interactive", _ -> Task.CompletedTask, _ -> {})
        let driver = RecordingDriver()
        drainer.Driver.SetOrThrow(driver)
        let admission = SessionSendAdmission(key, queue, drainer, () -> true, () -> SessionMode.Interactive, clock)
        let id = await admission.SendAsync(JsonElement.Parse(
            "{\"prompt\":\"hello\",\"wait\":true}")).WaitAsync(TestWatchdog.Timeout)
        let consumed = Assert.Single(driver.Handled)
        Assert.Equal(id, consumed.MessageId)
        Assert.Equal('4', id[14])
        Assert.Equal(FifoDelivery.Idle, consumed.Delivery)
        Assert.Empty((await queue.SnapshotAsync()).Items)
        Assert.True(feed.TryRead(out let preview))
        Assert.Equal("pending_messages.modified", preview.Type)
        AssertOnlyDrainerCallsRunDriver()
    }

    private func AssertOnlyDrainerCallsRunDriver() {
        using let image = ManagedAssembly(typeof(SessionQueueDrainer).Assembly.Location)
        let resolver = UninstantiatedTypeNames(image)
        let machines = resolver.MapAsyncStateMachines(SignatureNames(image, true))
        let callers = List[string]()
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            let name = image.Metadata.GetString(method.Name)
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode is not (ILOpCode.Ldftn or ILOpCode.Ldvirtftn) { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        if call.Target.DeclaringType == "Galaxy.Runtime.Core.IRunDriver" && call.Target.MethodName == "RunAsync" {
                            let caller = if name == "MoveNext" && machines.TryGetValue(owner, out let site) {
                                "${site.TypeName}::${site.MethodName}"
                            } else { "$owner::$name" }
                            callers.Add(caller)
                        }
                    }
                }
            }
        }
        Assert.Equal("Galaxy.Runtime.Core.SessionQueueDrainer::ProcessItemAsync", Assert.Single(callers))
    }
}
