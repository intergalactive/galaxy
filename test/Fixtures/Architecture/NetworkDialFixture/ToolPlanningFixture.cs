using System.Xml.Linq;

public static class ToolPlanningFixture
{
    public static XDocument ReadXmlFile(string path) => XDocument.Load(path);
}
