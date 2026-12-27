package Galaxy.Runtime.Core

import System

internal shared class PreRequestPipeline {
    internal func Run(observe Action[string]?) {
        observe?.Invoke("0a")
        observe?.Invoke("0b")
        observe?.Invoke("0c")
        observe?.Invoke("1")
        observe?.Invoke("2")
        observe?.Invoke("3")
        observe?.Invoke("4")
        observe?.Invoke("5")
        observe?.Invoke("6")
        observe?.Invoke("7")
        observe?.Invoke("7a")
        observe?.Invoke("8")
    }
}
