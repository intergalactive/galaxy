package Spike.S11.SqliteYaml

import Galaxy.Base.Yaml
import System
import System.Collections.Generic

public class YamlParseException : Exception {
    public let Line int32

    public init(message string, line int32) : base("YAML parse error at line $line: $message") {
        Line = line
    }
}

public shared class YamlNodeReader {
    public func Parse(yamlText string) YamlParseResult {
        return ParseCore(yamlText, nil)
    }

    internal func ParseForReply(yamlText string, maxReplyBytes int32) YamlParseResult {
        return ParseCore(yamlText, maxReplyBytes)
    }

    private func ParseCore(text string, maxReplyBytes int32?) YamlParseResult {
        ArgumentNullException.ThrowIfNull(text)
        try {
            let parsed = Galaxy.Base.Yaml.YamlNodeReader.ParseSpike(text, ContentLengthFramer.MaxBodyBytes, maxReplyBytes)
            let dto = YamlParseResult()
            dto.Root = ToDto(parsed.Root)
            dto.Anchors = ToFeatureDtos(parsed.Anchors)
            dto.Aliases = ToFeatureDtos(parsed.Aliases)
            dto.Tags = ToFeatureDtos(parsed.Tags)
            dto.HasDisallowedFeatures = dto.Anchors.Count > 0 || dto.Aliases.Count > 0 || dto.Tags.Count > 0
            return dto
        } catch (ex Galaxy.Base.Yaml.YamlParseException) {
            throw YamlParseException(ex.Detail, ex.Line)
        } catch (YamlReplyLimitException) {
            throw ResponseSizeLimitExceededException.ForYaml(maxReplyBytes ?? 0)
        }
    }

    private func ToFeatureDtos(features List[Galaxy.Base.Yaml.YamlFeatureOccurrence]) List[YamlFeatureOccurrence] {
        let dtos = List[YamlFeatureOccurrence](features.Count)
        for feature in features {
            let dto = YamlFeatureOccurrence()
            dto.Kind = feature.Kind
            dto.Name = feature.Name
            dto.Line = feature.Line
            dtos.Add(dto)
        }
        return dtos
    }

    private func ToDto(node YamlNode) YamlNodeDto {
        let dto = YamlNodeDto()
        dto.Kind = node.Kind
        dto.Line = node.Line
        dto.Anchor = node.Anchor
        dto.Tag = node.Tag
        dto.Style = node.Style
        dto.Value = node.Value
        dto.IsNull = node.IsNull
        dto.AliasName = node.AliasName
        if let entries = node.Entries {
            let entryDtos = List[YamlMappingEntryDto](entries.Count)
            for entry in entries {
                let entryDto = YamlMappingEntryDto()
                entryDto.Key = entry.Key
                entryDto.KeyLine = entry.KeyLine
                entryDto.KeyStyle = entry.KeyStyle
                entryDto.KeyAnchor = entry.KeyAnchor
                entryDto.KeyTag = entry.KeyTag
                entryDto.Value = ToDto(entry.Value)
                entryDtos.Add(entryDto)
            }
            dto.Entries = entryDtos
        }
        if let items = node.Items {
            let itemDtos = List[YamlNodeDto](items.Count)
            for item in items {
                itemDtos.Add(ToDto(item))
            }
            dto.Items = itemDtos
        }
        return dto
    }
}
