package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Linq
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class CompatTests {
    @Fact
    public func NativeImplementationNameCanChangeWithoutChangingTheWireContract() {
        using let pair = CompatFixturePair()
        let before = Api("", "{\"type\":\"null\"}")
        let after = before.Replace("\"rpcMethod\":\"ping\"", "\"rpcMethod\":\"ping\",\"implName\":\"invokePing\"")
        pair.Change("api.schema.json", before, after)
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Empty(report.Findings)
    }

    @Fact
    public async func GitBaselineCannotBeShadowedByDirectoryNamedAfterCommit() Task {
        using let repo = TestTempDirectory("compat-git")
        let schema = repo.ChildPath("schema")
        let added = Directory.CreateDirectory(schema)
        File.WriteAllText(Path.Combine(schema, "protocol-version.json"), "{\"version\":1}")
        File.WriteAllText(Path.Combine(schema, "session-events.schema.json"), "{}")
        File.WriteAllText(Path.Combine(schema, "lifecycle-diagnostics.schema.json"), "{}")
        File.WriteAllText(Path.Combine(schema, "api.schema.json"), Api("{\"type\":\"array\"}", "false"))
        let _ = await Git(repo.Path, []string{"init", "--quiet"})
        let _ = await Git(repo.Path, []string{"add", "schema"})
        let _ = await Git(repo.Path, []string{"-c", "user.name=Schema Test", "-c", "user.email=schema@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Seed baseline"})
        let commit = (await Git(repo.Path, []string{"rev-parse", "HEAD"})).Trim()

        File.WriteAllText(Path.Combine(schema, "api.schema.json"), Api("", "false"))
        let shadow = repo.ChildPath(commit)
        let _ = Directory.CreateDirectory(shadow)
        for input in added.EnumerateFiles() {
            let _ = input.CopyTo(Path.Combine(shadow, input.Name))
        }

        let pinned = await RunCompat(repo.Path, []string{"--base-git", commit, "--candidate", "schema"})
        Assert.Equal(1, pinned.ExitCode)
        Assert.Contains("params-changed", pinned.StderrUtf8, StringComparison.Ordinal)
        let explicitDirectory = await RunCompat(repo.Path, []string{"--base-dir", commit, "--candidate", "schema"})
        Assert.Equal(0, explicitDirectory.ExitCode)
        let ambiguous = await RunCompat(repo.Path, []string{"--base-git", commit, "--base-dir", commit})
        Assert.Equal(2, ambiguous.ExitCode)
    }

    @Theory
    @InlineData(false, "stable", false)
    @InlineData(false, "experimental", true)
    @InlineData(true, "stable", false)
    public func BooleanExtraPropertyRulesInheritStability(allowsExtras bool, parentStability string, canWaive bool) {
        using let pair = CompatFixturePair()
        let rule = if allowsExtras { "true" } else { "false" }
        let before = ExtraRuleObject(false, rule, "")
            .Replace("\"x-stability\":\"experimental\"", "\"x-stability\":\"$parentStability\"")
        let after = before.Replace("\"properties\":{}", "\"properties\":{\"count\":{\"type\":\"integer\",\"x-stability\":\"experimental\"}}")
        pair.Change("api.schema.json", Api("", before), Api("", after))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        if allowsExtras {
            Assert.Empty(report.Findings)
        } else {
            let finding = Assert.Single(report.Findings)
            Assert.Equal("/server/ping/result/properties/count", finding.Path)
            Assert.Equal(canWaive, finding.Waivable)
            Assert.Equal(canWaive, finding.Waived)
        }
    }

    @Fact
    public func BooleanSchemaSitesExcludeBooleanAnnotationsAndInstanceData() {
        using let doc = JsonDocument.Parse("{\"type\":\"object\",\"additionalProperties\":false,\"propertyNames\":true," +
            "\"readOnly\":true,\"examples\":[false],\"const\":false}")
        let schema = doc.RootElement
        let index = CompatSchemaIndex(schema)
        let uses = CompatUseSites(index)
        uses.AddRoot(schema, false, CompatDirection.Response)
        Assert.True(uses.Stable(schema.GetProperty("additionalProperties")))
        Assert.True(uses.Stable(schema.GetProperty("propertyNames")))
        Assert.False(uses.Stable(schema.GetProperty("readOnly")))
        Assert.False(uses.Stable(schema.GetProperty("const")))
        Assert.False(uses.Stable(schema.GetProperty("examples")[0]))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func HistoricalObjectAlternativeCannotNarrowAnOptionalLegacyField(requirePath bool) {
        using let pair = CompatFixturePair()
        let legacy = "{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"example\"},\"path\":{\"type\":\"string\"}}}"
        let current = legacy.Replace("[\"type\"]", "[\"type\",\"path\"]")
        let required = if requirePath { "[\"type\",\"path\"]" } else { "[\"type\"]" }
        let wrapper = "{\"type\":\"object\",\"required\":$required,\"additionalProperties\":true," +
            "\"properties\":{\"type\":{\"const\":\"example\"},\"path\":{\"type\":\"string\"}}," +
            "\"anyOf\":[{\"$$ref\":\"#/definitions/Current\"},$legacy]}"
        let before = "{\"definitions\":{\"Current\":$current},\"events\":{\"example\":$legacy}}"
        let after = "{\"definitions\":{\"Current\":$current},\"events\":{\"example\":$wrapper}}"
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(requirePath, report.HasBlocking)
    }

    @Theory
    @InlineData("__galaxyAttachment")
    @InlineData("galaxyAttachmentShape")
    public func HistoricalAlternativeCannotConstrainCallerFields(member string) {
        using let pair = CompatFixturePair()
        let legacy = "{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"selection\"}}}"
        let definitions = "\"Current\":" + legacy + ",\"CurrentMessageAttachmentMetadata\":{\"type\":\"object\"}"
        let candidate = "{\"type\":\"object\",\"required\":[\"type\"],\"additionalProperties\":true," +
            "\"properties\":{\"type\":{\"const\":\"selection\"},\"$member\":{\"$$ref\":\"#/definitions/CurrentMessageAttachmentMetadata\"}}," +
            "\"anyOf\":[{\"$$ref\":\"#/definitions/Current\"},$legacy]}"
        pair.Change("session-events.schema.json",
            "{\"definitions\":{$definitions,\"MessageAttachmentSelectionData\":$legacy}}",
            "{\"definitions\":{$definitions,\"MessageAttachmentSelectionData\":$candidate}}")

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.True(report.HasBlocking)
    }

    @Theory
    @InlineData(nil, true)
    @InlineData("Legacy", true)
    @InlineData("Alias", false)
    public func PublicItemOverrideCannotLoseAcceptedValues(replacement string?, blocking bool) {
        using let pair = CompatFixturePair()
        let definitions = "\"Legacy\":{\"type\":\"string\",\"enum\":[\"existing\"]}," +
            "\"Public\":{\"type\":\"string\",\"enum\":[\"existing\",\"current\"]}," +
            "\"Alias\":{\"$$ref\":\"#/definitions/Public\"}"
        let prefix = "{\"definitions\":{$definitions},\"events\":{\"example\":{\"type\":\"object\",\"properties\":{" +
            "\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Legacy\"}"
        let suffix = "}}}}}"
        let candidate = if replacement == nil { "" } else { ",\"x-public-items\":\"#/definitions/$replacement\"" }
        pair.Change("session-events.schema.json", prefix + ",\"x-public-items\":\"#/definitions/Public\"" + suffix,
            prefix + candidate + suffix)

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
    }

    @Fact
    public func RemovingPublicItemOverrideFallsBackToTheUnversionedBranch() {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"Legacy\":{\"type\":\"string\",\"enum\":[\"existing\"]},\"Current\":{\"type\":\"string\"}}," +
            "\"events\":{\"example\":{\"type\":\"object\"," +
            "\"if\":{\"required\":[\"__galaxyVersion\"]}," +
            "\"then\":{\"type\":\"object\",\"required\":[\"__galaxyVersion\"]," +
            "\"properties\":{\"__galaxyVersion\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1}}}," +
            "\"else\":{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Legacy\"}}}}," +
            "\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Current\"}," +
            "\"x-public-items\":\"#/definitions/Current\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace(",\"x-public-items\":\"#/definitions/Current\"", ""))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.True(report.HasBlocking)
    }

    @Theory
    @InlineData(true, true, "Equivalent", false)
    @InlineData(true, true, "Narrower", true)
    @InlineData(false, true, "Equivalent", false)
    @InlineData(false, true, "Narrower", true)
    @InlineData(false, false, "Equivalent", true)
    public func ExplicitMarkedItemsPreserveThePriorImplicitSchema(priorConditional bool, priorDeclaredMarker bool, target string, blocking bool) {
        using let pair = CompatFixturePair()
        let marked = "\"__galaxyVersion\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1}"
        let schema Func[string, string, string] = (condition, declaredProperties) ->
            "{\"definitions\":{\"Item\":{\"type\":\"string\"},\"Equivalent\":{\"$$ref\":\"#/definitions/Item\"}," +
            "\"Narrower\":{\"type\":\"string\",\"enum\":[\"existing\"]}}," +
            "\"events\":{\"other.event\":{\"type\":\"object\",$condition" +
            "\"properties\":{$declaredProperties\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Item\"}}}}}}"
        let conditional Func[string, string] = markedProperties ->
            "\"if\":{\"required\":[\"__galaxyVersion\"]}," +
            "\"then\":{\"type\":\"object\",\"required\":[\"__galaxyVersion\"],\"properties\":{$markedProperties}}," +
            "\"else\":{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Item\"}}}},"
        let declaredProperties = if priorDeclaredMarker { marked + "," } else { "" }
        pair.Change("session-events.schema.json", schema(if priorConditional { conditional(marked) } else { "" }, declaredProperties),
            schema(conditional(marked + ",\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/$target\"}}"), declaredProperties))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
        if blocking {
            Assert.Contains(report.BlockingFindings, finding -> finding.Path.StartsWith("/events/other.event/", StringComparison.Ordinal))
        }
    }

    @Theory
    @InlineData("intact", false)
    @InlineData("removed", true)
    @InlineData("narrowed", true)
    @InlineData("nonnullable name", true)
    @InlineData("closed union", true)
    public func CurrentAttachmentTransitionPreservesPreviouslyWritableArms(change string, blocking bool) {
        using let pair = CompatFixturePair()
        let fileArm = "{\"$$ref\":\"#/definitions/File\"}"
        let referenceArm = "{\"$$ref\":\"#/definitions/Reference\"}"
        let oldArms = "$fileArm,$referenceArm,{\"$$ref\":\"#/definitions/Directory\"}"
        let references = switch change {
            case "removed": fileArm
            case "narrowed": "$fileArm,{\"$$ref\":\"#/definitions/RestrictedReference\"}"
            default: "$fileArm,$referenceArm"
        }
        let directory = if change == "nonnullable name" { "SendAttachmentDirectoryData" } else { "NullableDirectory" }
        let newArms = "$references,{\"$$ref\":\"#/definitions/$directory\"}"
        let newConstraint = if change == "closed union" { ",\"additionalProperties\":false" } else { "" }
        let unionHead = "\"type\":\"object\",\"x-discriminator\":\"type\""
        let directoryHead = "\"type\":\"object\",\"additionalProperties\":true,\"required\":[\"type\"]"
        let directoryTag = "\"type\":{\"const\":\"directory\"}"
        let common = "\"File\":{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"file\"}}}," +
            "\"Reference\":{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"session_reference\"}}}," +
            "\"SendAttachmentDirectoryData\":{$directoryHead,\"properties\":{$directoryTag,\"displayName\":{\"type\":\"string\"}}}," +
            "\"Directory\":{$directoryHead,\"properties\":{$directoryTag},\"anyOf\":[{\"$$ref\":\"#/definitions/SendAttachmentDirectoryData\"}," +
            "{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{$directoryTag}}]}," +
            "\"MessageAttachment\":{$unionHead,\"oneOf\":[$oldArms]}"
        let candidateDefs = ",\"RestrictedReference\":{\"type\":\"object\",\"required\":[\"type\",\"label\"]," +
            "\"properties\":{\"type\":{\"const\":\"session_reference\"},\"label\":{\"type\":\"string\"}}}," +
            "\"NullableDirectory\":{$directoryHead,\"properties\":{$directoryTag,\"displayName\":{\"type\":[\"string\",\"null\"]}}}," +
            "\"CurrentMessageAttachment\":{\"visibility\":\"internal\",$unionHead,\"oneOf\":[$newArms]$newConstraint}"
        let marker = "\"__galaxyAttachmentShapes\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":1}"
        let items = "\"attachments\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/MessageAttachment\"}}"
        let candidateItems = ",\"attachments\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/CurrentMessageAttachment\"}}"
        let schema Func[string, string, string] = (defs, markedItems) ->
            "{\"definitions\":{$common$defs},\"events\":{\"user.message\":{\"type\":\"object\"," +
            "\"if\":{\"required\":[\"__galaxyAttachmentShapes\"]}," +
            "\"then\":{\"type\":\"object\",\"required\":[\"__galaxyAttachmentShapes\"],\"properties\":{$marker$markedItems}}," +
            "\"else\":{\"type\":\"object\",\"properties\":{$items}},\"properties\":{$items}}}}"
        pair.Change("session-events.schema.json", schema("", ""), schema(candidateDefs, candidateItems))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
        if blocking {
            Assert.Contains(report.BlockingFindings, finding -> finding.Path == "/events/user.message/then")
        }
    }

    @Theory
    @InlineData("string", false)
    @InlineData("integer", true)
    public func CurrentAlternativeReplacementPreservesOldAcceptedNames(nameType string, blocking bool) {
        using let pair = CompatFixturePair()
        let openObject = "\"type\":\"object\",\"required\":[\"type\"],\"additionalProperties\":true,"
        let tag = "\"type\":{\"type\":\"string\",\"const\":\"directory\"}"
        let before = "{\"definitions\":{\"Old\":{$openObject\"properties\":{$tag,\"name\":{\"type\":\"string\"}}}," +
            "\"Next\":{$openObject\"properties\":{$tag,\"name\":{\"type\":[\"$nameType\",\"null\"]}}}," +
            "\"Legacy\":{\"type\":\"object\",\"required\":[\"type\",\"historical\"],\"properties\":{$tag,\"historical\":{\"type\":\"boolean\"}}}," +
            "\"Directory\":{$openObject\"properties\":{$tag},\"anyOf\":[{\"$$ref\":\"#/definitions/Old\"},{\"$$ref\":\"#/definitions/Legacy\"}]}," +
            "\"Item\":{\"type\":\"object\",\"x-discriminator\":\"type\",\"oneOf\":[{\"$$ref\":\"#/definitions/Directory\"}]}}," +
            "\"events\":{\"other.event\":{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Item\"}," +
            "\"x-public-items\":\"#/definitions/Item\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("#/definitions/Old", "#/definitions/Next"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
    }

    @Theory
    @InlineData("direct", false)
    @InlineData("anyOf", false)
    @InlineData("then", false)
    @InlineData("contains", false)
    @InlineData("dependentSchemas", false)
    @InlineData("propertyNames", false)
    @InlineData("tagged oneOf", false)
    @InlineData("member-tagged oneOf", false)
    @InlineData("items", false)
    @InlineData("prefixItems", false)
    @InlineData("additionalProperties", false)
    @InlineData("patternProperties", false)
    @InlineData("else", false)
    @InlineData("dependencies", false)
    @InlineData("untyped tagged oneOf", true)
    @InlineData("if through references", true)
    @InlineData("not", true)
    @InlineData("nested not", true)
    @InlineData("definition not", true)
    @InlineData("if", true)
    @InlineData("overlapping oneOf", true)
    @InlineData("bounded contains", true)
    public func AlternativeWideningRequiresAMonotoneUseSite(site string, blocking bool) {
        using let pair = CompatFixturePair()
        let openObject = "\"type\":\"object\",\"required\":[\"type\"],\"additionalProperties\":true,"
        let tag = "\"type\":{\"type\":\"string\",\"const\":\"directory\"}"
        let directory = "{\"$$ref\":\"#/definitions/Directory\"}"
        // A record with a null name fails Directory before the widening and matches it afterward.
        let use = switch site {
            case "anyOf": "{\"anyOf\":[$directory,{\"type\":\"string\"}]}"
            case "then": "{\"if\":{\"type\":\"object\"},\"then\":$directory}"
            case "contains": "{\"type\":\"array\",\"contains\":$directory}"
            case "dependentSchemas": "{\"type\":\"object\",\"dependentSchemas\":{\"entry\":{\"properties\":{\"entry\":$directory}}}}"
            case "propertyNames": "{\"type\":\"object\",\"propertyNames\":{\"anyOf\":[{\"type\":\"string\"},$directory]}}"
            case "tagged oneOf": "{\"oneOf\":[$directory,{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"file\"}}}]}"
            case "member-tagged oneOf": "{\"oneOf\":[$directory,{\"type\":\"object\",\"allOf\":[{\"required\":[\"type\"]}]," +
                "\"properties\":{\"type\":{\"const\":\"file\"}}}]}"
            case "items": "{\"type\":\"array\",\"items\":$directory}"
            case "prefixItems": "{\"type\":\"array\",\"prefixItems\":[$directory]}"
            case "additionalProperties": "{\"type\":\"object\",\"additionalProperties\":$directory}"
            case "patternProperties": "{\"type\":\"object\",\"patternProperties\":{\"^d\":$directory}}"
            case "else": "{\"if\":{\"type\":\"string\"},\"else\":$directory}"
            case "dependencies": "{\"type\":\"object\",\"dependencies\":{\"entry\":{\"properties\":{\"entry\":$directory}}}}"
            // Non-objects ignore `required` and `properties`, so tags alone do not separate these arms.
            case "untyped tagged oneOf": "{\"oneOf\":[$directory,{\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"file\"}}}]}"
            case "if through references": "{\"$$ref\":\"#/definitions/Chain\"}"
            case "not": "{\"not\":$directory}"
            case "nested not": "{\"not\":{\"anyOf\":[$directory,{\"type\":\"string\"}]}}"
            case "if": "{\"if\":$directory,\"then\":{\"required\":[\"flag\"]}}"
            case "overlapping oneOf": "{\"oneOf\":[$directory,{\"type\":\"object\",\"required\":[\"name\"],\"properties\":{\"name\":{\"type\":\"null\"}}}]}"
            case "bounded contains": "{\"type\":\"array\",\"contains\":$directory,\"maxContains\":1}"
            default: directory
        }
        let negated = switch site {
            case "definition not": ",\"Negated\":{\"not\":$directory}"
            case "if through references": ",\"Chain\":{\"$$ref\":\"#/definitions/Conditional\"}," +
                "\"Conditional\":{\"if\":{\"$$ref\":\"#/definitions/Alias\"},\"then\":{\"required\":[\"flag\"]}},\"Alias\":$directory"
            default: ""
        }
        let before = "{\"definitions\":{\"Old\":{$openObject\"properties\":{$tag,\"name\":{\"type\":\"string\"}}}," +
            "\"Next\":{$openObject\"properties\":{$tag,\"name\":{\"type\":[\"string\",\"null\"]}}}," +
            "\"Legacy\":{\"type\":\"object\",\"required\":[\"type\",\"historical\"],\"properties\":{$tag,\"historical\":{\"type\":\"boolean\"}}}," +
            "\"Directory\":{$openObject\"properties\":{$tag},\"anyOf\":[{\"$$ref\":\"#/definitions/Old\"},{\"$$ref\":\"#/definitions/Legacy\"}]}$negated}," +
            "\"events\":{\"other.event\":{\"type\":\"object\",\"properties\":{\"entry\":$use}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("#/definitions/Old", "#/definitions/Next"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
        if blocking {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("/definitions/Directory/anyOf", finding.Path)
            Assert.False(finding.Waivable)
        }
    }

    @Theory
    @InlineData("direct", false)
    @InlineData("allOf", true)
    @InlineData("if", true)
    @InlineData("ref sibling", true)
    @InlineData("owner", true)
    @InlineData("inline owner", true)
    public func UnevaluatedSiblingsKeepExplicitlyEvaluatedProperties(site string, blocking bool) {
        using let pair = CompatFixturePair()
        let target = "{\"$$ref\":\"#/definitions/Open\"}"
        // Dropping `additionalProperties: true` stops evaluating {"a":1}, which unevaluatedProperties then rejects.
        let use = switch site {
            case "allOf": "{\"allOf\":[$target],\"unevaluatedProperties\":false}"
            case "if": "{\"if\":$target,\"then\":true,\"unevaluatedProperties\":false}"
            case "ref sibling": "{\"$$ref\":\"#/definitions/Open\",\"unevaluatedProperties\":false}"
            default: target
        }
        let owner = "{\"type\":\"object\",\"additionalProperties\":true,\"unevaluatedProperties\":false}"
        let definition = switch site {
            case "owner": owner
            case "inline owner": "{\"type\":\"object\"}"
            default: "{\"type\":\"object\",\"additionalProperties\":true}"
        }
        let entry = if site == "inline owner" { owner } else { use }
        let before = "{\"definitions\":{\"Open\":$definition}," +
            "\"events\":{\"other.event\":{\"type\":\"object\",\"properties\":{\"entry\":$entry}}}}"
        let expectedPath = if site == "inline owner" { "/events/other.event/properties/entry/additionalProperties" } else { "/definitions/Open/additionalProperties" }
        pair.Change("session-events.schema.json", before, before.Replace(",\"additionalProperties\":true", ""))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
        if blocking {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal(expectedPath, finding.Path)
        }
    }

    @Theory
    @InlineData("scalar", false, false)
    @InlineData("scalar", true, true)
    @InlineData("discriminated", false, false)
    @InlineData("discriminated", true, true)
    public func PublicItemWideningRequiresAMonotoneUseSite(kind string, negated bool, blocking bool) {
        using let pair = CompatFixturePair()
        let openObject = "\"type\":\"object\",\"required\":[\"type\"],\"additionalProperties\":true,"
        let tag = "\"type\":{\"type\":\"string\",\"const\":\"directory\"}"
        let definitions = if kind == "scalar" {
            "\"Narrow\":{\"type\":\"string\",\"enum\":[\"existing\"]},\"Wide\":{\"type\":\"string\",\"enum\":[\"existing\",\"current\"]}"
        } else {
            "\"Old\":{$openObject\"properties\":{$tag,\"name\":{\"type\":\"string\"}}}," +
            "\"Next\":{$openObject\"properties\":{$tag,\"name\":{\"type\":[\"string\",\"null\"]}}}," +
            "\"Legacy\":{\"type\":\"object\",\"required\":[\"type\",\"historical\"],\"properties\":{$tag,\"historical\":{\"type\":\"boolean\"}}}," +
            "\"OldDirectory\":{$openObject\"properties\":{$tag},\"anyOf\":[{\"$$ref\":\"#/definitions/Old\"},{\"$$ref\":\"#/definitions/Legacy\"}]}," +
            "\"Wide\":{$openObject\"properties\":{$tag},\"anyOf\":[{\"$$ref\":\"#/definitions/Next\"},{\"$$ref\":\"#/definitions/Legacy\"}]}," +
            "\"Narrow\":{\"type\":\"object\",\"x-discriminator\":\"type\",\"oneOf\":[{\"$$ref\":\"#/definitions/OldDirectory\"}]}," +
            "\"WideItem\":{\"type\":\"object\",\"x-discriminator\":\"type\",\"oneOf\":[{\"$$ref\":\"#/definitions/Wide\"}]}"
        }
        let replacement = if kind == "scalar" { "Wide" } else { "WideItem" }
        let excluded = if negated { ",\"excluded\":{\"not\":{\"$$ref\":\"#/definitions/Wide\"}}" } else { "" }
        let before = "{\"definitions\":{$definitions},\"events\":{\"example\":{\"type\":\"object\",\"properties\":{" +
            "\"items\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/Narrow\"},\"x-public-items\":\"#/definitions/Narrow\"}$excluded}}}}"
        pair.Change("session-events.schema.json", before,
            before.Replace("\"x-public-items\":\"#/definitions/Narrow\"", "\"x-public-items\":\"#/definitions/$replacement\""))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocking, report.HasBlocking)
        if blocking {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("/events/example/properties/items/x-public-items", finding.Path)
        }
    }

    @Fact
    public func PublicOverrideTargetCannotConstrainPreviouslyOpaqueFields() {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"Public\":{\"type\":\"object\",\"properties\":{}}}," +
            "\"events\":{\"example\":{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{}," +
            "\"x-public-items\":\"#/definitions/Public\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"Public\":{\"type\":\"object\",\"properties\":{}}",
            "\"Public\":{\"type\":\"object\",\"properties\":{\"metadata\":{\"type\":\"string\"}}}"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.True(report.HasBlocking)
        Assert.Contains(report.Findings, finding -> finding.Path == "/events/example/properties/items/x-public-items")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func DualWriteReplacementCannotBeRequiredForHistoricalEvents(required bool) {
        using let pair = CompatFixturePair()
        let before = "{\"type\":\"object\",\"required\":[\"text\"],\"properties\":{\"text\":{\"type\":\"string\"}}}"
        let newRequired = if required { "\"required\":[\"message\"]," } else { "" }
        let after = "{\"type\":\"object\",${newRequired}\"properties\":{" +
            "\"text\":{\"type\":\"string\",\"deprecated\":true,\"x-replaced-by\":\"message\"}," +
            "\"message\":{\"type\":\"string\"}}}"
        pair.Change("session-events.schema.json", Event(before), Event(after))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(required, report.HasBlocking)
        if required {
            Assert.Contains(report.BlockingFindings, f -> f.Path == "/events/example/properties/message" && !f.Waivable)
        }
    }

    @Theory
    @InlineData("stable", "stable")
    @InlineData("stable", "experimental")
    @InlineData("experimental", "stable")
    @InlineData("experimental", "experimental")
    public func ReferenceChangesUseTheStrictestCallerAcrossBothRevisions(baseCaller string, candCaller string) {
        using let pair = CompatFixturePair()
        let template = "{\"definitions\":{\"Value\":{\"x-stability\":\"experimental\",\"type\":WIRE_TYPE}," +
            "\"Alias\":{\"x-stability\":\"experimental\",\"$$ref\":\"#/definitions/Value\"}}," +
            "\"server\":{\"preview\":{\"rpcMethod\":\"preview\",\"stability\":\"experimental\",\"result\":{\"$$ref\":\"#/definitions/Value\"}}," +
            "\"ping\":{\"rpcMethod\":\"ping\",\"stability\":\"CALLER\",\"result\":{\"type\":\"object\"," +
            "\"properties\":{\"member\":{\"$$ref\":\"#/definitions/Alias\"}}}}}}"
        pair.Change("api.schema.json", template.Replace("WIRE_TYPE", "\"string\"").Replace("CALLER", baseCaller),
            template.Replace("WIRE_TYPE", "\"boolean\"").Replace("CALLER", candCaller))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.Findings.Where(f -> f.Path == "/definitions/Value/type"))
        let allExperimental = baseCaller == "experimental" && candCaller == "experimental"
        Assert.Equal(allExperimental, finding.Waived)
        Assert.Equal(allExperimental, finding.Waivable)
    }

    @Theory
    @InlineData("params", "stable")
    @InlineData("result", "stable")
    @InlineData("result", "experimental")
    public func CrossDocumentDefinitionsInheritRpcUseStability(member string, stability string) {
        using let pair = CompatFixturePair()
        let target = "{\"type\":\"object\",\"properties\":{\"value\":" +
            "{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/Payload\"}}}"
        let api = Api(if member == "params" { target } else { "{}" }, if member == "result" { target } else { "{}" })
            .Replace("\"stable\"", "\"$stability\"")
        pair.Change("api.schema.json", api, api)
        let diagnostics = "{\"definitions\":{\"Payload\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change("lifecycle-diagnostics.schema.json", diagnostics, diagnostics.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.Findings)
        Assert.Equal("lifecycle-diagnostics.schema.json", finding.File)
        Assert.Equal("/definitions/Payload/type", finding.Path)
        Assert.Equal(stability == "experimental", finding.Waived)
    }

    @Theory
    @InlineData(true, true)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(false, false)
    public func ScalarProofAccountsForResponseReferencesInEitherRevision(baseResponse bool, candidateResponse bool) {
        using let pair = CompatFixturePair()
        let parameters = "{\"type\":\"object\",\"properties\":{\"limit\":{\"type\":\"integer\",\"maximum\":5}}}"
        let reference = "{\"$$ref\":\"#/server/ping/params/properties/limit\"}"
        let before = Api(parameters, if baseResponse { reference } else { "{}" })
        let after = Api(parameters.Replace("\"maximum\":5", "\"maximum\":10"),
            if candidateResponse { reference } else { "{}" })
        pair.Change("api.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let scalarPath = "/server/ping/params/properties/limit/maximum"
        if baseResponse || candidateResponse {
            Assert.Contains(report.BlockingFindings, f -> f.Path == scalarPath)
        } else {
            Assert.Empty(report.Findings)
        }
    }

    @Fact
    public func NamedDefinitionAliasesMakeTheirRequestTargetInvariant() {
        using let pair = CompatFixturePair()
        let parameters = "{\"type\":\"object\",\"properties\":{\"limit\":{\"type\":\"integer\",\"maximum\":10}}}"
        let aliases = "{\"Published\":{\"$$ref\":\"#/definitions/Alias\"}," +
            "\"Alias\":{\"$$ref\":\"#/server/ping/params/properties/limit\"}}"
        let before = Api(parameters, "{}", aliases)
        pair.Change("api.schema.json", before, before.Replace("\"maximum\":10", "\"maximum\":20"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal("/server/ping/params/properties/limit/maximum", Assert.Single(report.BlockingFindings).Path)
    }

    @Fact
    public func StableReferenceToBooleanSchemaCannotBeWaived() {
        using let pair = CompatFixturePair()
        let before = Api("", "{\"$$ref\":\"#/definitions/Preview/properties/value\"}",
            "{\"Preview\":{\"type\":\"object\",\"x-stability\":\"experimental\",\"properties\":{\"value\":true}}}")
        pair.Change("api.schema.json", before, before.Replace("\"value\":true", "\"value\":false"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.BlockingFindings)
        Assert.Equal("/definitions/Preview/properties/value", finding.Path)
        Assert.False(finding.Waivable)
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(false, true)
    public func ReplacingOrRemovingExperimentalParentKeepsItsStableDescendantProtected(remove bool, referenced bool) {
        using let pair = CompatFixturePair()
        let (parent, definitions) = ExperimentalParent("stable", referenced)
        let before = "{\"type\":\"object\",\"properties\":{\"parent\":$parent}}"
        let after = if remove { "{\"type\":\"object\",\"properties\":{}}" } else {
            "{\"type\":\"object\",\"properties\":{\"parent\":{\"type\":\"string\",\"x-stability\":\"experimental\"}}}"
        }
        pair.Change("api.schema.json", Api("", before, definitions), Api("", after, definitions))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.NotEmpty(report.Findings)
        Assert.All(report.Findings, finding -> {
            Assert.StartsWith("/server/ping/result/properties/parent", finding.Path, StringComparison.Ordinal)
            Assert.False(finding.Waivable)
        })
    }

    @Theory
    @InlineData("stable", false, false)
    @InlineData("experimental", false, true)
    @InlineData("stable", true, false)
    @InlineData("experimental", true, true)
    public func MakingParentOptionalCannotWaiveLossOfAStableChild(childStability string, referenced bool, canWaive bool) {
        using let pair = CompatFixturePair()
        let (record, definitions) = ExperimentalParent(childStability, referenced)
        let result = "{\"type\":\"object\",\"required\":[\"record\"],\"properties\":{\"record\":$record}}"
        let before = Api("", result, definitions)
        pair.Change("api.schema.json", before, before.Replace("\"required\":[\"record\"],", ""))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.Findings)
        Assert.Equal("field-made-optional", finding.Kind)
        Assert.Equal("/server/ping/result/properties/record", finding.Path)
        Assert.Equal(canWaive, finding.Waived)
    }

    @Fact
    public func RemovingStablePositionalParametersIsNotAdditive() {
        using let pair = CompatFixturePair()
        pair.Change("api.schema.json", Api("{\"type\":\"array\",\"items\":{\"type\":\"integer\"}}", "{}"), Api("", "{}"))
        let f = Assert.Single(pair.Check("schema-break-ok").BlockingFindings)
        Assert.Equal("/server/ping/params", f.Path)
    }

    @Fact
    public func AddingTypeBesideRefCannotSilentlyTightenNullability() {
        using let pair = CompatFixturePair()
        let before = Api("{\"$$ref\":\"#/definitions/Text\"}", "{}", "{\"Text\":{\"type\":[\"null\",\"string\"]}}")
        pair.Change("api.schema.json", before, before.Replace("\"$$ref\":\"#/definitions/Text\"",
            "\"$$ref\":\"#/definitions/Text\",\"type\":\"string\""))
        Assert.Equal("/server/ping/params/type", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Theory
    @InlineData("{\"allOf\":[{\"anyOf\":[{\"type\":\"integer\"}]},{\"anyOf\":[{\"type\":\"integer\"},{\"type\":\"string\"}]}]}",
        "{\"allOf\":[{\"anyOf\":[{\"type\":\"integer\"}]},{\"anyOf\":[{\"type\":\"string\"}]}]}")
    @InlineData("{\"oneOf\":[{\"type\":\"number\"}]}", "{\"oneOf\":[{\"type\":\"number\"},{\"type\":\"integer\"}]}")
    public func AChangeToAnyComposedUnionIsUnproven(before string, after string) {
        using let pair = CompatFixturePair()
        pair.Change("api.schema.json", Api(before, "{}"), Api(after, "{}"))
        Assert.StartsWith("/server/ping/params/", Assert.Single(pair.Check().BlockingFindings).Path, StringComparison.Ordinal)
    }

    @Fact
    public func ADefinitionUsedByAUnionCannotWidenThroughAnUnchangedRef() {
        using let pair = CompatFixturePair()
        let use = "{\"oneOf\":[{\"$$ref\":\"#/definitions/Choice\"},{\"type\":\"integer\"}]}"
        pair.Change("api.schema.json", Api(use, "{}", "{\"Choice\":{\"type\":\"object\",\"properties\":{}}}"),
            Api(use, "{}", "{\"Choice\":{\"type\":\"object\",\"properties\":{\"new\":{\"type\":\"string\"}}}}"))
        Assert.Equal("/definitions/Choice/properties", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Theory
    @InlineData("#/events/receipt/x-write-schema/properties/writer~1name", true)
    @InlineData("#%2Fevents%2Freceipt%2Fx-write-schema%2Fproperties%2Fwriter~1name", true)
    @InlineData("#/definitions/Writer~1Name", false)
    public func PersistedAliasCannotHideAChangedWriterNameConstraint(target string, retiredKeyword bool) {
        using let pair = CompatFixturePair()
        let name = "{\"type\":\"string\",\"maxLength\":64}"
        let before = "{\"definitions\":{\"Writer/Name\":$name,\"Alias\":{\"$$ref\":\"$target\"}},\"events\":{" +
            "\"receipt\":{\"visibility\":\"internal\",\"type\":\"object\",\"properties\":{\"name\":{\"$$ref\":\"#/definitions/Alias\"}}" +
            (if retiredKeyword { ",\"x-write-schema\":{\"type\":\"object\",\"properties\":{\"writer/name\":$name}}" } else { "" }) + "}}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"maxLength\":64", "\"maxLength\":32"))
        let report = pair.Check("schema-break-ok")
        if retiredKeyword {
            Assert.Contains(report.Errors, error -> error.Contains("unresolved scoped schema reference", StringComparison.Ordinal))
        } else {
            Assert.Empty(report.Errors)
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("/definitions/Writer~1Name/maxLength", finding.Path)
            Assert.False(finding.Waivable)
        }
    }

    @Fact
    public func RemoteScalarBoundsCannotTightenForExistingRequests() {
        using let pair = CompatFixturePair()
        pair.Change("remote.schema.json", Api("{\"type\":\"integer\",\"maximum\":10}", "{}"),
            Api("{\"type\":\"integer\",\"maximum\":5}", "{}"))
        let finding = Assert.Single(pair.Check("schema-break-ok").BlockingFindings)
        Assert.Equal("remote.schema.json", finding.File)
        Assert.Equal("/server/ping/params/maximum", finding.Path)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public func RemoteHandshakeVersionIncreaseOnlyExemptsTheRecognizedLiteral(singletonEnum bool, referenced bool) {
        using let pair = CompatFixturePair()
        let version = if singletonEnum { "\"enum\":[1]" } else { "\"const\":1" }
        let increased = if singletonEnum { "\"enum\":[2]" } else { "\"const\":2" }
        let shape = "{\"type\":\"object\",\"properties\":{\"protocolVersion\":{\"type\":\"integer\",$version}," +
            "\"other\":{\"type\":\"integer\",\"const\":7}}}"
        let result = if referenced { "{\"$$ref\":\"#/definitions/Handshake\"}" } else { shape }
        let method = "{\"rpcMethod\":\"remote.hello\",\"stability\":\"stable\",\"result\":$result}"
        let before = if referenced {
            "{\"definitions\":{\"Handshake\":$shape},\"server\":{\"remote\":{\"hello\":$method}}}"
        } else { "{\"server\":{\"remote.hello\":$method}}" }
        let after = before.Replace(version, increased)
        pair.Change("remote.schema.json", before, after)
        Assert.False(pair.Check().HasBlocking)

        pair.WriteCandidate("remote.schema.json", after.Replace("\"const\":7", "\"const\":8"))
        Assert.EndsWith("/properties/other/const", Assert.Single(pair.Check().BlockingFindings).Path, StringComparison.Ordinal)

        pair.Change("remote.schema.json", after, before)
        Assert.Contains("remote protocol version decreased from 2 to 1", Assert.Single(pair.Check().Errors), StringComparison.Ordinal)
    }

    @Fact
    public func RemoteRootVersionIncreaseDoesNotExemptASecondaryMarker() {
        using let pair = CompatFixturePair()
        let before = "{\"x-protocol-version\":1,\"protocolVersion\":1}"
        let after = "{\"x-protocol-version\":2,\"protocolVersion\":1}"
        pair.Change("remote.schema.json", before, after)
        Assert.False(pair.Check().HasBlocking)
        pair.WriteCandidate("remote.schema.json", "{\"x-protocol-version\":2,\"protocolVersion\":2}")
        Assert.Equal("/protocolVersion", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Fact
    public func UnchangedExternalUsePreventsAProofForAnEditedContractSet() {
        using let pair = CompatFixturePair()
        let external = "{\"definitions\":{\"Value\":{\"$$ref\":\"api.schema.json#/definitions/Value\"}}}"
        pair.Change("remote.schema.json", external, external)
        Assert.False(pair.Check().HasBlocking)
        pair.Change("api.schema.json", Api("", "{}", "{\"Value\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}"),
            Api("", "{}", "{\"Value\":{\"x-stability\":\"experimental\",\"type\":\"integer\"}}"))
        Assert.Contains(pair.Check("schema-break-ok").Errors, error -> error.Contains("external references are unsupported"))
    }

    @Theory
    @InlineData("{\"type\":\"integer\",\"maximum\":5}", "{\"type\":\"integer\",\"maximum\":10}")
    @InlineData("{\"type\":\"string\",\"enum\":[\"x\"]}", "{\"type\":\"string\",\"enum\":[\"x\",\"y\"]}")
    @InlineData("{\"type\":\"string\"}", "{\"type\":[\"string\",\"null\"]}")
    public func SimpleScalarRequestWideningAndResponseNarrowingAreProved(narrow string, wide string) {
        using let pair = CompatFixturePair()
        pair.Change("api.schema.json", Api(narrow, wide), Api(wide, narrow))
        Assert.Empty(pair.Check().Findings)
        pair.Change("api.schema.json", Api(wide, narrow), Api(narrow, wide))
        Assert.Equal(2, pair.Check().BlockingFindings.Length)
    }

    @Fact
    public func AdditiveNamedSurfacesOptionalPropertiesAndAnnotationsPass() {
        using let pair = CompatFixturePair()
        pair.Change("api.schema.json", Api("{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}", "{}"),
            Api("{\"type\":\"object\",\"description\":\"Updated\",\"properties\":{\"text\":{\"type\":\"string\",\"examples\":[\"a\"]}," +
                "\"note\":{\"type\":\"string\"}}}", "{}", "{\"New\":{\"type\":\"boolean\"}}")
                .Replace("\"server\":{", "\"server\":{\"health\":{\"rpcMethod\":\"health\",\"result\":{}},"))
        pair.Change("session-events.schema.json", Event("{\"type\":\"object\"}"),
            Event("{\"type\":\"object\"}").Replace("\"events\":{", "\"events\":{\"other\":{\"type\":\"string\"},"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Empty(report.Findings)
    }

    @Fact
    public func OptionalFieldCannotOverrideAnExistingTypedAdditionalPropertyRule() {
        using let pair = CompatFixturePair()
        let before = "{\"type\":\"object\",\"additionalProperties\":{\"type\":\"string\"},\"properties\":{}}"
        let after = before.Replace("\"properties\":{}", "\"properties\":{\"count\":{\"type\":\"integer\"}}")
        pair.Change("api.schema.json", Api(before, "{}"), Api(after, "{}"))
        Assert.Equal("/server/ping/params/properties/count", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Theory
    @InlineData("", "", "optional", false)
    @InlineData("", "", "required", true)
    @InlineData(",\"additionalProperties\":false", "", "optional", true)
    @InlineData("", ",\"unevaluatedProperties\":false", "optional", true)
    @InlineData("", ",\"properties\":{\"note\":{\"type\":\"integer\"}}", "optional", true)
    @InlineData("", "", "type", true)
    public func OpenAllOfReferencesProveOnlyNewOptionalProperties(payloadRules string, recordRules string, edit string, blocks bool) {
        using let pair = CompatFixturePair()
        let payload = "{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}$payloadRules}"
        let after = switch edit {
            case "required": payload.Replace("\"properties\":", "\"required\":[\"note\"],\"properties\":")
                .Replace("\"text\":", "\"note\":{\"type\":\"string\"},\"text\":")
            case "type": payload.Replace("\"type\":\"string\"", "\"type\":\"integer\"")
            default: payload.Replace("\"text\":", "\"note\":{\"type\":\"string\"},\"text\":")
        }
        let record = "{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Payload\"}]$recordRules}"
        pair.Change("api.schema.json", Api("", record, "{\"Payload\":$payload}"), Api("", record, "{\"Payload\":$after}"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal(blocks, report.HasBlocking)
    }

    @Theory
    @InlineData("example", false)
    @InlineData("other", true)
    public func ComposedEventPayloadAdditionRequiresDisjointReferencedRecords(tag string, blocks bool) {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[" +
            "{\"$$ref\":\"#/definitions/Example\"},{\"$$ref\":\"#/definitions/Other\"}]}," +
            "\"Envelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"],\"properties\":{\"data\":{}}}," +
            "\"Example\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"$tag\"},\"data\":{\"$$ref\":\"#/definitions/Payload\"}}}," +
            "\"Other\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"other\"}}}," +
            "\"Payload\":{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"text\":", "\"note\":{\"type\":\"string\"},\"text\":"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal(blocks, report.HasBlocking)
    }

    @Fact
    public func ComposedEnvelopeCannotConstrainAnUndeclaredKeyRequiredByItsUnion() {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\",\"required\":[\"note\"]," +
            "\"oneOf\":[{\"$$ref\":\"#/definitions/Example\"}]}," +
            "\"Envelope\":{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"id\":{\"type\":\"string\"}}}," +
            "\"Example\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"example\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"id\":", "\"note\":{\"type\":\"string\"},\"id\":"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal("/definitions/Envelope/properties", Assert.Single(report.BlockingFindings).Path)
    }

    @Fact
    public func InlineEventChoicesDoNotHideEnclosingPropertyRulesFromComposedAdditions() {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\"," +
            "\"properties\":{\"note\":{\"type\":\"integer\"}},\"oneOf\":[{\"type\":\"object\",\"required\":[\"type\"]," +
            "\"properties\":{\"type\":{\"const\":\"example\"}},\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]}]}," +
            "\"Envelope\":{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\"}}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"id\":", "\"note\":{\"type\":\"string\"},\"id\":"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal("/definitions/Envelope/properties", Assert.Single(report.BlockingFindings).Path)
    }

    @Fact
    public func OuterRequiredIdDoesNotBlockOptionalComposedBodyId() {
        using let pair = CompatFixturePair()
        let record = "{\"type\":\"object\",\"required\":[\"id\"],\"properties\":{\"id\":{\"type\":\"string\"}," +
            "\"body\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Body\"}]}}}"
        let body = "{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}"
        let after = body.Replace("\"text\":", "\"id\":{\"type\":\"string\"},\"text\":")
        pair.Change("api.schema.json", Api("", record, "{\"Body\":$body}"), Api("", record, "{\"Body\":$after}"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Empty(report.BlockingFindings)
    }

    @Theory
    @InlineData("\"const\":{\"event\":{\"note\":42}}")
    @InlineData("\"enum\":[{\"event\":{\"note\":42}}]")
    public func ComposedPayloadAdditionIsOpaqueBelowAnAncestorValueConstraint(assertion string) {
        using let pair = CompatFixturePair()
        let payload = "{\"type\":\"object\",\"properties\":{\"text\":{\"type\":\"string\"}}}"
        let after = payload.Replace("\"text\":", "\"note\":{\"type\":\"string\"},\"text\":")
        let record = "{\"type\":\"object\",$assertion,\"properties\":{\"event\":{\"type\":\"object\"," +
            "\"allOf\":[{\"$$ref\":\"#/definitions/Payload\"}]}}}"
        pair.Change("api.schema.json", Api("", record, "{\"Payload\":$payload}"), Api("", record, "{\"Payload\":$after}"))
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal("/definitions/Payload/properties", Assert.Single(report.BlockingFindings).Path)
    }

    @Theory
    @InlineData("stable", false)
    @InlineData("experimental", true)
    public func NamedExperimentalFieldCannotWaiveAnInheritedStableExtraRule(parentStability string, canWaive bool) {
        using let pair = CompatFixturePair()
        let before = ExtraRuleObject(false, "{\"type\":\"string\"}", "")
            .Replace("\"x-stability\":\"experimental\"", "\"x-stability\":\"$parentStability\"")
        let after = before.Replace("\"properties\":{}", "\"properties\":{\"count\":{\"type\":\"integer\",\"x-stability\":\"experimental\"}}")
        pair.Change("api.schema.json", Api(before, "{}"), Api(after, "{}"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.Findings)
        Assert.Equal("/server/ping/params/properties/count", finding.Path)
        Assert.Equal(canWaive, finding.Waivable)
        Assert.Equal(canWaive, finding.Waived)
    }

    @Theory
    @InlineData(false, false, "stable", "experimental", false)
    @InlineData(false, false, "experimental", "stable", false)
    @InlineData(false, false, "experimental", "experimental", true)
    @InlineData(false, true, "stable", "experimental", false)
    @InlineData(false, true, "experimental", "stable", false)
    @InlineData(false, true, "experimental", "experimental", true)
    @InlineData(true, false, "stable", "stable", false)
    @InlineData(true, true, "experimental", "experimental", true)
    public func RequirednessOfAnUnnamedKeyRespectsExtraAndPatternRules(
        pattern bool, makeRequired bool, oldStability string, newStability string, canWaive bool) {
        using let pair = CompatFixturePair()
        let (oldRule, oldDefs) = ExperimentalParent(oldStability, true)
        let (newRule, newDefs) = ExperimentalParent(newStability, true)
        let oldNode = ExtraRuleObject(pattern, oldRule, "")
        let newNode = ExtraRuleObject(pattern, newRule, "")
        let required = "\"required\":[\"record\"],"
        let before = if makeRequired { oldNode } else { oldNode.Insert(1, required) }
        let after = if makeRequired { newNode.Insert(1, required) } else { newNode }
        pair.Change("api.schema.json", Api("", before, oldDefs), Api("", after, newDefs))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let path = if pattern { "/server/ping/result/required" } else { "/server/ping/result/properties/record" }
        let finding = Assert.Single(report.Findings.Where(f -> f.Path == path))
        let kind = if pattern { "unproven-change" } else { if makeRequired { "field-made-required" } else { "field-made-optional" } }
        Assert.Equal(kind, finding.Kind)
        Assert.Equal(canWaive, finding.Waivable)
        Assert.Equal(canWaive, finding.Waived)
    }

    @Fact
    public func NamedKeyRequirednessUsesItsOwnRuleRatherThanAStableCatchAll() {
        using let pair = CompatFixturePair()
        let node = ExtraRuleObject(false, "{\"type\":\"string\",\"x-stability\":\"stable\"}",
            "\"record\":{\"type\":\"string\",\"x-stability\":\"experimental\"}")
        pair.Change("api.schema.json", Api("", node.Insert(1, "\"required\":[\"record\"],")), Api("", node))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.WaivedFindings)
        Assert.Equal("field-made-optional", finding.Kind)
        Assert.Equal("/server/ping/result/properties/record", finding.Path)
    }

    @Theory
    @InlineData(false, false, "stable", "stable", false)
    @InlineData(false, true, "stable", "experimental", false)
    @InlineData(false, true, "experimental", "stable", false)
    @InlineData(false, true, "experimental", "experimental", true)
    @InlineData(true, true, "stable", "experimental", false)
    @InlineData(true, true, "experimental", "stable", false)
    @InlineData(true, true, "experimental", "experimental", true)
    public func NamedPropertyCannotWaiveBreakingStableExtraOrPatternUses(
        pattern bool, referenced bool, oldStability string, newStability string, canWaive bool) {
        using let pair = CompatFixturePair()
        let (oldRule, oldDefs) = ExperimentalParent(oldStability, referenced)
        let (newRule, newDefs) = ExperimentalParent(newStability, referenced)
        let before = ExtraRuleObject(pattern, oldRule, "")
        let after = ExtraRuleObject(pattern, newRule,
            "\"record\":{\"type\":\"string\",\"x-stability\":\"experimental\"}")
        pair.Change("api.schema.json", Api("", before, oldDefs), Api("", after, newDefs))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let path = if pattern { "/server/ping/result/properties" } else { "/server/ping/result/properties/record" }
        let finding = Assert.Single(report.Findings.Where(f -> f.Path == path))
        Assert.Equal("unproven-change", finding.Kind)
        Assert.Equal(canWaive, finding.Waivable)
        Assert.Equal(canWaive, finding.Waived)
    }

    @Theory
    @InlineData("stable", "experimental", false)
    @InlineData("experimental", "stable", false)
    @InlineData("experimental", "experimental", true)
    public func ExperimentalFieldReorderingUsesReferencedDescendantStabilityInBothRevisions(
        oldStability string, newStability string, canWaive bool) {
        using let pair = CompatFixturePair()
        let defs = "{\"Record\":{\"type\":\"object\",\"x-stability\":\"experimental\",\"properties\":{" +
            "\"id\":{\"type\":\"string\",\"x-stability\":\"CHILD_STABILITY\"}}}}"
        let left = "\"record\":{\"$$ref\":\"#/definitions/Record\"}"
        let right = "\"label\":{\"type\":\"string\"}"
        let before = "{\"type\":\"object\",\"x-stability\":\"experimental\",\"properties\":{$left,$right}}"
        let after = "{\"type\":\"object\",\"x-stability\":\"experimental\",\"properties\":{$right,$left}}"
        pair.Change("api.schema.json", Api("", before, defs.Replace("CHILD_STABILITY", oldStability)),
            Api("", after, defs.Replace("CHILD_STABILITY", newStability)))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.Findings.Where(f -> f.Kind == "property-order-changed"))
        Assert.Equal("/server/ping/result/properties", finding.Path)
        Assert.Equal(canWaive, finding.Waived)
    }

    @Theory
    @InlineData("", true)
    @InlineData("{}", true)
    @InlineData("{\"type\":\"string\"}", true)
    @InlineData("false", false)
    @InlineData("{\"type\":\"integer\"}", false)
    public func DeprecatedPersistedFieldRemovalMustPreserveHistoricalValues(extra string, compatible bool) {
        using let pair = CompatFixturePair()
        let rule = if extra == "" { "" } else { "\"additionalProperties\":$extra," }
        let before = "{\"type\":\"object\",${rule}\"properties\":{" +
            "\"old\":{\"type\":\"string\",\"deprecated\":true,\"x-deprecated-since\":\"2026-09-01\"}}}"
        let after = "{\"type\":\"object\",${rule}\"properties\":{}}"
        pair.Change("session-events.schema.json", Event(before), Event(after))
        let elapsed = FixedCompatClock(DateTimeOffset(2026, 11, 1, 0, 0, 0, TimeSpan.Zero))
        let report = SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, []string{"schema-break-ok"}, elapsed)
        Assert.Empty(report.Errors)
        if compatible {
            Assert.Empty(report.Findings)
        } else {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("/events/example/properties/old", finding.Path)
            Assert.False(finding.Waivable)
        }
    }

    @Theory
    @InlineData("multipleOf", "2", "3")
    @InlineData("pattern", "\"^a$\"", "\"^[ab]$\"")
    @InlineData("x-custom-constraint", "true", "false")
    public func UnmodeledConstraintEditsAreNotInferredSafe(stringKey string, before string, after string) {
        using let pair = CompatFixturePair()
        pair.Change("api.schema.json", Api("{\"type\":\"string\",\"$stringKey\":$before}", "{}"),
            Api("{\"type\":\"string\",\"$stringKey\":$after}", "{}"))
        Assert.Equal("/server/ping/params/$stringKey", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Fact
    public func RefRetargetingIsUnprovenEvenWhenBothTargetsLookEquivalent() {
        using let pair = CompatFixturePair()
        let before = Api("", "{\"$$ref\":\"#/definitions/First\"}",
            "{\"First\":{\"type\":\"string\"},\"Second\":{\"type\":\"string\"}}")
        pair.Change("api.schema.json", before, before.Replace("#/definitions/First", "#/definitions/Second"))
        Assert.Equal("/server/ping/result/$$ref", Assert.Single(pair.Check().BlockingFindings).Path)
    }

    @Fact
    public func StableRemovalRequiresProtocolBumpAndCalendarWindow() {
        using let pair = CompatFixturePair()
        let api = "{\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"stability\":\"stable\",\"deprecated\":true," +
            "\"x-deprecated-since\":\"2026-10-31\",\"result\":{}}}}"
        pair.Change("api.schema.json", api, "{\"server\":{}}")
        Assert.True(pair.Check().HasBlocking)
        pair.WriteCandidate("protocol-version.json", "{\"version\":2}")
        let tooEarly = FixedCompatClock(DateTimeOffset(2026, 12, 30, 0, 0, 0, TimeSpan.Zero))
        let elapsed = FixedCompatClock(DateTimeOffset(2026, 12, 31, 0, 0, 0, TimeSpan.Zero))
        Assert.True(SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string](), tooEarly).HasBlocking)
        Assert.False(SchemaCompat.CheckDirectories(pair.BaseDir, pair.CandDir, Array.Empty[string](), elapsed).HasBlocking)
    }

    @Fact
    public func ComposedChangeCanOnlyBeWaivedForAnExperimentalNonpersistedSurface() {
        using let pair = CompatFixturePair()
        let oldShape = "{\"allOf\":[{\"type\":\"object\"}]}"
        let newShape = "{\"allOf\":[{\"type\":\"array\"}]}"
        pair.Change("api.schema.json", Api("", oldShape).Replace("\"stable\"", "\"experimental\""),
            Api("", newShape).Replace("\"stable\"", "\"experimental\""))
        pair.Change("session-events.schema.json", Event(oldShape), Event(newShape))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal("api.schema.json", Assert.Single(report.WaivedFindings).File)
        Assert.Equal("session-events.schema.json", Assert.Single(report.BlockingFindings).File)
    }

    private func ExtraRuleObject(pattern bool, rule string, properties string) string {
        let extra = if pattern { "\"patternProperties\":{\"^record$\":$rule}" }
                    else { "\"additionalProperties\":$rule" }
        return "{\"type\":\"object\",\"x-stability\":\"experimental\",$extra,\"properties\":{$properties}}"
    }

    @Theory
    @InlineData("", false)
    @InlineData("standalone", true)
    @InlineData("arm-reference", true)
    @InlineData("narrow", true)
    public func MovingAnEquivalentEnvelopeIntoDispatchArmsPreservesTheWireContract(change string, blocks bool) {
        using let pair = CompatFixturePair()
        let arm = "{\"$$ref\":\"#/definitions/Example\"}"
        let envelope = "{\"type\":\"object\",\"required\":[\"id\",\"type\",\"data\"],\"properties\":{" +
            "\"id\":{\"type\":\"string\"},\"type\":{\"type\":\"string\",\"minLength\":1},\"data\":{}}}"
        let fields = "\"properties\":{\"type\":{\"const\":\"example\"},\"data\":{\"type\":\"object\"}}"
        let prefix = "{\"definitions\":{\"SessionEventEnvelope\":$envelope,"
        let use = switch change {
            case "standalone": ",\"Other\":$arm"
            case "arm-reference": ",\"Other\":{\"$$ref\":\"#/definitions/SessionEvent/oneOf/0\"}"
            default: ""
        }
        let before = prefix + "\"SessionEvent\":{\"type\":\"object\",\"required\":[\"id\"]," +
            "\"properties\":{\"id\":{\"type\":\"string\"}},\"oneOf\":[$arm]}," +
            "\"Example\":{\"type\":\"object\",\"required\":[\"type\",\"data\"],$fields}$use}}"
        let ownFields = if change == "narrow" { fields.Replace("\"type\":\"object\"", "\"type\":\"string\"") } else { fields }
        let after = prefix + "\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[$arm]}," +
            "\"Example\":{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}],$ownFields}$use}}"
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocks, report.HasBlocking)
    }

    @Theory
    @InlineData(true, false, true)
    @InlineData(false, false, false)
    @InlineData(true, true, false)
    public func NamedEventUnionWaivesOnlyExclusiveExperimentalEphemeralChanges(pinned bool, referenced bool, waivable bool) {
        using let pair = CompatFixturePair()
        let pinField = if pinned { ",\"ephemeral\":{\"const\":true}" } else { "" }
        let pinRequired = if pinned { ",\"ephemeral\"" } else { "" }
        let branch = "{\"type\":\"object\",\"stability\":\"experimental\",\"required\":[\"type\"$pinRequired]," +
            "\"properties\":{\"type\":{\"const\":\"example\"}$pinField,\"data\":{\"type\":\"string\"}}}"
        let use = if referenced { ",\"Durable\":{\"$$ref\":\"#/$$defs/SessionEvent/oneOf/0\"}" } else { "" }
        let before = "{\"$$defs\":{\"SessionEvent\":{\"oneOf\":[$branch]}$use}}"
        pair.Change("session-events.schema.json", before, before.Replace("\"string\"", "\"integer\""))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(waivable, !report.HasBlocking)
        if waivable { Assert.Single(report.WaivedFindings) }
    }

    @Theory
    @InlineData("", "swap", false)
    @InlineData("#/oneOf/0/properties/data", "swap", true)
    @InlineData("#%2FoneOf%2F0%2Fproperties%2Fdata", "replace", true)
    @InlineData("#/oneOf/0/properties/data", "append", false)
    public func PositionalReferencesKeepTheirEventTag(pointer string, edit string, blocks bool) {
        using let pair = CompatFixturePair()
        let first = "{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"first\"},\"data\":{\"type\":\"string\"}}}"
        let second = first.Replace("\"first\"", "\"second\"").Replace("\"string\"", "\"integer\"")
        let third = first.Replace("\"first\"", "\"third\"")
        let use = if pointer == "" { "" } else { ",\"definitions\":{\"Use\":{\"$$ref\":\"$pointer\"}}" }
        let after = switch edit {
            case "swap": "$second,$first"
            case "replace": "$third,$second"
            default: "$first,$second,$third"
        }
        pair.Change("session-events.schema.json", "{\"oneOf\":[$first,$second]$use}", "{\"oneOf\":[$after]$use}")
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        Assert.Equal(blocks, report.HasBlocking)
        if blocks {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("event-branch-position-changed", finding.Kind)
            Assert.False(finding.Waivable)
        }
    }

    @Theory
    @InlineData("append", false)
    @InlineData("prepend", true)
    @InlineData("duplicate", true)
    public func ComposedEventRecordsCanAppendOnlyDisjointTags(edit string, blocks bool) {
        using let pair = CompatFixturePair()
        let first = "{\"$$ref\":\"#/definitions/First\"}"
        let second = "{\"$$ref\":\"#/definitions/Second\"}"
        let branch = "{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"first\"}}}"
        let before = "{\"definitions\":{\"Envelope\":{\"type\":\"object\",\"required\":[\"type\"]}," +
            "\"First\":$branch,\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[$first]}}}"
        let arms = if edit == "prepend" { "$second,$first" } else { "$first,$second" }
        let next = if edit == "duplicate" { branch } else { branch.Replace("\"first\"", "\"second\"") }
        let after = before.Replace("[$first]", "[$arms]").Replace("\"First\":", "\"Second\":$next,\"First\":")
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check()
        Assert.Empty(report.Errors)
        Assert.Equal(blocks, report.HasBlocking)
    }

    @Theory
    @InlineData("", false, false)
    @InlineData(",\"uniqueItems\":true", false, true)
    @InlineData("", true, true)
    public func EventHistoryArrayAllowsAdditionsOnlyWithoutOtherConstraints(arrayRules string, negate bool, blocks bool) {
        using let pair = CompatFixturePair()
        let item = "{\"$$ref\":\"session-events.schema.json#/definitions/SessionEvent\"}"
        let array = "{\"type\":\"array\",\"items\":$item$arrayRules}"
        let history = if negate { "{\"not\":$array}" } else { array }
        let api = Api("", "{\"type\":\"object\",\"required\":[\"events\"],\"properties\":{\"events\":$history}}")
        pair.Change("api.schema.json", api, api)
        let usage = "{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"assistant.usage\"},\"data\":{\"$$ref\":\"#/definitions/Payload\"}}}"
        let repetition = "{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Envelope\"}]," +
            "\"properties\":{\"type\":{\"const\":\"conversation.repetition.detected\"}}}"
        let first = "{\"$$ref\":\"#/definitions/Usage\"}"
        let second = "{\"$$ref\":\"#/definitions/Repetition\"}"
        let before = "{\"definitions\":{\"Envelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"]}," +
            "\"Payload\":{\"type\":\"object\",\"properties\":{\"model\":{\"type\":\"string\"}}}," +
            "\"Usage\":$usage,\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[$first]}}}"
        let after = before.Replace("\"model\":", "\"content_filter_triggered\":{\"type\":\"boolean\"},\"model\":")
            .Replace("\"Usage\":", "\"Repetition\":$repetition,\"Usage\":").Replace("[$first]", "[$first,$second]")
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check()
        Assert.Empty(report.Errors)
        if blocks {
            Assert.Equal([]string{"/definitions/Payload/properties", "/definitions/SessionEvent/oneOf"},
                report.BlockingFindings.Select(finding -> finding.Path).Order(StringComparer.Ordinal).ToArray())
        } else { Assert.Empty(report.BlockingFindings) }
    }

    @Fact
    public func AddingEventTagIsNotAdditiveThroughAnIncomingNegation() {
        using let pair = CompatFixturePair()
        let branch = "{\"type\":\"object\",\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"first\"}}}"
        let added = branch.Replace("\"first\"", "\"second\"")
        let before = "{\"definitions\":{\"SessionEvent\":{\"oneOf\":[$branch]}},\"events\":{" +
            "\"receipt\":{\"visibility\":\"internal\",\"not\":{\"$$ref\":\"#/definitions/SessionEvent\"}}}}"
        pair.Change("session-events.schema.json", before, before.Replace("[$branch]", "[$branch,$added]"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.BlockingFindings)
        Assert.Equal("/definitions/SessionEvent/oneOf", finding.Path)
        Assert.False(finding.Waivable)
    }

    @Theory
    @InlineData("", ",\"minLength\":3", true)
    @InlineData("", "", false)
    @InlineData(",\"minLength\":3", ",\"minLength\":1", false)
    public func RetainedEventBranchCannotNarrowAnExistingEnvelopeProperty(common string, local string, blocks bool) {
        using let pair = CompatFixturePair()
        let branch = "{\"type\":\"object\",\"properties\":{\"type\":{\"const\":\"example\"}}}"
        let updated = "{\"type\":\"object\",\"properties\":{\"type\":{\"const\":\"example\"},\"agentId\":{\"type\":\"string\"$local}}}"
        let before = "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\",\"required\":[\"type\"]," +
            "\"properties\":{\"type\":{\"type\":\"string\"},\"agentId\":{\"type\":\"string\"$common}}," +
            "\"oneOf\":[$branch]}}}"
        pair.Change("session-events.schema.json", before, before.Replace("[$branch]", "[$updated]"))
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        if blocks {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.Equal("/definitions/SessionEvent/oneOf/example/properties/agentId", finding.Path)
            Assert.False(finding.Waivable)
        } else {
            Assert.Empty(report.BlockingFindings)
        }
    }

    @Theory
    @InlineData(false, false, "integer", true)
    @InlineData(false, false, "string", false)
    @InlineData(true, false, "integer", true)
    @InlineData(true, false, "string", false)
    @InlineData(true, true, "integer", true)
    public func RetainedEventBranchChecksTheCommonRuleAtEachNestedProperty(deeper bool, opaque bool,
                                                                          localType string, blocks bool) {
        using let pair = CompatFixturePair()
        let commonObject = "{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"string\"}}}"
        let localBefore = "{\"type\":\"object\"}"
        let localAfter = "{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"$localType\"}}}"
        let commonData = if deeper {
            if opaque {
                "{\"allOf\":[{\"type\":\"object\",\"properties\":{\"details\":$commonObject}}]}"
            } else { "{\"type\":\"object\",\"additionalProperties\":$commonObject}" }
        } else { commonObject }
        let branchData = if deeper {
            "{\"type\":\"object\",\"properties\":{\"details\":$localBefore}}"
        } else { localBefore }
        let replacement = if deeper {
            "{\"type\":\"object\",\"properties\":{\"details\":$localAfter}}"
        } else { localAfter }
        let branch = "{\"type\":\"object\",\"properties\":{\"type\":{\"const\":\"example\"},\"data\":$branchData}}"
        let before = "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\",\"required\":[\"type\"]," +
            "\"properties\":{\"type\":{\"type\":\"string\"},\"data\":$commonData},\"oneOf\":[$branch]}}}"
        let after = before.Replace("[$branch]", "[${branch.Replace("\"data\":$branchData", "\"data\":$replacement")}]")
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        if blocks {
            let finding = Assert.Single(report.BlockingFindings)
            let nested = if deeper { "/properties/details" } else { "" }
            Assert.Equal("/definitions/SessionEvent/oneOf/example/properties/data$nested/properties/value", finding.Path)
            Assert.False(finding.Waivable)
        } else {
            Assert.Empty(report.BlockingFindings)
        }
    }

    @Theory
    @InlineData("/properties/data", "value", true)
    @InlineData("/properties/data/properties/value", "value", true)
    @InlineData("/properties/data/properties/value", "local", false)
    public func ReferencesToExperimentalPersistedDataBlockOnlySharedEdits(target string, edited string, blocks bool) {
        using let pair = CompatFixturePair()
        let branch = "{\"type\":\"object\",\"stability\":\"experimental\",\"required\":[\"type\",\"ephemeral\"]," +
            "\"properties\":{\"type\":{\"const\":\"preview\"},\"ephemeral\":{\"const\":true}," +
            "\"data\":{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"string\"},\"local\":{\"type\":\"string\"}}}}}"
        let before = "{\"oneOf\":[$branch],\"events\":{\"receipt\":{\"x-stability\":\"experimental\",\"$$ref\":\"#/oneOf/0$target\"}}}"
        let after = before.Replace("\"$edited\":{\"type\":\"string\"}", "\"$edited\":{\"type\":\"integer\"}")
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        if blocks {
            let finding = Assert.Single(report.BlockingFindings)
            Assert.False(finding.Waivable)
            Assert.Contains("/properties/$edited/", finding.Path, StringComparison.Ordinal)
        } else {
            Assert.Empty(report.BlockingFindings)
            Assert.Single(report.WaivedFindings)
        }
    }

    @Theory
    @InlineData(true, true)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(false, false)
    public func PersistedCrossDocumentTargetsCannotUseBreakWaiver(wasPersisted bool, isPersisted bool) {
        using let pair = CompatFixturePair()
        let payload = "{\"x-stability\":\"experimental\",\"$$ref\":\"api.schema.json#/definitions/EventPayload\"}"
        let branch = "{\"type\":\"object\",\"stability\":\"experimental\",\"required\":[\"type\",\"ephemeral\"]," +
            "\"properties\":{\"type\":{\"const\":\"preview\"},\"ephemeral\":{\"const\":EPHEMERAL}," +
            "\"data\":$payload}}"
        let events = "{\"definitions\":{\"SessionEvent\":{\"oneOf\":[$branch]}}}"
        pair.Change("session-events.schema.json", events.Replace("EPHEMERAL", if wasPersisted { "false" } else { "true" }),
            events.Replace("EPHEMERAL", if isPersisted { "false" } else { "true" }))
        let api = "{\"definitions\":{\"EventPayload\":{\"x-stability\":\"experimental\"," +
            "\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/Payload\"}}}"
        pair.Change("api.schema.json", api, api)
        let diagnostics = "{\"definitions\":{\"Payload\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change("lifecycle-diagnostics.schema.json", diagnostics, diagnostics.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        if wasPersisted || isPersisted {
            Assert.False(Assert.Single(report.BlockingFindings, f -> f.File == "lifecycle-diagnostics.schema.json").Waivable)
        } else {
            Assert.Single(report.WaivedFindings)
        }
    }

    @Theory
    @InlineData(true, true)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(false, false)
    public func ReferencedEventRecordsFollowTheirOwnPersistenceClass(wasPersisted bool, isPersisted bool) {
        using let pair = CompatFixturePair()
        let record = "{\"type\":\"object\",\"stability\":\"experimental\"," +
            "\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}],\"required\":[\"ephemeral\"]," +
            "\"properties\":{\"type\":{\"const\":\"preview\"},\"ephemeral\":{\"const\":EPHEMERAL}," +
            "\"data\":{\"x-stability\":\"experimental\",\"$$ref\":\"api.schema.json#/definitions/EventPayload\"}}}"
        let events = "{\"definitions\":{\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"]," +
            "\"properties\":{\"type\":{\"type\":\"string\"},\"ephemeral\":{\"type\":\"boolean\"},\"data\":{}}}," +
            "\"Preview\":$record,\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[{\"$$ref\":\"#/definitions/Preview\"}]}}}"
        pair.Change("session-events.schema.json", events.Replace("EPHEMERAL", if wasPersisted { "false" } else { "true" }),
            events.Replace("EPHEMERAL", if isPersisted { "false" } else { "true" }))
        let api = "{\"definitions\":{\"EventPayload\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change("api.schema.json", api, api.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let payload = report.BlockingFindings.Concat(report.WaivedFindings).Single(f -> f.File == "api.schema.json")
        Assert.Equal(wasPersisted || isPersisted, !payload.Waivable)
        Assert.Equal(!(wasPersisted || isPersisted), report.WaivedFindings.Contains(payload))
    }

    @Theory
    @InlineData(false, true)
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(true, false)
    public func EphemeralArmsReachedThroughDurableDataArePersisted(referencedArms bool, durableUse bool) {
        using let pair = CompatFixturePair()
        let envelope = if referencedArms { "\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}]," } else { "" }
        let preview = "{\"type\":\"object\",\"stability\":\"experimental\",$envelope\"required\":[\"type\",\"ephemeral\",\"data\"]," +
            "\"properties\":{\"type\":{\"const\":\"preview\"},\"ephemeral\":{\"const\":true}," +
            "\"data\":{\"x-stability\":\"experimental\",\"$$ref\":\"api.schema.json#/definitions/EventPayload\"}}}"
        let batchData = if durableUse { "{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/SessionEvent\"}}" } else {
            "{\"type\":\"array\",\"items\":{\"type\":\"string\"}}"
        }
        let batch = "{\"type\":\"object\",\"stability\":\"experimental\",$envelope\"required\":[\"type\",\"data\"]," +
            "\"properties\":{\"type\":{\"const\":\"batch\"},\"data\":$batchData}}"
        let events = if referencedArms {
            "{\"definitions\":{\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"]," +
                "\"properties\":{\"type\":{\"type\":\"string\"},\"ephemeral\":{\"type\":\"boolean\"},\"data\":{}}}," +
                "\"Batch\":$batch,\"Preview\":$preview,\"SessionEvent\":{\"type\":\"object\"," +
                "\"oneOf\":[{\"$$ref\":\"#/definitions/Batch\"},{\"$$ref\":\"#/definitions/Preview\"}]}}}"
        } else {
            "{\"definitions\":{\"SessionEvent\":{\"type\":\"object\",\"required\":[\"type\"],\"oneOf\":[$batch,$preview]}}}"
        }
        pair.Change("session-events.schema.json", events, events)
        let api = "{\"definitions\":{\"EventPayload\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change("api.schema.json", api, api.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let payload = report.BlockingFindings.Concat(report.WaivedFindings).Single(f -> f.File == "api.schema.json")
        Assert.Equal(durableUse, !payload.Waivable)
        Assert.Equal(durableUse, report.BlockingFindings.Contains(payload))
        Assert.Equal(!durableUse, report.WaivedFindings.Contains(payload))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func ReferencedEphemeralRecordsReachedThroughPersistedPayloadArraysArePersisted(durableUse bool) {
        using let pair = CompatFixturePair()
        let preview = "{\"type\":\"object\",\"stability\":\"experimental\"," +
            "\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}],\"required\":[\"ephemeral\"]," +
            "\"properties\":{\"type\":{\"const\":\"preview\"},\"ephemeral\":{\"const\":true}," +
            "\"data\":{\"x-stability\":\"experimental\",\"$$ref\":\"api.schema.json#/definitions/EventPayload\"}}}"
        let items = if durableUse { "{\"$$ref\":\"#/definitions/SessionEvent\"}" } else { "{\"type\":\"string\"}" }
        let events = "{\"events\":{\"batch\":{\"x-stability\":\"experimental\",\"type\":\"object\"," +
            "\"properties\":{\"events\":{\"type\":\"array\",\"items\":$items}}}}," +
            "\"definitions\":{\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"]," +
            "\"properties\":{\"type\":{\"type\":\"string\"},\"ephemeral\":{\"type\":\"boolean\"},\"data\":{}}}," +
            "\"Preview\":$preview,\"SessionEvent\":{\"type\":\"object\",\"oneOf\":[{\"$$ref\":\"#/definitions/Preview\"}]}}}"
        pair.Change("session-events.schema.json", events, events)
        let api = "{\"definitions\":{\"EventPayload\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change("api.schema.json", api, api.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let payload = report.BlockingFindings.Concat(report.WaivedFindings).Single(f -> f.File == "api.schema.json")
        Assert.Equal(durableUse, !payload.Waivable)
        Assert.Equal(durableUse, report.BlockingFindings.Contains(payload))
        Assert.Equal(!durableUse, report.WaivedFindings.Contains(payload))
    }

    @Theory
    @InlineData("api.schema.json", "\"stability\":\"experimental\"")
    @InlineData("api.schema.json", "\"visibility\":\"internal\"")
    @InlineData("session-events.schema.json", "\"stability\":\"experimental\"")
    @InlineData("session-events.schema.json", "\"visibility\":\"internal\"")
    public func EventMarkersOnOrdinaryDeclarationsDoNotRelaxStableUses(file string, marker string) {
        using let pair = CompatFixturePair()
        let before = "{\"definitions\":{\"Foo\":{\"type\":\"object\",$marker," +
            "\"properties\":{\"bar\":{\"$$ref\":\"#/definitions/Bar\"}}}," +
            "\"Bar\":{\"x-stability\":\"experimental\",\"type\":\"string\"}}}"
        pair.Change(file, before, before.Replace("\"string\"", "\"integer\""))

        let report = pair.Check("schema-break-ok")
        Assert.Empty(report.Errors)
        let finding = Assert.Single(report.BlockingFindings)
        Assert.False(finding.Waivable)
        Assert.Empty(report.WaivedFindings)
    }

    @Fact
    public func CannotDemoteStableEventsOrMakePinnedEventsDurable() {
        using let pair = CompatFixturePair()
        let before = "{\"oneOf\":[{\"type\":\"object\",\"stability\":\"stable\",\"required\":[\"type\",\"ephemeral\"]," +
            "\"properties\":{\"type\":{\"const\":\"session.idle\"},\"ephemeral\":{\"const\":true},\"data\":{}}}]}"
        let after = before.Replace("\"stable\"", "\"experimental\"").Replace("[\"type\",\"ephemeral\"]", "[\"type\"]")
        pair.Change("session-events.schema.json", before, after)
        let report = pair.Check("schema-break-ok")
        Assert.Contains(report.BlockingFindings, f -> f.Kind == "stability-lowered")
        Assert.Contains(report.BlockingFindings, f -> f.Kind == "event-persistence-changed")
        Assert.Empty(report.WaivedFindings)
    }

    @Fact
    public func PersistedReceiptCanAddAnOptionalFieldButCannotWidenOne() {
        using let pair = CompatFixturePair()
        let before = Event("{\"type\":\"object\",\"visibility\":\"internal\",\"properties\":{\"id\":{\"type\":\"string\"}}}")
        pair.Change("session-events.schema.json", before, before.Replace("\"id\":", "\"checkpoint\":{\"type\":\"boolean\"},\"id\":"))
        Assert.False(pair.Check().HasBlocking)
        pair.Change("session-events.schema.json", before, before.Replace("\"string\"", "[\"string\",\"null\"]"))
        let report = pair.Check("schema-break-ok")
        let finding = Assert.Single(report.BlockingFindings)
        Assert.False(finding.Waivable)
        Assert.Equal("experimental", finding.Stability)
    }

    private func ExperimentalParent(childStability string, referenced bool) (string, string) {
        let cycle = if referenced { "\"loop\":{\"$$ref\":\"#/definitions/Record\"}," } else { "" }
        let record = "{\"type\":\"object\",\"x-stability\":\"experimental\",\"required\":[\"id\"]," +
            "\"properties\":{${cycle}\"id\":{\"type\":\"string\",\"x-stability\":\"$childStability\"}}}"
        if referenced {
            return ("{\"x-stability\":\"experimental\",\"$$ref\":\"#/definitions/Record\"}", "{\"Record\":$record}")
        }
        return (record, "{}")
    }

    private func Api(parameters string, result string, definitions string = "{}") string {
        let param = if parameters == "" { "" } else { "\"params\":$parameters," }
        return "{\"definitions\":$definitions,\"server\":{\"ping\":{\"rpcMethod\":\"ping\",\"stability\":\"stable\",${param}\"result\":$result}}}"
    }

    private func Event(shape string) string -> "{\"events\":{\"example\":$shape}}"

    private async func RunCompat(dir string, args []string) Task[ChildProcessResult] {
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = dir
        options.Arguments.Add(typeof(SchemaCompat).Assembly.Location)
        options.Arguments.Add("compat")
        options.Arguments.AddRange(args)
        options.EnvironmentVariables["GITHUB_PR_LABELS"] = ""
        options.Timeout = TimeSpan.FromMinutes(2)
        return await ChildProcessRunner.RunAsync(options)
    }

    private async func Git(dir string, args []string) Task[string] {
        let options = ChildProcessOptions("git")
        options.WorkingDirectory = dir
        options.Arguments.AddRange(args)
        options.Timeout = TimeSpan.FromMinutes(2)
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.True(result.ExitCode == 0, result.StderrUtf8)
        return result.StdoutUtf8
    }
}

internal class CompatFixturePair : IDisposable {
    private let temp TestTempDirectory = TestTempDirectory("compat")
    internal prop BaseDir string
    internal prop CandDir string

    internal init() {
        BaseDir = temp.ChildPath("base")
        CandDir = temp.ChildPath("candidate")
        let _ = Directory.CreateDirectory(BaseDir)
        let _ = Directory.CreateDirectory(CandDir)
        Change("protocol-version.json", "{\"version\":1}", "{\"version\":1}")
        for file in []string{"api.schema.json", "session-events.schema.json", "lifecycle-diagnostics.schema.json"} {
            Change(file, "{}", "{}")
        }
    }

    internal func Change(file string, before string, after string) {
        File.WriteAllText(Path.Combine(BaseDir, file), before)
        WriteCandidate(file, after)
    }

    internal func WriteCandidate(file string, after string) {
        File.WriteAllText(Path.Combine(CandDir, file), after)
    }

    internal func Check(label string = "") CompatReport -> SchemaCompat.CheckDirectories(BaseDir, CandDir, []string{label})

    public func Dispose() { temp.Dispose() }
}

internal class FixedCompatClock : TimeProvider {
    private let utc DateTimeOffset
    internal init(utc DateTimeOffset) { this.utc = utc }
    public override func GetUtcNow() DateTimeOffset -> utc
}
