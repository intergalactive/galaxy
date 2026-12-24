package ConnectionTokenProbe

import Galaxy.Testing.Yaml
import System
import System.Text

func Main() {
    Console.OutputEncoding = Encoding.UTF8
    for fixture in YamlReaderFixtures.All() {
        Console.WriteLine("${fixture.Name}:${YamlReaderFixtures.Evaluate(fixture)}")
    }
}
