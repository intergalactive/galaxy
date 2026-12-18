package Spike.S11.SqliteYaml

import System.Collections.Generic
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.Json.Serialization

public partial class PingResult {
    @JsonPropertyName("pong")
    public prop Pong bool

    public init() {
        Pong = true
    }
}

public partial class DbOpenResult {
    @JsonPropertyName("path")
    public prop Path string

    @JsonPropertyName("sqliteVersion")
    public prop SqliteVersion string

    @JsonPropertyName("journalMode")
    public prop JournalMode string

    @JsonPropertyName("foreignKeys")
    public prop ForeignKeys int64

    @JsonPropertyName("busyTimeout")
    public prop BusyTimeout int64

    public init() {
        Path = ""
        SqliteVersion = ""
        JournalMode = ""
        ForeignKeys = 0L
        BusyTimeout = 0L
    }
}

public partial class DbExecResult {
    @JsonPropertyName("affectedRows")
    public prop AffectedRows int32

    public init() {
        AffectedRows = 0
    }
}

public partial class YamlFeatureOccurrence {
    @JsonPropertyName("kind")
    public prop Kind string

    @JsonPropertyName("name")
    public prop Name string

    @JsonPropertyName("line")
    public prop Line int32

    public init() {
        Kind = ""
        Name = ""
        Line = 0
    }
}

public partial class YamlMappingEntryDto {
    @JsonPropertyName("key")
    public prop Key string

    @JsonPropertyName("keyLine")
    public prop KeyLine int32

    @JsonPropertyName("keyStyle")
    public prop KeyStyle string

    @JsonPropertyName("keyAnchor")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop KeyAnchor string?

    @JsonPropertyName("keyTag")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop KeyTag string?

    @JsonPropertyName("value")
    public prop Value YamlNodeDto

    public init() {
        Key = ""
        KeyLine = 0
        KeyStyle = "plain"
        KeyAnchor = nil
        KeyTag = nil
        Value = YamlNodeDto()
    }
}

public partial class YamlNodeDto {
    @JsonPropertyName("kind")
    public prop Kind string

    @JsonPropertyName("line")
    public prop Line int32

    @JsonPropertyName("anchor")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Anchor string?

    @JsonPropertyName("tag")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Tag string?

    @JsonPropertyName("style")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Style string?

    @JsonPropertyName("value")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Value string?

    @JsonPropertyName("isNull")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)
    public prop IsNull bool

    @JsonPropertyName("aliasName")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop AliasName string?

    @JsonPropertyName("entries")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Entries List[YamlMappingEntryDto]?

    @JsonPropertyName("items")
    @JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)
    public prop Items List[YamlNodeDto]?

    public init() {
        Kind = "scalar"
        Line = 1
        Anchor = nil
        Tag = nil
        Style = nil
        Value = nil
        IsNull = false
        AliasName = nil
        Entries = nil
        Items = nil
    }
}

public partial class YamlParseResult {
    @JsonPropertyName("root")
    public prop Root YamlNodeDto

    @JsonPropertyName("anchors")
    public prop Anchors List[YamlFeatureOccurrence]

    @JsonPropertyName("aliases")
    public prop Aliases List[YamlFeatureOccurrence]

    @JsonPropertyName("tags")
    public prop Tags List[YamlFeatureOccurrence]

    @JsonPropertyName("hasDisallowedFeatures")
    public prop HasDisallowedFeatures bool

    public init() {
        Root = YamlNodeDto()
        Anchors = List[YamlFeatureOccurrence]()
        Aliases = List[YamlFeatureOccurrence]()
        Tags = List[YamlFeatureOccurrence]()
        HasDisallowedFeatures = false
    }
}

@JsonSourceGenerationOptions(
    PropertyNameCaseInsensitive = false,
    WriteIndented = false
)
@JsonSerializable(typeof(PingResult))
@JsonSerializable(typeof(DbOpenResult))
@JsonSerializable(typeof(DbExecResult))
@JsonSerializable(typeof(YamlFeatureOccurrence))
@JsonSerializable(typeof(YamlMappingEntryDto))
@JsonSerializable(typeof(YamlNodeDto))
@JsonSerializable(typeof(YamlParseResult))
public partial class SpikeS11JsonContext : JsonSerializerContext {
    shared {
        private let _relaxed SpikeS11JsonContext = CreateRelaxedContext()

        public prop Relaxed SpikeS11JsonContext -> _relaxed

        private func CreateRelaxedContext() SpikeS11JsonContext {
            let options = JsonSerializerOptions()
            options.PropertyNameCaseInsensitive = false
            options.WriteIndented = false
            options.MaxDepth = 512
            options.Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
            return SpikeS11JsonContext(options)
        }
    }
}
