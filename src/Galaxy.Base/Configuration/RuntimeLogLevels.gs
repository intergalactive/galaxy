package Galaxy.Base.Configuration

public shared class RuntimeLogLevels {
    public func Parse(value string?) RuntimeLogLevel? {
        return switch value {
            case "none", "off", "silent": RuntimeLogLevel.None
            case "error": RuntimeLogLevel.Error
            case "warn", "warning": RuntimeLogLevel.Warn
            case "info", "default": RuntimeLogLevel.Info
            case "debug", "verbose": RuntimeLogLevel.Debug
            case "trace", "all": RuntimeLogLevel.Trace
            default: nil
        }
    }

    public func Resolve(flag RuntimeLogLevel?, setting string? = nil) RuntimeLogLevel ->
        flag ?? Parse(setting) ?? RuntimeLogLevel.Info

    public func Rank(level RuntimeLogLevel) int32 ->
        switch level {
            case RuntimeLogLevel.Error: 1
            case RuntimeLogLevel.Warn: 2
            case RuntimeLogLevel.Info: 3
            case RuntimeLogLevel.Debug: 4
            case RuntimeLogLevel.Trace: 5
            default: 0
        }
}
