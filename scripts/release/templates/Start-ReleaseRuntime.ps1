[CmdletBinding()]
param([switch]$CheckOnly, [string]$TestGroupId)

$ErrorActionPreference = 'Stop'
$releaseRoot = $PSScriptRoot
$releasePath = Join-Path $releaseRoot 'release.json'

function Read-Utf8Json([string]$Path) {
    Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Read-KeyValueFile([string]$Path) {
    $map = @{}
    foreach ($line in Get-Content -LiteralPath $Path -Encoding UTF8) {
        $trimmed = $line.Trim()
        if ($trimmed.Length -eq 0) { continue }
        $index = $trimmed.IndexOf('=')
        if ($index -le 0) { continue }
        $map[$trimmed.Substring(0, $index)] = $trimmed.Substring($index + 1)
    }
    $map
}

$release = Read-Utf8Json $releasePath
if ($release.PipeName -cne 'WeChat-Agent-Production') { throw 'RELEASE_PIPE_CONFIGURATION_INVALID' }

# The Runtime release carries the acceptance-candidate manifest produced by the
# packager (manifest.txt + freeze.txt). Its hash and source commit are the only
# authority; a stale or re-packed directory fails closed here.
$manifestName = if ($release.PSObject.Properties.Name -contains 'RuntimeManifestFile' -and $release.RuntimeManifestFile) { $release.RuntimeManifestFile } else { 'release-artifacts.json' }
$runtimeManifestPath = Join-Path $release.RuntimeRoot $manifestName
if (!(Test-Path -LiteralPath $runtimeManifestPath -PathType Leaf)) { throw ('RUNTIME_MANIFEST_MISSING ' + $runtimeManifestPath) }
if ((Get-FileHash -LiteralPath $runtimeManifestPath -Algorithm SHA256).Hash -cne $release.RuntimeManifestSha256) {
    throw 'RUNTIME_MANIFEST_HASH_MISMATCH'
}

$runtimeManifest = Read-KeyValueFile $runtimeManifestPath
$runtimeCommit = if ($runtimeManifest.ContainsKey('CreatedFromCommit')) { $runtimeManifest['CreatedFromCommit'] } else { $runtimeManifest['Commit'] }
if ($runtimeCommit -cne $release.RuntimeMainSha) { throw ('RUNTIME_MANIFEST_COMMIT_MISMATCH ' + $runtimeCommit) }
if ($runtimeManifest['CandidateType'] -cne 'ACCEPTANCE_CANDIDATE') { throw 'RUNTIME_MANIFEST_NOT_ACCEPTANCE_CANDIDATE' }
$runtimeArtifactCount = [int]$runtimeManifest['ArtifactCount']
if ($runtimeArtifactCount -lt 16) { throw ('RUNTIME_MANIFEST_ARTIFACT_COUNT_INVALID ' + $runtimeArtifactCount) }

$freezeName = if ($release.PSObject.Properties.Name -contains 'RuntimeFreezeFile' -and $release.RuntimeFreezeFile) { $release.RuntimeFreezeFile } else { 'freeze.txt' }
$freezePath = Join-Path $release.RuntimeRoot $freezeName
if (!(Test-Path -LiteralPath $freezePath -PathType Leaf)) { throw 'RUNTIME_FREEZE_MISSING' }
if ((Get-FileHash -LiteralPath $freezePath -Algorithm SHA256).Hash -cne $release.RuntimeFreezeSha256) {
    throw 'RUNTIME_FREEZE_HASH_MISMATCH'
}

$agentManifestPath = Join-Path $releaseRoot 'agent-artifacts.json'
if ((Get-FileHash -LiteralPath $agentManifestPath -Algorithm SHA256).Hash -cne $release.AgentManifestSha256) {
    throw 'RELEASE_MANIFEST_HASH_MISMATCH'
}
$agentManifest = Read-Utf8Json $agentManifestPath
if ($agentManifest.Commit -cne $release.AgentMainSha -or
    $agentManifest.PairedCommit -cne $release.RuntimeMainSha -or
    $agentManifest.Entry -cne 'dist/production-agent-receiver.js') {
    throw 'RELEASE_PAIR_MISMATCH'
}

$entry = Join-Path $release.RuntimeRoot 'WeixinHook.UI.exe'
if (!(Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'RUNTIME_RELEASE_PATH_INVALID' }

$baseProfile = Read-Utf8Json $release.BaseProfile
$imageOverrides = Read-Utf8Json $release.ImageOverrides
$values = @{}
foreach ($prop in $baseProfile.HookEnvironment.PSObject.Properties) { $values[$prop.Name] = [string]$prop.Value }
foreach ($prop in $imageOverrides.HookEnvironment.PSObject.Properties) { $values[$prop.Name] = [string]$prop.Value }
if ($TestGroupId) { $values['WECHAT_GROUP_IMAGE_GENERATION_GROUPS'] = $TestGroupId.Trim() }

$groupScope = [string]$values['WECHAT_GROUP_IMAGE_GENERATION_GROUPS']
if ([string]::IsNullOrWhiteSpace($groupScope)) { throw 'AUTHORIZED_GROUP_SCOPE_MISSING' }
if ($values['WECHAT_IMAGE_ADMISSION_ENABLED'] -cne '1' -or $values['WECHAT_IMAGE_SEMANTIC_ADMISSION_ENABLED'] -cne '1') {
    throw 'RUNTIME_IMAGE_ADMISSION_CONFIGURATION_INVALID'
}

$account = Join-Path $values['WECHAT_MEDIA_CACHE_ROOT'] $values['WECHAT_MEDIA_ACCOUNT_DIR']
if (!(Test-Path -LiteralPath (Join-Path $account 'msg\attach') -PathType Container)) { throw 'RUNTIME_MEDIA_LAYOUT_MISSING' }
$imageDir = [string]$values['WECHAT_GFLOW_IMAGE_DIRECTORY']
if (![IO.Path]::IsPathRooted($imageDir) -or !(Test-Path -LiteralPath $imageDir -PathType Container)) {
    throw 'RUNTIME_IMAGE_DIRECTORY_MISSING'
}

$agents = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -like '*production-agent-receiver.js*' -and $_.CommandLine -like ('*' + $release.PipeName + '*')
})
$hooks = @(Get-CimInstance Win32_Process -Filter "Name='WeixinHook.UI.exe'")
$pipeReady = Test-Path -LiteralPath ('\\.\pipe\' + $release.PipeName)

Write-Output ('RUNTIME_MAIN_SHA=' + $release.RuntimeMainSha)
Write-Output ('RUNTIME_ARTIFACTS=PASS FILES=' + $runtimeArtifactCount)
Write-Output ('AUTHORIZED_GROUP_SCOPE=' + $groupScope)
Write-Output ('RUNTIME_PIPE_PRESENT=' + $pipeReady + ' HOOK_UI_COUNT=' + $hooks.Count + ' AGENT_COUNT=' + $agents.Count)

if ($CheckOnly) {
    Write-Output ('RUNTIME_CHECK_ONLY=PASS PAIR=' + $release.PairId)
    return
}

if ($hooks.Count -gt 0) { throw 'MANUAL_CLOSE_CURRENT_HOOK_UI_REQUIRED' }
$expectedAgentEntry = [IO.Path]::GetFullPath($release.AgentEntry)
if (!$pipeReady -or $agents.Count -ne 1 -or
    $agents[0].CommandLine.IndexOf($expectedAgentEntry, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw ('START_MAIN_PRODUCTION_AGENT_FIRST EXPECTED=' + $expectedAgentEntry)
}

$previous = @{}
try {
    foreach ($name in $values.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, [string]$values[$name], 'Process')
    }
    $hook = Start-Process -FilePath $entry -WorkingDirectory $release.RuntimeRoot -WindowStyle Normal -PassThru
    Write-Output ('RELEASE_HOOK_UI_STARTED PID=' + $hook.Id + ' PAIR=' + $release.PairId)
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
