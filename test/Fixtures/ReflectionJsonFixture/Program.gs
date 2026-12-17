package ReflectionJsonFixture

import System
import System.Text.Json

public class Payload {
    prop Name string

    init() {
        Name = "test"
    }
}

func Main() int32 {
    let json = JsonSerializer.Serialize(Payload{})
    Console.WriteLine(json)
    return 0
}
