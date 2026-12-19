package Fixture

import Galaxy.Sdk.Hosting

public class Runtime {
    public func StoreHostCallback(callback PromptCallback) PromptCallback -> callback
    public func Create() Client -> Client()
    public func HardcodedResult() string -> "The execution of this tool, or a previous tool was interrupted."
}
