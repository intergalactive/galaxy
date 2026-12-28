package Galaxy.Base.Network

import System
import System.Globalization
import System.Net.Http.Headers
import System.Threading
import System.Threading.Tasks

public shared class RetryDelay {
    public const MinimumZeroRateLimitSeconds int32 = 1
    private let schedulerMaximum TimeSpan = TimeSpan.FromMilliseconds(uint32.MaxValue - 1U)

    public func Exponential(attempt int32, initial TimeSpan, cap TimeSpan, sample float64) TimeSpan {
        if attempt < 0 || initial < TimeSpan.Zero || cap < TimeSpan.Zero { throw ArgumentOutOfRangeException() }
        CheckSample(sample)
        if initial == TimeSpan.Zero { return TimeSpan.Zero }
        let safeCap = if cap < schedulerMaximum { cap } else { schedulerMaximum }
        return Capped(initial.Ticks * Math.Pow(2, attempt) * (8 + 4 * sample) / 10, safeCap)
    }

    public func SleepAsync(delay TimeSpan, clock TimeProvider, token CancellationToken) Task ->
        Task.Delay(delay, clock, token)

    public func ReadRetryAfterSeconds(retryAfter string?, clock TimeProvider) float64? ->
        if TryReadRetryAfter(nil, retryAfter, clock, out let ticks) && float64.IsFinite(ticks) {
            ticks / TimeSpan.TicksPerSecond
        } else { nil }

    public func RetryAfter(milliseconds string?, retryAfter string?, status int32, clock TimeProvider,
                           maximum TimeSpan, budget TimeSpan, sample float64 = 0) TimeSpan? {
        CheckSample(sample)
        var ticks float64
        if !TryReadRetryAfter(milliseconds, retryAfter, clock, out ticks) { return nil }
        if ticks == 0 && status == 429 { ticks = MinimumZeroRateLimitSeconds * TimeSpan.TicksPerSecond }
        if ticks > maximum.Ticks || ticks > budget.Ticks || ticks > schedulerMaximum.Ticks { return nil }
        let delay = Capped(ticks * (1 + 0.2 * sample), maximum)
        return if delay > budget || delay > schedulerMaximum { nil } else { delay }
    }

    public func ApiBackoff(milliseconds string?, retryAfter string?, fallbackSeconds float64, clock TimeProvider,
                           maximum TimeSpan, sample float64) TimeSpan? {
        CheckSample(sample)
        let cap = if maximum < schedulerMaximum { maximum } else { schedulerMaximum }
        if !TryReadRetryAfter(milliseconds, retryAfter, clock, out let ticks) {
            return Capped(fallbackSeconds * TimeSpan.TicksPerSecond * (0.8 + 0.4 * sample), cap)
        }
        if ticks > cap.Ticks { return nil }
        return Capped(Math.Max(TimeSpan.TicksPerSecond, ticks * (1 + 0.2 * sample)), cap)
    }

    internal func TryReadRetryAfter(milliseconds string?, retryAfter string?, clock TimeProvider, out ticks float64) bool {
        if Number(milliseconds, out let ms) {
            ticks = ms * TimeSpan.TicksPerMillisecond
        } else if Number(retryAfter, out let seconds) {
            ticks = seconds * TimeSpan.TicksPerSecond
        } else if retryAfter != nil && RetryConditionHeaderValue.TryParse(retryAfter, out let condition) &&
            condition.Date.HasValue {
            ticks = Math.Max(0, (condition.Date.Value - clock.GetUtcNow()).Ticks)
        } else {
            ticks = 0
            return false
        }
        return true
    }

    private func Number(text string?, out value float64) bool ->
        float64.TryParse(text, NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingWhite |
            NumberStyles.AllowTrailingWhite, CultureInfo.InvariantCulture, out value) && value >= 0

    private func CheckSample(sample float64) {
        if !(sample >= 0 && sample <= 1) { throw ArgumentOutOfRangeException(nameof(sample)) }
    }

    private func Capped(ticks float64, cap TimeSpan) TimeSpan ->
        if ticks >= cap.Ticks { cap } else { TimeSpan.FromTicks(int64(Math.Ceiling(ticks))) }
}
