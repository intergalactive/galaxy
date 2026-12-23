# ADR-0108: Environment proxy routing and Basic authentication

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The shared fetch stack previously rejected an explicitly configured proxy.
P03.68 implements environment routing and unchallenged proxy authentication
(13 §6.3–6.4; 13-U035 and 13-U036).

## Decision

- Admit a request before selecting its route. Offline and loopback requests
  never use proxies. For other requests, match `NO_PROXY` against the URL host
  and effective port without resolution. CIDR rules apply only to IP literals,
  preserving IPv4-mapped IPv6 literals while matching their IPv4 equivalents.
- Prefer the scheme's proxy variable, then the other HTTP(S) variable.
  Nonblank lowercase variables win; a missing scheme means `http://`.
  Ignore `ALL_PROXY`. `GALAXY_SYSTEM_PROXY=0` or `false` disables discovery, not
  explicit environment routes. An invalid selected proxy fails rather than
  silently sending the request direct.
- Keep the standalone startup settings bridge: named sources may fill both
  HTTP(S) proxy variables when neither is explicitly configured, and the saved
  SPN applies only when its variable is unset. Remove blank HTTP(S) entries
  before applying the bridge. Log the effective routes at debug level without
  user information.
- Keep the stock HTTP handler and its existing trust and cancellation
  configuration. Decode URL credentials, register them and their Basic token
  for redaction, and put the header only on the proxy-facing HTTP request or
  the handler-generated CONNECT request. Do not send it inside the tunnel,
  accept it from callers, or give the handler credentials for challenge retry.
  Partition pooled clients by route and authorization. Give each authenticated
  tunnel attempt its own handler so a failed CONNECT cannot leave a reusable
  proxy connection for the next attempt.
- Launch with `environment` by default; reject `ambient` before startup side
  effects. The CLI has no runtime launch path yet; its launcher uses the
  environment policy until ambient support lands.

## Consequences

The existing offline, pinned-address, TLS, and listener restrictions remain
unchanged. OS discovery, PAC, WPAD, and the 407 Negotiate/Kerberos driver are
deferred. NTLM remains unsupported.
