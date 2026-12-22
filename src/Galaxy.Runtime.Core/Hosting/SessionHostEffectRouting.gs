package Galaxy.Runtime.Core.Hosting

import Galaxy.Runtime.Core
import System
import System.Collections.Frozen
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks

internal enum SessionHostEffectDomain { Lifecycle, SessionFs, Mcp, Model, Content, Extensions, Transport }
internal enum ShellPromptPhase { None, Request, Dismissal }

internal abstract class SessionHostEffectRoute {
    internal let Domain SessionHostEffectDomain
    internal init(domain SessionHostEffectDomain) { Domain = domain }
}

internal sealed class FallThroughEffect : SessionHostEffectRoute {
    internal init(domain SessionHostEffectDomain) : base(domain) {}
}

internal sealed class ForwardEffect : SessionHostEffectRoute {
    internal let Capability string
    internal let Method string
    internal let ShellPrompt ShellPromptPhase

    internal init(domain SessionHostEffectDomain, capability string, method string,
                  shellPrompt ShellPromptPhase = ShellPromptPhase.None) : base(domain) {
        Capability = capability
        Method = method
        ShellPrompt = shellPrompt
    }
}

internal abstract class NativeEffect : SessionHostEffectRoute {
    internal init(domain SessionHostEffectDomain) : base(domain) {}
    internal open func InvokeAsync(session SessionScope, request SessionHostEffectRequest,
                                   token CancellationToken) Task[CallbackReply];
}

internal sealed class SessionHostEffectRouting {
    shared {
        internal let Standalone SessionHostEffectRouting = Build()

        private func Build() SessionHostEffectRouting {
            let entries = Dictionary[string, SessionHostEffectRoute](StringComparer.Ordinal)
            AddFallThrough(entries, SessionHostEffectDomain.Lifecycle, LifecycleEffects.Names)
            entries.Add("emit_event", EmitEventEffect())
            AddFallThrough(entries, SessionHostEffectDomain.SessionFs, SessionFsEffects.Names)
            AddFallThrough(entries, SessionHostEffectDomain.Mcp, McpEffects.Names)
            AddFallThrough(entries, SessionHostEffectDomain.Model, ModelEffects.Names)
            AddFallThrough(entries, SessionHostEffectDomain.Content, ContentEffects.Names)
            AddFallThrough(entries, SessionHostEffectDomain.Extensions, ExtensionsEffects.Names)
            AddFallThrough(entries, SessionHostEffectDomain.Transport, TransportEffects.Names)
            return SessionHostEffectRouting(entries)
        }

        private func AddFallThrough(entries Dictionary[string, SessionHostEffectRoute],
                                    domain SessionHostEffectDomain, names []string) {
            let route = FallThroughEffect(domain)
            for name in names { entries.Add(name, route) }
        }
    }

    private let routes FrozenDictionary[string, SessionHostEffectRoute]

    private init(entries Dictionary[string, SessionHostEffectRoute]) {
        routes = FrozenDictionary.ToFrozenDictionary[string, SessionHostEffectRoute](entries, StringComparer.Ordinal)
    }

    internal prop Count int32 -> routes.Count

    internal func Find(name string) SessionHostEffectRoute? ->
        routes.TryGetValue(name, out let route) ? route : nil

    internal func WithForward(name string, capability string, method string) SessionHostEffectRouting {
        if name is "shell_authentication_request" or "shell_authentication_cancel" {
            throw ArgumentException("Shell authentication requires paired forwarding routes.", nameof(name))
        }
        let current = Find(name) ?? throw ArgumentException("Unknown session host effect.", nameof(name))
        let entries = Dictionary[string, SessionHostEffectRoute](routes, StringComparer.Ordinal)
        entries[name] = ForwardEffect(current.Domain, capability, method)
        return SessionHostEffectRouting(entries)
    }

    internal func WithShellAuthentication() SessionHostEffectRouting {
        let entries = Dictionary[string, SessionHostEffectRoute](routes, StringComparer.Ordinal)
        let domain = SessionHostEffectDomain.Transport
        let capability = "shell-authentication"
        entries["shell_authentication_request"] = ForwardEffect(domain, capability, "shellAuthentication.request",
            ShellPromptPhase.Request)
        entries["shell_authentication_cancel"] = ForwardEffect(domain, capability, "shellAuthentication.cancel",
            ShellPromptPhase.Dismissal)
        return SessionHostEffectRouting(entries)
    }
}
