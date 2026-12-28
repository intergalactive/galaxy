package Galaxy.Base.Tests

import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Linq
import Xunit

public class RequestSlotLayoutTests {
    @Fact
    public func LayoutReservesUnfilledPositions() {
        let layout = RequestSlotLayout()
        let expected = "A B C D1 D2 D3 D4 D5 D5N E P F1 F2 F3 G1 G2 G3".Split(' ')
        let populated = "A C D1 D5 E P F1".Split(' ')
        let message = CanonicalMessage(MessageRole.User, TextContent("message"))
        Assert.Equal(expected, RequestSlotLayout.Slots.Select(slot -> slot.ToString()).ToArray())
        for slot in RequestSlotLayout.Slots {
            if populated.Contains(slot.ToString()) { layout.Add(slot, message) }
            else { Assert.Throws[InvalidOperationException](() -> layout.Add(slot, message)) }
        }
        Assert.Equal(populated, layout.Build().Select(item -> item.Slot?.ToString() ?? "").ToArray())
    }

    @Theory
    @InlineData("C", "A")
    @InlineData("D5", "D1")
    @InlineData("F1", "P")
    public func RejectsEarlierSlotWithoutChangingLayout(first string, earlier string) {
        let layout = RequestSlotLayout()
        let message = CanonicalMessage(MessageRole.User)
        let slot = Enum.Parse[RequestSlot](first)
        layout.Add(slot, message)
        Assert.Throws[InvalidOperationException](() -> layout.Add(Enum.Parse[RequestSlot](earlier), message))
        layout.Add(slot, message)
        Assert.Equal([]string{first, first}, layout.Build().Select(item -> item.Slot?.ToString() ?? "").ToArray())
    }
}
