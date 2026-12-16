[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'

$agentRoot = Join-Path $PSScriptRoot 'agent'
$releaseRoot = $PSScriptRoot
$releasePath = Join-Path $releaseRoot 'release.json'
$agentManifestPath = Join-Path $releaseRoot 'agent-artifacts.json'

function Read-Utf8Json([string]$Path) {
    Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

if (!(Test-Path -LiteralPath $releasePath -PathType Leaf)) { throw 'RELEASE_MANIFEST_MISSING' }
if (!(Test-Path -LiteralPath $agentManifestPath -PathType Leaf)) { throw 'AGENT_ARTIFACT_MANIFEST_MISSING' }

$release = Read-Utf8Json $releasePath
$agentManifest = Read-Utf8Json $agentManifestPath

if ($release.PipeName -cne 'WeChat-Agent-Production') { throw 'RELEASE_PIPE_CONFIGURATION_INVALID' }
if ($release.AgentRoot -cne $agentRoot) { throw 'AGENT_ROOT_CONFIGURATION_INVALID' }
if ((Get-FileHash -LiteralPath $agentManifestPath -Algorithm SHA256).Hash -cne $release.AgentManifestSha256) {
    throw 'AGENT_MANIFEST_HASH_MISMATCH'
}
if ($agentManifest.Commit -cne $release.AgentMainSha -or
    $agentManifest.PairedCommit -cne $release.RuntimeMainSha -or
    $agentManifest.Entry -cne 'dist/production-agent-receiver.js') {
    throw 'AGENT_MANIFEST_METADATA_MISMATCH'
}

$entry = Join-Path $agentRoot 'dist\production-agent-receiver.js'
if ($release.AgentEntry -cne $entry -or !(Test-Path -LiteralPath $release.AgentWorkingDirectory -PathType Container)) {
    throw 'AGENT_ENTRY_OR_WORKING_DIRECTORY_INVALID'
}
$configModule = Join-Path $agentRoot 'dist\config.js'
$dotenv = $release.AgentDotenv
$packageLock = Join-Path $agentRoot 'package-lock.json'
$packageJson = Join-Path $agentRoot 'package.json'
$baseProfilePath = $release.BaseProfile
$overridesPath = $release.ImageOverrides

foreach ($path in @($release.Node, $entry, $configModule, $dotenv, $packageLock, $packageJson, $baseProfilePath, $overridesPath)) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw ('AGENT_DEPENDENCY_MISSING ' + $path) }
}
if ((Get-FileHash -LiteralPath $packageLock -Algorithm SHA256).Hash -cne $agentManifest.PackageLockSha256 -or
    (Get-FileHash -LiteralPath $packageJson -Algorithm SHA256).Hash -cne $agentManifest.PackageJsonSha256) {
    throw 'AGENT_DEPENDENCY_LOCK_DIFFERS_FROM_BUILD'
}

$rootPrefix = [IO.Path]::GetFullPath($agentRoot).TrimEnd('\', '/') + '\'
foreach ($item in $agentManifest.Artifacts) {
    $artifactPath = [IO.Path]::GetFullPath((Join-Path $agentRoot $item.Name))
    if (!$artifactPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'INVALID_AGENT_ARTIFACT_PATH' }
    $file = Get-Item -LiteralPath $artifactPath -ErrorAction SilentlyContinue
    if (!$file -or $file.PSIsContainer -or $file.Length -ne $item.Size -or
        (Get-FileHash -LiteralPath $artifactPath -Algorithm SHA256).Hash -cne $item.Sha256) {
        throw ('AGENT_DIST_ARTIFACT_MISMATCH ' + $item.Name)
    }
}

$baseProfile = Read-Utf8Json $baseProfilePath
$imageOverrides = Read-Utf8Json $overridesPath

$values = @{}
foreach ($prop in $baseProfile.AgentEnvironment.PSObject.Properties) {
    $values[$prop.Name] = [string]$prop.Value
}
foreach ($prop in $imageOverrides.AgentEnvironment.PSObject.Properties) {
    $values[$prop.Name] = [string]$prop.Value
}
if (![string]::IsNullOrWhiteSpace($baseProfile.ImageModel)) {
    $values['OPENAI_IMAGE_MODEL'] = [string]$baseProfile.ImageModel
}

# Enforce fixed Google Flow & .env bindings so .env cannot leave generation disabled.
$values['WECHAT_GFLOW_IMAGE_ENABLED'] = '1'
$values['WECHAT_GFLOW_EXECUTABLE'] = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.local\bin\gflow.exe'
$values['WECHAT_GFLOW_PROFILE'] = 'default'
$values['GFLOW_CLI_BROWSER_PROXY'] = 'http://127.0.0.1:7897'
$values['DOTENV_CONFIG_PATH'] = $dotenv

$gflow = $values['WECHAT_GFLOW_EXECUTABLE']
if (![IO.Path]::IsPathRooted($gflow) -or [IO.Path]::GetExtension($gflow) -ine '.exe' -or
    !(Test-Path -LiteralPath $gflow -PathType Leaf)) {
    throw 'GFLOW_EXECUTABLE_MISSING'
}
if (!$CheckOnly) {
    & $gflow --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'GFLOW_EXECUTABLE_FAILED' }
}

$proxy = [uri]$values['GFLOW_CLI_BROWSER_PROXY']
if (!$proxy.IsAbsoluteUri -or $proxy.Host -ne '127.0.0.1' -or $proxy.Scheme -ne 'http') {
    throw 'GFLOW_PROXY_CONFIGURATION_INVALID'
}
$listener = @(Get-NetTCPConnection -State Listen -LocalPort $proxy.Port -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::1') })
if (!$listener.Count) {
    throw ('GFLOW_PROXY_NOT_LISTENING PORT=' + $proxy.Port)
}

$probe = @'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
const url = pathToFileURL(process.argv[2])
const { config, validateChatConfig } = await import(url.href)
const dependencies = createRequire(url)
for (const name of ['dotenv', 'jimp']) dependencies.resolve(name)
let chat = 'PASS'
try { validateChatConfig() } catch { chat = 'INVALID' }
let index = 'INVALID'
try {
  const records = JSON.parse(readFileSync(config.generatedGroupImageFilePath, 'utf8'))
  if (Array.isArray(records)) index = 'READABLE'
} catch (error) {
  if (error.code === 'ENOENT') index = 'NOT_YET_CREATED'
}
console.log(JSON.stringify({
  chat,
  index,
  vision: config.openAiImageModel && config.imageAdmissionEnabled && config.imageSemanticAdmissionEnabled ? 'PASS' : 'INVALID',
  flow: config.googleFlowImageEnabled === true && config.googleFlowProfile === 'default'
    && config.googleFlowExecutable === process.env.WECHAT_GFLOW_EXECUTABLE
    && process.env.GFLOW_CLI_BROWSER_PROXY === 'http://127.0.0.1:7897' ? 'PASS' : 'INVALID',
  flowHome: process.env.GFLOW_CLI_HOME || '',
  imageModel: config.openAiImageModel || '',
  dotenvPath: process.env.DOTENV_CONFIG_PATH || ''
}))
'@

$previous = @{}
Push-Location -LiteralPath $release.AgentWorkingDirectory
try {
    foreach ($name in $values.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, [string]$values[$name], 'Process')
    }

    $result = $probe | & $release.Node --input-type=module - $configModule 2>$null
    if ($LASTEXITCODE -ne 0 -or !$result) { throw 'AGENT_CONFIG_PROBE_FAILED' }
    $checks = ($result | Select-Object -Last 1) | ConvertFrom-Json

    $flowHome = if ($checks.flowHome) { [IO.Path]::GetFullPath($checks.flowHome) } else {
        Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ffroliva\gflow-cli'
    }
    $profileRoot = Join-Path $flowHome 'profile_default'
    $localAuthMaterial = @(
        'Default\Network\Cookies', 'Default\Cookies', 'Cookies' | ForEach-Object {
            Get-Item -LiteralPath (Join-Path $profileRoot $_) -ErrorAction SilentlyContinue
        } | Where-Object { !$_.PSIsContainer -and $_.Length -gt 0 }
    )
    if (!$localAuthMaterial.Count) { throw 'GFLOW_DEFAULT_PROFILE_LOCAL_STATE_MISSING' }

    Write-Output ('AGENT_MAIN_SHA=' + $release.AgentMainSha)
    Write-Output ('AGENT_MAIN_ENTRY=' + $entry)
    Write-Output ('AGENT_WORKING_DIRECTORY=' + $release.AgentWorkingDirectory)
    Write-Output ('AGENT_ARTIFACTS=PASS FILES=' + @($agentManifest.Artifacts).Count)
    Write-Output ('CHAT_CONFIG=' + $checks.chat + ' VISION_CONFIG=' + $checks.vision + ' IMAGE_MODEL=' + $checks.imageModel)
    Write-Output ('GFLOW_CONFIG=' + $checks.flow + ' GFLOW_PROFILE=default GFLOW_PROXY=LISTENING PORT=' + $proxy.Port)
    Write-Output ('GENERATED_IMAGE_INDEX=' + $checks.index)

    if ($checks.chat -cne 'PASS' -or $checks.vision -cne 'PASS' -or $checks.flow -cne 'PASS' -or
        $checks.index -ceq 'INVALID') {
        throw 'AGENT_CONFIGURATION_INVALID'
    }

    $pipeBusy = Test-Path -LiteralPath ('\\.\pipe\' + $release.PipeName)
    $existingAgents = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -like '*production-agent-receiver.js*' -and $_.CommandLine -like ('*' + $release.PipeName + '*')
    })
    Write-Output ('AGENT_PIPE=' + $(if ($pipeBusy) { 'IN_USE' } else { 'AVAILABLE' }) + ' EXISTING_AGENT_COUNT=' + $existingAgents.Count)

    if ($CheckOnly) {
        Write-Output ('AGENT_CHECK_ONLY=PASS PAIR=' + $release.PairId)
        return
    }

    if ($pipeBusy -or $existingAgents.Count -gt 0) {
        throw 'DUPLICATE_AGENT_BLOCKED_EXIT_EXISTING_AGENT_FIRST'
    }

    Write-Output ('STARTING_MAIN_AGENT ENTRY=' + $entry + ' PIPE=' + $release.PipeName)
    & $release.Node $entry $release.PipeName 'real'
    exit $LASTEXITCODE
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
    Pop-Location
}
