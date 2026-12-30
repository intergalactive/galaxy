package Galaxy.Base.Replay

import System

// Runtime-only bookkeeping on canonical history messages. The model-visible projection strips these
// fields and replay matching ignores them, so both read this one list.
internal shared class RuntimeMessageFields {
    internal let Names []string = []string{"apiCallId", "outputTokens", "truncatorLatestUserPrompt", "synthetic",
        "galaxyInterruptedSeparator"}

    internal func Contains(name string) bool -> Array.IndexOf(Names, name) >= 0
}
