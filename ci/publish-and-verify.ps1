$ErrorActionPreference = 'Stop'

function Write-CiPhase([string]$Name) {
    if ($metricsPath) {
        try {
            $timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
            Write-Host "ci-phase: $Name $timestamp"
            Add-Content -LiteralPath $metricsPath -Encoding utf8 -Value "{`"phase`":`"$Name`",`"at`":$timestamp}"
        } catch {
            Write-Warning "Unable to record CI phase telemetry."
        }
    }
}

$metricsPath = $null
if ($env:CI_METRICS -eq '1') {
    try {
        $null = New-Item -ItemType Directory -Force -Path 'artifacts/ci-metrics'
        $metricsPath = 'artifacts/ci-metrics/phases.jsonl'
        $packageCache = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path $HOME '.nuget/packages' }
        $cache = if ((Test-Path -LiteralPath $packageCache) -and (Get-ChildItem -LiteralPath $packageCache | Select-Object -First 1)) { 'warm' } else { 'cold' }
        Set-Content -LiteralPath $metricsPath -Encoding utf8 -Value "{`"cache`":`"$cache`"}"
    } catch {
        $metricsPath = $null
        Write-Warning "Unable to initialize CI phase telemetry."
    }
}

Write-CiPhase identity
$TargetRid = $env:TARGET_RID
if ([string]::IsNullOrWhiteSpace($TargetRid)) {
    throw "TARGET_RID environment variable is required."
}

$RunnerMode = if ([string]::IsNullOrWhiteSpace($env:RUNNER_MODE)) { "native" } else { $env:RUNNER_MODE }
if ($env:RUN_PUBLISH -cne "false") {
    $HostRid = (dotnet msbuild src\galaxy-runtime\galaxy-runtime.gsproj -nologo -nr:false -getProperty:NETCoreSdkRuntimeIdentifier | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $TargetRid -ne $HostRid) {
        throw "Cannot publish for $TargetRid from ${HostRid}: the ECMAScript regex engine requires a native runner."
    }
}
$CiRunId = if (-not [string]::IsNullOrWhiteSpace($env:CI_RUN_ID)) {
    $env:CI_RUN_ID
} elseif (-not [string]::IsNullOrWhiteSpace($env:GITHUB_RUN_ID)) {
    $env:GITHUB_RUN_ID
} else {
    "local"
}
$ExpectedSha = if (-not [string]::IsNullOrWhiteSpace($env:EXPECTED_SHA)) {
    $env:EXPECTED_SHA
} else {
    $env:GITHUB_SHA
}

$GitHead = (git -c "safe.directory=*" rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) {
    throw "git rev-parse HEAD failed."
}
if (-not [string]::IsNullOrWhiteSpace($ExpectedSha) -and $GitHead -ne $ExpectedSha) {
    throw "git rev-parse HEAD ($GitHead) does not match EXPECTED_SHA ($ExpectedSha)."
}
$CommitSha = if (-not [string]::IsNullOrWhiteSpace($ExpectedSha)) { $ExpectedSha } else { $GitHead }

[xml]$VersionProps = Get-Content -Path "version.props"
$VersionPrefix = ($VersionProps.Project.PropertyGroup.VersionPrefix | Select-Object -First 1).Trim()
if ([string]::IsNullOrWhiteSpace($VersionPrefix)) {
    throw "Could not parse <VersionPrefix> from version.props."
}

$MsbuildVersionArgs = @()
if (-not [string]::IsNullOrWhiteSpace($env:GalaxyVersionSuffix)) {
    $MsbuildVersionArgs += "-p:GalaxyVersionSuffix=$($env:GalaxyVersionSuffix)"
}
if (-not [string]::IsNullOrWhiteSpace($env:Version)) {
    $MsbuildVersionArgs += "-p:Version=$($env:Version)"
}

$EffectiveVersion = (dotnet msbuild src\Galaxy.Base\Galaxy.Base.gsproj -nologo -nr:false @MsbuildVersionArgs -getProperty:Version | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($EffectiveVersion)) {
    throw "Could not resolve effective MSBuild Version."
}

Write-Host "==> Target RID: $TargetRid | Mode: $RunnerMode | VersionPrefix: $VersionPrefix | Version: $EffectiveVersion | Commit: $CommitSha | CI Run: $CiRunId"

if ($RunnerMode -eq "native") {
    Write-CiPhase build
    Write-Host "==> Building Galaxy.slnx (Release)"
    dotnet build Galaxy.slnx -c Release `
        @MsbuildVersionArgs `
        "-p:GalaxyGitCommit=$CommitSha" `
        "-p:GalaxyCiRunId=$CiRunId" `
        --nologo
    if ($LASTEXITCODE -ne 0) { throw "dotnet build failed with exit code $LASTEXITCODE" }

    Write-CiPhase catalog
    Write-Host "==> Verifying the interface string catalog and compiled test map"
    dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- verify
    if ($LASTEXITCODE -ne 0) { throw "String catalog verification failed with exit code $LASTEXITCODE" }

    Write-CiPhase test
    Write-Host "==> Running dotnet test Galaxy.slnx (Release)"
    Get-ChildItem -Path "test" -Directory | ForEach-Object {
        $tr = Join-Path $_.FullName "TestResults"
        if (Test-Path $tr) { Remove-Item -Recurse -Force $tr }
    }

    $prevExpectedRunId = $env:GALAXY_EXPECTED_CI_RUN_ID
    $prevExpectedVersion = $env:GALAXY_EXPECTED_VERSION
    $env:GALAXY_EXPECTED_CI_RUN_ID = $CiRunId
    $env:GALAXY_EXPECTED_VERSION = $EffectiveVersion
    try {
        dotnet test Galaxy.slnx -c Release --no-build -m:1 `
            --blame-hang-timeout 10m --blame-hang-dump-type none `
            --logger "trx;LogFileName=results-$TargetRid.trx" `
            --nologo
        $testExitCode = $LASTEXITCODE
    } finally {
        $env:GALAXY_EXPECTED_CI_RUN_ID = $prevExpectedRunId
        $env:GALAXY_EXPECTED_VERSION = $prevExpectedVersion
    }

    if ($testExitCode -eq 0) { Write-CiPhase test_evidence } else { Write-CiPhase failed:test }
    $TrxOutDir = Join-Path "artifacts" (Join-Path "trx" $TargetRid)
    New-Item -ItemType Directory -Force -Path $TrxOutDir | Out-Null

    $trxCount = 0
    foreach ($project in Get-ChildItem -Path "test" -Directory) {
        $results = Join-Path $project.FullName "TestResults"
        if (!(Test-Path $results -PathType Container)) { continue }
        foreach ($trx in Get-ChildItem -Path $results -Filter "*.trx" -File) {
            $dest = Join-Path $TrxOutDir "$($project.Name)-results-$TargetRid.trx"
            Copy-Item -Path $trx.FullName -Destination $dest -Force
            $trxCount++
        }
        if ($testExitCode -ne 0) {
            foreach ($sequence in Get-ChildItem -Path $results -Filter "Sequence_*.xml" -File -Recurse) {
                $dest = Join-Path $TrxOutDir "$($project.Name)-$($sequence.Name)"
                Copy-Item -Path $sequence.FullName -Destination $dest -Force
            }
        }
    }
    if ($testExitCode -ne 0) {
        throw "dotnet test failed with exit code $testExitCode (available diagnostics staged)."
    }
    if ($trxCount -eq 0) {
        throw "No TRX files were produced on native leg $TargetRid."
    }
    Write-Host "==> Collected $trxCount TRX file(s) into $TrxOutDir"
}

if ($env:RUN_PUBLISH -ceq 'false') {
    Write-Host "==> Skipping executable publish and verification for $TargetRid."
    Write-CiPhase done
    return
}

$AotDir = Join-Path "artifacts" (Join-Path "bin" (Join-Path $TargetRid "aot"))
$R2rDir = Join-Path "artifacts" (Join-Path "bin" (Join-Path $TargetRid "r2r"))
New-Item -ItemType Directory -Force -Path $AotDir | Out-Null
New-Item -ItemType Directory -Force -Path $R2rDir | Out-Null

function Publish-Executable {
    param(
        [string]$ProjectPath,
        [string]$ProjectDirName,
        [string]$AssemblyName
    )

    $repoRoot = (Get-Location).Path
    $aotRoot = Join-Path $repoRoot "out\publish-aot-$TargetRid"
    $r2rRoot = Join-Path $repoRoot "out\publish-r2r-$TargetRid"
    $aotOut = Join-Path $aotRoot "out\$AssemblyName"
    $r2rOut = Join-Path $r2rRoot "out\$AssemblyName"

    Write-CiPhase "aot:$AssemblyName"
    Write-Host "==> Publishing $AssemblyName ($TargetRid, aot)"
    dotnet publish $ProjectPath -c Release -r $TargetRid `
        @MsbuildVersionArgs `
        -p:PublishAot=true `
        "-p:GalaxyBuildRid=$TargetRid" `
        "-p:GalaxyGitCommit=$CommitSha" `
        "-p:GalaxyCiRunId=$CiRunId" `
        -p:UseArtifactsOutput=true `
        "-p:ArtifactsPath=$aotRoot" `
        -o $aotOut `
        --nologo
    if ($LASTEXITCODE -ne 0) { throw "NativeAOT publish failed for $AssemblyName ($TargetRid)" }

    $aotSrc = Join-Path $aotOut "$AssemblyName.exe"
    $aotDst = Join-Path $AotDir "$AssemblyName-$TargetRid-aot.exe"
    if (-not (Test-Path $aotSrc)) { throw "Expected NativeAOT executable at $aotSrc" }
    Copy-Item -Path $aotSrc -Destination $aotDst -Force

    Write-CiPhase "r2r:$AssemblyName"
    Write-Host "==> Publishing $AssemblyName ($TargetRid, r2r)"
    dotnet publish $ProjectPath -c Release -r $TargetRid `
        @MsbuildVersionArgs `
        --self-contained true `
        -p:PublishReadyToRun=true `
        -p:PublishSingleFile=true `
        -p:IncludeNativeLibrariesForSelfExtract=true `
        -p:EnableCompressionInSingleFile=true `
        "-p:GalaxyBuildRid=$TargetRid" `
        "-p:GalaxyGitCommit=$CommitSha" `
        "-p:GalaxyCiRunId=$CiRunId" `
        -p:UseArtifactsOutput=true `
        "-p:ArtifactsPath=$r2rRoot" `
        -o $r2rOut `
        --nologo
    if ($LASTEXITCODE -ne 0) { throw "ReadyToRun publish failed for $AssemblyName ($TargetRid)" }

    $r2rSrc = Join-Path $r2rOut "$AssemblyName.exe"
    $r2rDst = Join-Path $R2rDir "$AssemblyName-$TargetRid-r2r.exe"
    if (-not (Test-Path $r2rSrc)) { throw "Expected ReadyToRun executable at $r2rSrc" }
    Copy-Item -Path $r2rSrc -Destination $r2rDst -Force

    if ($AssemblyName -eq "galaxy-runtime") {
        foreach ($notice in @("QuickJS-LICENSE.txt", "UNICODE-LICENSE.txt")) {
            Copy-Item -Path (Join-Path $aotOut $notice) -Destination $AotDir -Force
            Copy-Item -Path (Join-Path $r2rOut $notice) -Destination $R2rDir -Force
        }
        Copy-Item -Path (Join-Path $r2rOut "galaxy_ecma_regex.dll") -Destination $R2rDir -Force
    }
}

Publish-Executable -ProjectPath "src\galaxy-runtime\galaxy-runtime.gsproj" -ProjectDirName "galaxy-runtime" -AssemblyName "galaxy-runtime"
Publish-Executable -ProjectPath "src\Galaxy.Cli\Galaxy.Cli.gsproj" -ProjectDirName "Galaxy.Cli" -AssemblyName "galaxy"
Publish-Executable -ProjectPath "tools\IdentityProbe\IdentityProbe.gsproj" -ProjectDirName "IdentityProbe" -AssemblyName "IdentityProbe"

Write-CiPhase verify
$outAot = Join-Path (Get-Location).Path "out\publish-aot-$TargetRid"
$outR2r = Join-Path (Get-Location).Path "out\publish-r2r-$TargetRid"
if (Test-Path $outAot) { Remove-Item -Recurse -Force $outAot }
if (Test-Path $outR2r) { Remove-Item -Recurse -Force $outR2r }

Write-Host "==> Staging third-party notices for both published forms"
$noticeFiles = @("NOTICE")
if (Test-Path -LiteralPath "docs\licenses" -PathType Container) {
    foreach ($license in (Get-ChildItem -LiteralPath "docs\licenses" -File)) {
        $noticeFiles += Join-Path "docs\licenses" $license.Name
    }
}
foreach ($dir in @($AotDir, $R2rDir)) {
    foreach ($notice in $noticeFiles) {
        $destination = Join-Path $dir $notice
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        Copy-Item -LiteralPath $notice -Destination $destination -Force
    }
}

Write-Host "==> Verifying third-party notices in both published forms"
foreach ($dir in @($AotDir, $R2rDir)) {
    foreach ($notice in $noticeFiles) {
        $destination = Join-Path $dir $notice
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
            throw "Missing third-party notice $destination"
        }
    }
}

Write-Host "==> Verifying Authenticode status is NotSigned for all published executables"
$publishedExes = @(
    (Join-Path $AotDir "galaxy-runtime-$TargetRid-aot.exe"),
    (Join-Path $AotDir "galaxy-$TargetRid-aot.exe"),
    (Join-Path $AotDir "IdentityProbe-$TargetRid-aot.exe"),
    (Join-Path $R2rDir "galaxy-runtime-$TargetRid-r2r.exe"),
    (Join-Path $R2rDir "galaxy-$TargetRid-r2r.exe"),
    (Join-Path $R2rDir "IdentityProbe-$TargetRid-r2r.exe")
)

foreach ($exe in $publishedExes) {
    $sig = Get-AuthenticodeSignature -FilePath $exe
    Write-Host "  $exe -> $($sig.Status)"
    if ($sig.Status -ne 'NotSigned') {
        throw "Expected Authenticode status NotSigned for $exe, but got '$($sig.Status)'."
    }
}

function Verify-BinaryIdentity {
    param(
        [string]$Form,
        [string]$BinaryName,
        [string[]]$ExtraArgs = @()
    )

    $dir = if ($Form -eq "aot") { $AotDir } else { $R2rDir }
    $exe = Join-Path $dir "$BinaryName-$TargetRid-$Form.exe"
    $raw = (& $exe @ExtraArgs)
    if ($LASTEXITCODE -ne 0) { throw "$BinaryName ($Form) exited with $LASTEXITCODE" }
    $jsonText = ($raw -join "").Trim()
    Write-Host "==> $BinaryName ($Form): $jsonText"
    $obj = $jsonText | ConvertFrom-Json

    if ($obj.organizationName -ne "intergalactive") { throw "organizationName mismatch: $($obj.organizationName)" }
    if ($obj.packageName -ne "Galaxy") { throw "packageName mismatch: $($obj.packageName)" }
    if ($obj.versionPrefix -ne $VersionPrefix) { throw "versionPrefix mismatch: $($obj.versionPrefix) != $VersionPrefix" }
    if ($obj.version -ne $EffectiveVersion) { throw "version mismatch: $($obj.version) != $EffectiveVersion" }
    if ($obj.commit -ne $CommitSha) { throw "commit mismatch: $($obj.commit) != $CommitSha" }
    if ($obj.rid -ne $TargetRid) { throw "rid mismatch: $($obj.rid) != $TargetRid" }
    if ($obj.buildForm -ne $Form) { throw "buildForm mismatch: $($obj.buildForm) != $Form" }
    if ($obj.ciRunId -ne $CiRunId) { throw "ciRunId mismatch: $($obj.ciRunId) != $CiRunId" }
}

function Verify-WrapperDiagnostic {
    param([string]$Executable)

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new($Executable)
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $stdout = [System.IO.MemoryStream]::new()
    $stderr = [System.IO.MemoryStream]::new()
    $process = [System.Diagnostics.Process]::Start($startInfo)
    try {
        $stdoutTask = $process.StandardOutput.BaseStream.CopyToAsync($stdout)
        $stderrTask = $process.StandardError.BaseStream.CopyToAsync($stderr)
        $process.WaitForExit()
        $stdoutTask.GetAwaiter().GetResult()
        $stderrTask.GetAwaiter().GetResult()
        $text = [System.Text.Encoding]::UTF8.GetString($stderr.ToArray())
        $expected = "galaxy-runtime: --data-dir is required" + [Environment]::NewLine
        if ($process.ExitCode -ne 1 -or $stdout.Length -ne 0 -or
            -not [string]::Equals($text, $expected, [StringComparison]::Ordinal)) {
            throw "$Executable missing --data-dir smoke failed (exit $($process.ExitCode), $($stdout.Length) stdout bytes). stderr=[$text]"
        }
    } finally {
        $process.Dispose()
        $stdout.Dispose()
        $stderr.Dispose()
    }
}

if ($RunnerMode -eq "native") {
    foreach ($form in @("aot", "r2r")) {
        Verify-BinaryIdentity -Form $form -BinaryName "IdentityProbe"
        Verify-BinaryIdentity -Form $form -BinaryName "galaxy" -ExtraArgs @("--build-identity")
        Verify-BinaryIdentity -Form $form -BinaryName "galaxy-runtime" -ExtraArgs @("--build-identity")
        $dir = if ($form -eq "aot") { $AotDir } else { $R2rDir }
        & (Join-Path $dir "IdentityProbe-$TargetRid-$form.exe") --ecma-regex-smoke
        if ($LASTEXITCODE -ne 0) { throw "Staged ECMAScript regex smoke failed for $TargetRid ($form)." }
    }

    Write-Host "==> Smoke-running published galaxy-runtime and galaxy executables"
    Verify-WrapperDiagnostic (Join-Path $AotDir "galaxy-runtime-$TargetRid-aot.exe")
    & (Join-Path $AotDir "galaxy-$TargetRid-aot.exe")
    if ($LASTEXITCODE -ne 0) { throw "galaxy aot failed with $LASTEXITCODE" }
    Verify-WrapperDiagnostic (Join-Path $R2rDir "galaxy-runtime-$TargetRid-r2r.exe")
    & (Join-Path $R2rDir "galaxy-$TargetRid-r2r.exe")
    if ($LASTEXITCODE -ne 0) { throw "galaxy r2r failed with $LASTEXITCODE" }
}

Write-Host "==> Completed $TargetRid ($RunnerMode) successfully."
Write-CiPhase done
