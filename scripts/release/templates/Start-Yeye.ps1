[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Agent','Runtime')][string]$Component,
    [switch]$Rollback,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$release = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release.json') -Raw -Encoding utf8 | ConvertFrom-Json
$root = $PSScriptRoot
if ($Rollback) {
    $rollbackManifest = [string]$release.Rollback.ReleaseManifest
    if ((Get-FileHash -LiteralPath $rollbackManifest -Algorithm SHA256).Hash -cne $release.Rollback.ReleaseManifestSha256) {
        throw 'ROLLBACK_MANIFEST_HASH_MISMATCH'
    }
    $root = Split-Path -Parent $rollbackManifest
    $release = Get-Content -LiteralPath $rollbackManifest -Raw -Encoding utf8 | ConvertFrom-Json
}

$names = 'DOUBAO_TTS_ENABLED','DOUBAO_TTS_API_KEY','DOUBAO_TTS_MODEL_ID','DOUBAO_TTS_VOICE_ID'
$previous = @{}
foreach ($name in $names) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

# The inner launchers apply these profiles after inheriting the environment.
# Keep TTS configuration in this entry point and secret material in the Agent session.
foreach ($path in $release.BaseProfile, $release.ImageOverrides) {
    $profile = Get-Content -LiteralPath $path -Raw -Encoding utf8 | ConvertFrom-Json
    foreach ($section in $profile.AgentEnvironment, $profile.HookEnvironment) {
        if ($section -and @($section.PSObject.Properties.Name | Where-Object { $_ -in $names }).Count) {
            throw 'TTS_SETTINGS_MUST_NOT_BE_IN_SHARED_LAUNCH_PROFILES'
        }
    }
}

function Test-LegacyRollbackRequiresUtf8Host([string]$ScriptPath) {
    if ($PSVersionTable.PSEdition -cne 'Desktop') { return $false }
    $bytes = [IO.File]::ReadAllBytes($ScriptPath)
    $hasUtf8Bom = $bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191
    if ($hasUtf8Bom) { return $false }
    foreach ($b in $bytes) {
        if ($b -ge 128) { return $true }
    }
    return $false
}

function Find-StableUtf8PowerShell {
    $candidates = @(
        (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell\7\pwsh.exe'),
        (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Microsoft\WindowsApps\pwsh.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -notmatch '[\\/]\.cache[\\/]codex-runtimes[\\/]' -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    $cmd = Get-Command pwsh.exe -All -ErrorAction SilentlyContinue | Where-Object {
        $_.Source -and $_.Source -notmatch '[\\/]\.cache[\\/]codex-runtimes[\\/]'
    } | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}

$secureKey = $null
try {
    $env:DOUBAO_TTS_ENABLED = '1'
    if ($Component -ieq 'Runtime') {
        foreach ($name in $names | Select-Object -Skip 1) {
            [Environment]::SetEnvironmentVariable($name, [NullString]::Value, 'Process')
        }
        Write-Output ('TTS_RUNTIME=ENABLED KEY=ABSENT PAIR=' + $release.PairId)
    } else {
        $env:DOUBAO_TTS_MODEL_ID = 'doubao-seed-tts-3.0'
        if ([string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_VOICE_ID)) {
            $env:DOUBAO_TTS_VOICE_ID = 'multi_male_yangguangqingnian_v3_uranus_bigtts'
        }
        if ($CheckOnly) {
            # The non-starting configuration probe does not require a TTS key.
            [Environment]::SetEnvironmentVariable('DOUBAO_TTS_API_KEY', [NullString]::Value, 'Process')
        } else {
            if ([IO.Directory]::GetFiles('\\.\pipe\') -contains ('\\.\pipe\' + $release.PipeName)) {
                throw 'PRODUCTION_AGENT_PIPE_IN_USE'
            }
            if ([string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_API_KEY)) {
                $secureKey = Read-Host '输入椰椰豆包 TTS API Key' -AsSecureString
                $env:DOUBAO_TTS_API_KEY = [Net.NetworkCredential]::new('', $secureKey).Password.Trim()
                if ([string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_API_KEY)) { throw 'DOUBAO_TTS_API_KEY_EMPTY' }
            }
        }
        Write-Output ('TTS_AGENT=ENABLED KEY_MODE=SESSION_OR_NO_ECHO_PROMPT PAIR=' + $release.PairId)
    }

    $entry = Join-Path $root ('Start-Release' + $Component + '.ps1')
    if ($Rollback -and (Test-LegacyRollbackRequiresUtf8Host $entry)) {
        $utf8Host = Find-StableUtf8PowerShell
        if (!$utf8Host) {
            throw 'LEGACY_ROLLBACK_SCRIPT_REQUIRES_UTF8_POWERSHELL'
        }
        $hostArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $entry)
        if ($CheckOnly) { $hostArgs += '-CheckOnly' }
        & $utf8Host @hostArgs
        if ($LASTEXITCODE -ne 0) {
            if ($CheckOnly) { throw ('LEGACY_ROLLBACK_CHECKONLY_FAILED EXIT=' + $LASTEXITCODE) }
            exit $LASTEXITCODE
        }
    } elseif ($CheckOnly) {
        & $entry -CheckOnly
    } else {
        & $entry
        if ($Component -ieq 'Agent') { exit $LASTEXITCODE }
    }
} finally {
    foreach ($name in $names) {
        if ($null -eq $previous[$name]) {
            [Environment]::SetEnvironmentVariable($name, [NullString]::Value, 'Process')
        } else {
            [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
        }
    }
    if ($secureKey) { $secureKey.Dispose() }
}
