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

function Read-InitialRestore {
    begin { $restoreState = 'waiting' }
    process {
        $_
        $marker = $null
        if ($_ -cmatch 'Determining projects to restore\.\.\.') {
            if ($restoreState -eq 'waiting') { $marker = 'start'; $restoreState = 'active' }
            else { $restoreState = 'done' }
        } elseif ($restoreState -eq 'active' -and $_ -cmatch 'Restored |projects are up-to-date for restore\.') {
            $marker = 'end'
        } elseif ($_ -cmatch ' -> ') {
            $restoreState = 'done'
        }
        if ($marker) {
            try {
                $timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                Add-Content -LiteralPath $metricsPath -Encoding utf8 -Value "{`"restore`":`"$marker`",`"at`":$timestamp}"
            } catch {
                Write-Warning "Unable to record CI restore telemetry."
            }
        }
    }
}

$sampler = $null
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
    if ($metricsPath) {
        try {
            $sdk = (dotnet --version 2>$null | Out-String).Trim()
            $image = "$env:ImageOS-$env:ImageVersion"
            if ($sdk -cnotmatch '^[0-9][A-Za-z0-9.+-]{0,47}$') { $sdk = '' }
            if ($image -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$') { $image = '' }
            Add-Content -LiteralPath $metricsPath -Encoding utf8 -Value "{`"sdk`":`"$sdk`",`"image`":`"$image`"}"
            if ($IsWindows) {
                $activityPath = Join-Path (Get-Location).Path 'artifacts/ci-metrics/activity.txt'
                Set-Content -LiteralPath $activityPath -Value '' -NoNewline
                $sampler = Start-Job -ArgumentList $PID, $activityPath -ScriptBlock {
                    param($root, $activityPath)
                    while (Get-Process -Id $root -ErrorAction SilentlyContinue) {
                        $timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                        try {
                            $processes = @{}
                            foreach ($row in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine -OperationTimeoutSec 3 -ErrorAction Stop) {
                                $processes[[int]$row.ProcessId] = $row
                            }
                            $active = @{}
                            foreach ($row in $processes.Values) {
                                $label = switch ($row.Name) {
                                    'ilc.exe' { 'ilc' }
                                    'crossgen2.exe' { 'crossgen' }
                                    'dotnet.exe' {
                                        # Inspect only activity classes; never write command lines.
                                        $command = $row.CommandLine -replace '^(?:"[^"]+"|\S+)\s+', ''
                                        switch -Regex ($command) {
                                            '^(exec )?"?[^"]*[/\\]ilc\.dll(?:"|\s|$)' { 'ilc'; break }
                                            '^(exec )?"?[^"]*[/\\]crossgen2\.dll(?:"|\s|$)' { 'crossgen'; break }
                                            '^"?[^"]*[/\\]Galaxy\.(SchemaGen|SettingsGen)\.dll(?:"|\s|$)' { 'generator'; break }
                                            '^msbuild\s.* -t:IlcCompile(\s|$)' { 'aot_fixture'; break }
                                            '^build\s+"?Galaxy\.slnx(?:"|\s|$)' { break }
                                            '^(build|publish)\s' {
                                                if ($command -match '(testchildfixture|galaxy-runtime)\.gsproj' -and $command -match ' -c debug(\s|$)') { 'clock_fixture' }
                                                elseif ($command -match 'PublishAot=true') { 'aot_fixture' }
                                                else { 'jit_fixture' }
                                            }
                                        }
                                    }
                                }
                                if (-not $label) { continue }
                                $child = [int]$row.ProcessId
                                for ($i = 0; $i -lt 64 -and $child -ne $root -and $processes.ContainsKey($child); $i++) {
                                    $child = [int]$processes[$child].ParentProcessId
                                }
                                if ($child -eq $root) { $active[$label] = $true }
                            }
                            Add-Content -LiteralPath $activityPath -Encoding utf8 -Value "$timestamp $($active.Keys -join ' ')" -ErrorAction Stop
                        } catch {
                            # Leave a gap rather than writing an empty sample on collection failure.
                        }
                        Start-Sleep -Seconds 2
                    }
                }
            }
        } catch {
            Write-Warning "Unable to initialize CI build activity telemetry."
        }
    }
}

try {
Write-CiPhase identity
$TargetRid = $env:TARGET_RID
if ([string]::IsNullOrWhiteSpace($TargetRid)) {
    throw "TARGET_RID environment variable is required."
}
if ($TargetRid -cnotmatch '^[a-z0-9]+(-[a-z0-9]+)+$') {
    throw "Invalid TARGET_RID."
}

$PublishForms = @(foreach ($form in @("aot", "r2r")) {
    $selection = [Environment]::GetEnvironmentVariable("RUN_PUBLISH_$($form.ToUpperInvariant())")
    if ($null -eq $selection) { $selection = $env:RUN_PUBLISH }
    if ($null -eq $selection) { $selection = "true" }
    if ($selection -ceq "true") { $form }
    elseif ($selection -cne "false") { throw "Publish selection for $form must be true or false." }
})
$BinRoot = Join-Path "artifacts/bin" $TargetRid

$RunnerMode = if ([string]::IsNullOrWhiteSpace($env:RUNNER_MODE)) { "native" } else { $env:RUNNER_MODE }
if ($PublishForms.Count -gt 0) {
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
    $buildArgs = @('Galaxy.slnx', '-c', 'Release') + $MsbuildVersionArgs +
        @("-p:GalaxyGitCommit=$CommitSha", "-p:GalaxyCiRunId=$CiRunId", '--nologo')
    if ($metricsPath) { dotnet build @buildArgs | Read-InitialRestore }
    else { dotnet build @buildArgs }
    if ($LASTEXITCODE -ne 0) { throw "dotnet build failed with exit code $LASTEXITCODE" }

    Write-CiPhase catalog
    Write-Host "==> Verifying the interface string catalog and compiled test map"
    dotnet run --project tools/Galaxy.StringCatalog -c Release --no-build -- verify
    if ($LASTEXITCODE -ne 0) { throw "String catalog verification failed with exit code $LASTEXITCODE" }

    Write-CiPhase test
    $testWorkers = 1
    Write-Host "==> Running dotnet test Galaxy.slnx (Release; $testWorkers MSBuild test worker(s))"
    $testFilter = @()
    switch -CaseSensitive ($env:CI_CLEAN_BUILD_TIER) {
        { [string]::IsNullOrEmpty($_) -or $_ -ceq "full" } { }
        "secondary" {
            python ci/verify_test_tiers.py --record secondary
            if ($LASTEXITCODE -ne 0) { throw "Clean-build tier discovery did not match." }
            $selection = python ci/verify_test_tiers.py --secondary-filter
            if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($selection)) {
                throw "Could not load the clean-build tier filter."
            }
            $testFilter = @("--filter", $selection)
        }
        default { throw "Unknown clean-build tier." }
    }
    Get-ChildItem -Path "test" -Directory | ForEach-Object {
        $tr = Join-Path $_.FullName "TestResults"
        if (Test-Path $tr) { Remove-Item -Recurse -Force $tr }
    }

    $prevGitCommit = $env:GalaxyGitCommit
    $prevExpectedRunId = $env:GALAXY_EXPECTED_CI_RUN_ID
    $prevExpectedVersion = $env:GALAXY_EXPECTED_VERSION
    $env:GalaxyGitCommit = $CommitSha
    $env:GALAXY_EXPECTED_CI_RUN_ID = $CiRunId
    $env:GALAXY_EXPECTED_VERSION = $EffectiveVersion
    try {
        dotnet test Galaxy.slnx -c Release --no-build "-m:$testWorkers" `
            @testFilter `
            --blame-hang-timeout 10m --blame-hang-dump-type none `
            --logger "trx;LogFileName=results-$TargetRid.trx" `
            --nologo
        $testExitCode = $LASTEXITCODE
    } finally {
        $env:GalaxyGitCommit = $prevGitCommit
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

if (Test-Path -LiteralPath $BinRoot) { Remove-Item -LiteralPath $BinRoot -Recurse -Force }
if ($PublishForms.Count -eq 0) {
    Write-Host "==> Skipping executable publish and verification for $TargetRid."
    Write-CiPhase done
    return
}

$PublishRoots = @{}
$FormDirs = @{}
foreach ($form in $PublishForms) {
    $PublishRoots[$form] = Join-Path (Get-Location).Path "out/publish-$form-$TargetRid"
    $FormDirs[$form] = Join-Path $BinRoot $form
    if (Test-Path -LiteralPath $PublishRoots[$form]) {
        Remove-Item -LiteralPath $PublishRoots[$form] -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $FormDirs[$form] | Out-Null
}
$BinaryNames = @("galaxy-runtime", "galaxy", "IdentityProbe")

function Publish-Executable {
    param(
        [string]$ProjectPath,
        [string]$AssemblyName
    )

    foreach ($form in $PublishForms) {
        $publishRoot = $PublishRoots[$form]
        $output = Join-Path $publishRoot "out/$AssemblyName"
        $destination = $FormDirs[$form]
        $formArgs = @(if ($form -eq "aot") {
            "-p:PublishAot=true"
        } else {
            @("--self-contained", "true", "-p:PublishReadyToRun=true", "-p:PublishSingleFile=true",
              "-p:IncludeNativeLibrariesForSelfExtract=true", "-p:EnableCompressionInSingleFile=true")
        })
        Write-CiPhase "${form}:$AssemblyName"
        Write-Host "==> Publishing $AssemblyName ($TargetRid, $form)"
        dotnet publish $ProjectPath -c Release -r $TargetRid `
            @MsbuildVersionArgs @formArgs `
            "-p:GalaxyBuildRid=$TargetRid" "-p:GalaxyGitCommit=$CommitSha" "-p:GalaxyCiRunId=$CiRunId" `
            -p:UseArtifactsOutput=true "-p:ArtifactsPath=$publishRoot" -o $output --nologo
        if ($LASTEXITCODE -ne 0) { throw "$form publish failed for $AssemblyName ($TargetRid)" }

        $src = Join-Path $output "$AssemblyName.exe"
        $dst = Join-Path $destination "$AssemblyName-$TargetRid-$form.exe"
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "Expected $form executable at $src" }
        Copy-Item -LiteralPath $src -Destination $dst -Force
        if ($AssemblyName -eq "galaxy-runtime") {
            foreach ($notice in @("QuickJS-LICENSE.txt", "UNICODE-LICENSE.txt")) {
                Copy-Item -LiteralPath (Join-Path $output $notice) -Destination $destination -Force
            }
            if ($form -eq "r2r") {
                Copy-Item -LiteralPath (Join-Path $output "galaxy_ecma_regex.dll") -Destination $destination -Force
            }
        }
    }
}

Publish-Executable -ProjectPath "src\galaxy-runtime\galaxy-runtime.gsproj" -AssemblyName "galaxy-runtime"
Publish-Executable -ProjectPath "src\Galaxy.Cli\Galaxy.Cli.gsproj" -AssemblyName "galaxy"
Publish-Executable -ProjectPath "tools\IdentityProbe\IdentityProbe.gsproj" -AssemblyName "IdentityProbe"

Write-CiPhase verify
foreach ($root in $PublishRoots.Values) {
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}

Write-Host "==> Staging third-party notices for selected publish forms"
$noticeFiles = @("NOTICE")
if (Test-Path -LiteralPath "docs\licenses" -PathType Container) {
    foreach ($license in (Get-ChildItem -LiteralPath "docs\licenses" -File)) {
        $noticeFiles += Join-Path "docs\licenses" $license.Name
    }
}
foreach ($dir in $FormDirs.Values) {
    foreach ($notice in $noticeFiles) {
        $destination = Join-Path $dir $notice
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        Copy-Item -LiteralPath $notice -Destination $destination -Force
    }
}

Write-Host "==> Verifying third-party notices in selected publish forms"
foreach ($dir in $FormDirs.Values) {
    foreach ($notice in $noticeFiles) {
        $destination = Join-Path $dir $notice
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
            throw "Missing third-party notice $destination"
        }
    }
}

Write-Host "==> Verifying Authenticode status is NotSigned for all published executables"
function Published-ExecutablePath([string]$Form, [string]$BinaryName) {
    Join-Path $FormDirs[$Form] "$BinaryName-$TargetRid-$Form.exe"
}

foreach ($form in $PublishForms) {
    foreach ($binary in $BinaryNames) {
        $exe = Published-ExecutablePath $form $binary
        $sig = Get-AuthenticodeSignature -FilePath $exe
        Write-Host "  $exe -> $($sig.Status)"
        if ($sig.Status -ne 'NotSigned') {
            throw "Expected Authenticode status NotSigned for $exe, but got '$($sig.Status)'."
        }
    }
}

function Verify-BinaryIdentity {
    param(
        [string]$Form,
        [string]$BinaryName,
        [string[]]$ExtraArgs = @()
    )

    $exe = Published-ExecutablePath $Form $BinaryName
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
    foreach ($form in $PublishForms) {
        Verify-BinaryIdentity -Form $form -BinaryName "IdentityProbe"
        Verify-BinaryIdentity -Form $form -BinaryName "galaxy" -ExtraArgs @("--build-identity")
        Verify-BinaryIdentity -Form $form -BinaryName "galaxy-runtime" -ExtraArgs @("--build-identity")
        & (Published-ExecutablePath $form "IdentityProbe") --ecma-regex-smoke
        if ($LASTEXITCODE -ne 0) { throw "Staged ECMAScript regex smoke failed for $TargetRid ($form)." }
    }

    Write-Host "==> Smoke-running published galaxy-runtime and galaxy executables"
    foreach ($form in $PublishForms) {
        Verify-WrapperDiagnostic (Published-ExecutablePath $form "galaxy-runtime")
        & (Published-ExecutablePath $form "galaxy")
        if ($LASTEXITCODE -ne 0) { throw "galaxy $form failed with $LASTEXITCODE" }
    }
}

Write-Host "==> Completed $TargetRid ($RunnerMode) successfully."
Write-CiPhase done
} finally {
    if ($sampler) {
        try { Remove-Job -Job $sampler -Force -ErrorAction Stop }
        catch { Write-Warning "Unable to stop CI build activity telemetry." }
    }
}
