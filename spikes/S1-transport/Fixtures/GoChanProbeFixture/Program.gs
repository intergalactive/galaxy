package GoChanProbeFixture

import System
import System.Threading.Tasks

func Main() int32 {
    let ch = chan[int32](4)
    go {
        ch <- 10
        ch <- 20
        ch.Close()
    }
    var sum = 0
    for v in ch {
        sum += v
    }
    Console.WriteLine("SUM=$sum")
    return 0
}
