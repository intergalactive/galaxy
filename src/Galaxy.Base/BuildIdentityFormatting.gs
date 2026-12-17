package Galaxy.Base

import System
import System.IO
import System.Text
import System.Text.Json

public shared class BuildIdentityFormatting {
    public func ToJson() string {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream)
        writer.WriteStartObject()
        writer.WriteString("organizationName", BuildIdentity.OrganizationName)
        writer.WriteString("packageName", BuildIdentity.PackageName)
        writer.WriteString("versionPrefix", BuildIdentity.VersionPrefix)
        writer.WriteString("version", BuildIdentity.Version)
        writer.WriteString("commit", BuildIdentity.Commit)
        writer.WriteString("rid", BuildIdentity.Rid)
        writer.WriteString("buildForm", BuildIdentity.BuildForm)
        writer.WriteString("ciRunId", BuildIdentity.CiRunId)
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(stream.ToArray())
    }

    public func ToKeyValues() string {
        return "organizationName=${BuildIdentity.OrganizationName}\n" +
               "packageName=${BuildIdentity.PackageName}\n" +
               "versionPrefix=${BuildIdentity.VersionPrefix}\n" +
               "version=${BuildIdentity.Version}\n" +
               "commit=${BuildIdentity.Commit}\n" +
               "rid=${BuildIdentity.Rid}\n" +
               "buildForm=${BuildIdentity.BuildForm}\n" +
               "ciRunId=${BuildIdentity.CiRunId}"
    }
}
