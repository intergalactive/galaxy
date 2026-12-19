package Galaxy.Sdk

import Microsoft.Extensions.Logging
import System

public class GalaxyClient {
    private let configuration ClientConfiguration
    private let identity ClientIdentity?
    private let clock TimeProvider
    private let recoverySupervisor IGalaxyRecoverySupervisor?

    public prop Connection RuntimeConnection -> configuration.Connection

    internal prop Configuration ClientConfiguration -> configuration
    internal prop Identity ClientIdentity? -> identity
    internal prop Clock TimeProvider -> clock
    internal prop RecoverySupervisor IGalaxyRecoverySupervisor? -> recoverySupervisor

    internal func SpawnStdio(logger ILogger? = nil) SdkStdioChild -> SdkStdioLaunch.Spawn(configuration, logger)

    public convenience init(options GalaxyClientOptions) {
        init(options, TimeProvider.System)
    }

    internal init(options GalaxyClientOptions, clock TimeProvider, recoverySupervisor IGalaxyRecoverySupervisor? = nil) {
        configuration = ClientConfiguration.Validate(options)
        identity = ClientIdentity.FromOptions(configuration.Options)
        this.clock = clock ?? throw ArgumentNullException("clock")
        this.recoverySupervisor = recoverySupervisor
    }
}
