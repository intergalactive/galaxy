package Galaxy.Base.Strings

import System

public shared class PromptStrings {
    public const Preamble string = "preamble"
    public const Interactive string = "interaction_mode.interactive"
    public const NonInteractive string = "interaction_mode.non_interactive"
    public const TaskInstructions string = "task_instructions"
    public const ToolInstructionsIntro string = "tool_instructions_intro"

    public func Keys() []string -> []string{Preamble, Interactive, NonInteractive, TaskInstructions, ToolInstructionsIntro}

    public func Get(key string) string -> switch key {
        case Preamble: "You are Galaxy, an AI agent that works on code."
        case Interactive: "As an interactive tool, you help users with software engineering work.\n"
        case NonInteractive: "You have no channel for communicating with the user. " +
            "Do not stop until you have completed the entire task. " +
            "Do not pause to ask questions or request confirmation. " +
            "Where details are missing, you should make reasonable assumptions and continue the work on your own.\n"
        case TaskInstructions: "Your job is to carry out the user's request."
        case ToolInstructionsIntro: "You have access to tools, and instructions for using some of those tools are provided below."
        default: throw ArgumentOutOfRangeException(nameof(key))
    }
}
