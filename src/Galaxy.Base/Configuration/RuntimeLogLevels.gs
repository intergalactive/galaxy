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

    public func Rank(level RuntimeLogLevel) int32 {
        let rank = int32(level)
        return if rank >= 0 && rank <= int32(RuntimeLogLevel.Trace) { rank } else { 0 }
    }
}
