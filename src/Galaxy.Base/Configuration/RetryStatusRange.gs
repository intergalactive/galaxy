package Galaxy.Base.Configuration

import Galaxy.Base.Protocol
import System
import System.Collections.Immutable
import System.Globalization
import System.Text
import System.Text.Json

internal data struct RetryStatusRange(First int32, Last int32) {
    internal func Contains(status int32) bool -> First <= status && status <= Last

    shared {
        internal const OptionName string = "errorCodesToRetry"
        internal const SettingPath string = "service.agent.retryPolicy.errorCodesToRetry"
        internal const Minimum int32 = 100
        internal const Maximum int32 = 599

        internal func Parse(value JsonElement) (ImmutableArray[RetryStatusRange], string?) {
            if value.ValueKind != JsonValueKind.Array {
                return (default(ImmutableArray[RetryStatusRange]), "$OptionName must be an array.")
            }
            let ranges = ImmutableArray.CreateBuilder[RetryStatusRange](value.GetArrayLength())
            for entry in value.EnumerateArray() {
                let statuses = Read(entry)
                if statuses == nil {
                    return (default(ImmutableArray[RetryStatusRange]),
                        "$OptionName[${ranges.Count}] must be an HTTP status or an ascending HTTP status range.")
                }
                ranges.Add(statuses.Value)
            }
            return (ranges.MoveToImmutable(), nil)
        }

        private func Read(value JsonElement) RetryStatusRange? {
            if value.ValueKind != JsonValueKind.Array {
                let status = ReadStatus(value)
                return if status != nil { RetryStatusRange(status.Value, status.Value) } else { nil }
            }
            let count = value.GetArrayLength()
            if count is not (1 or 2) { return nil }
            let first = ReadStatus(value[0])
            let last = if count == 1 { Maximum } else { ReadStatus(value[1]) }
            return if first != nil && last != nil && first.Value <= last.Value {
                RetryStatusRange(first.Value, last.Value)
            } else { nil }
        }

        private func ReadStatus(value JsonElement) int32? {
            if value.ValueKind != JsonValueKind.Number { return nil }
            let token = value.GetRawText()
            if !Decimal.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out let status) ||
                status < decimal(Minimum) || status > decimal(Maximum) || Decimal.Truncate(status) != status {
                return nil
            }
            // Decimal can still round a token with more digits than it can represent.
            return if JsonRpcClassifier.IsInteger(Encoding.UTF8.GetBytes(token)) { int32(status) } else { nil }
        }
    }
}
