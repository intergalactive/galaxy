package Galaxy.Cli

import System
import System.Globalization
import System.Text.Json.Nodes

@assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Galaxy.Base.Tests")

internal shared class SessionOptionEnvironment {
    private const RetryCodesVariable string = "GALAXY_AGENT_ERROR_CODES_TO_RETRY"
    private const RetryCodesOption string = "errorCodesToRetry"

    internal func Apply(options JsonObject) {
        if options.ContainsKey(RetryCodesOption) { return }
        let configured = Environment.GetEnvironmentVariable(RetryCodesVariable)
        if string.IsNullOrWhiteSpace(configured) { return }
        let statuses = JsonArray()
        for entry in configured.Split(',') {
            if !int32.TryParse(entry.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out let status) ||
                status < 100 || status > 599 {
                throw FormatException("$RetryCodesVariable must contain comma-separated HTTP statuses.")
            }
            statuses.Add(status)
        }
        options[RetryCodesOption] = statuses
    }
}
