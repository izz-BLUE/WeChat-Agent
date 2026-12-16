[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ReleaseDir,
    [Parameter(Mandatory)][string]$PreviousReleaseDir,
    [Parameter(Mandatory)][string]$EvidenceDir,
    [string]$Node = (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'nodejs\node.exe'),
    [string]$FixtureRoot
)

$ErrorActionPreference = 'Stop'
function Get-RegularDirectory([string]$Name) {
    $item = Get-Item -LiteralPath $Name
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'EXPECTED_REAL_DIRECTORY'
    }
    $item.FullName
}

$release = Get-RegularDirectory $ReleaseDir
$previous = Get-RegularDirectory $PreviousReleaseDir
$evidence = Get-RegularDirectory $EvidenceDir
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $release 'release.json') | ConvertFrom-Json
if ($manifest.PairId -cne (Split-Path -Leaf $release) -or $manifest.PairId -notmatch '^[a-z0-9][a-z0-9-]{10,95}$') {
    throw 'RELEASE_PAIR_ID_INVALID'
}

if ($FixtureRoot) {
    $fixture = Get-RegularDirectory $FixtureRoot
    $tempRoot = (Get-RegularDirectory ([IO.Path]::GetTempPath())).TrimEnd('\')
    if ((Split-Path -Parent $fixture) -ine $tempRoot -or (Split-Path -Leaf $fixture) -notmatch '^yeye-release-desktop-fixture-[a-f0-9]+$' -or
        $manifest.ReleaseKind -cne 'ISOLATED_CANDIDATE' -or !$manifest.IsolatedCandidate) {
        throw 'INVALID_DESKTOP_FIXTURE'
    }
    $desktop = Get-RegularDirectory (Join-Path $fixture 'desktop')
    $startup = Get-RegularDirectory (Join-Path $fixture 'startup')
} else {
    if ($manifest.IsolatedCandidate -or $manifest.ReleaseKind -cne 'FINAL_DISK_RELEASE' -or
        (Split-Path -Parent $release) -ine (Split-Path -Parent $previous)) {
        throw 'ONLY_FORMAL_RELEASE_CAN_UPDATE_REAL_DESKTOP'
    }
    $desktop = Get-RegularDirectory ([Environment]::GetFolderPath('Desktop'))
    $startup = Get-RegularDirectory (Join-Path $env:LOCALAPPDATA 'WeChatAgent\startup')
}

function Confirm-Acceptance {
    & $Node (Join-Path $PSScriptRoot 'test-slim-release.mjs') entry-gate --release $release --previous-release $previous --evidence $evidence
    if ($LASTEXITCODE -ne 0) { throw 'RELEASE_ACCEPTANCE_REQUIRED' }
}

$wrapper = Join-Path $startup 'Start-YeyeAgent.ps1'
$agentFile = Join-Path $desktop '椰椰Agent.lnk'
$hookFile = Join-Path $desktop '椰椰Hook.lnk'
$liveFiles = @($wrapper, $agentFile, $hookFile)
foreach ($file in $liveFiles) {
    $item = Get-Item -LiteralPath $file
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'EXPECTED_REGULAR_ENTRY_FILE' }
}

$oldHookEntry = Join-Path $previous 'Start-Yeye.ps1'
$newHookEntry = Join-Path $release 'Start-Yeye.ps1'
$shell = New-Object -ComObject WScript.Shell
function Read-Link([string]$file) {
    $link = $shell.CreateShortcut($file)
    [ordered]@{ Target = $link.TargetPath; Args = $link.Arguments; Working = $link.WorkingDirectory
        Icon = $link.IconLocation; Hotkey = $link.Hotkey; Style = $link.WindowStyle; Description = $link.Description }
}
function Same-Fields($a, $b) { ($a | ConvertTo-Json -Compress) -ceq ($b | ConvertTo-Json -Compress) }
function Get-Hash([string]$file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
function Confirm-CheckOnly([string]$file) {
    $lines = @(& $manifest.PowerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $file -CheckOnly)
    if ($LASTEXITCODE -ne 0 -or $lines -cnotcontains ('AGENT_CHECK_ONLY=PASS PAIR=' + $manifest.PairId)) {
        throw 'DPAPI_WRAPPER_CHECKONLY_FAILED'
    }
}

Confirm-Acceptance
$beforeAgent = Read-Link $agentFile
$beforeHook = Read-Link $hookFile
if ($beforeAgent.Working -ine $previous -or $beforeHook.Working -ine $previous -or
    !$beforeAgent.Args.Contains('"' + $wrapper + '"') -or
    !$beforeHook.Args.Contains('"' + $oldHookEntry + '"') -or
    $beforeHook.Args -notmatch '(?:^|\s)-Component\s+Runtime(?:\s|$)') {
    throw 'CURRENT_ENTRIES_NOT_BOUND_TO_PREVIOUS_PAIR'
}

$raw = [IO.File]::ReadAllText($wrapper, [Text.UTF8Encoding]::new($false, $true))
$entryLine = '(?m)^(?<prefix>[ \t]*\$releaseEntry\s*=\s*Join-Path[ \t]+)''' + [regex]::Escape($previous) +
    '''(?=[ \t]+''Start-Yeye\.ps1''[ \t]*\r?$)'
$pattern = [regex]::new($entryLine)
if ($pattern.Matches($raw).Count -ne 1) { throw 'WRAPPER_RELEASE_PATH_NOT_UNIQUE' }
# Replace only the recognized path literal. Preserve all user values and DPAPI code.
$next = $pattern.Replace($raw, [Text.RegularExpressions.MatchEvaluator]{
    param($hit)
    $hit.Groups['prefix'].Value + '''' + $release.Replace("'", "''") + ''''
}, 1)
$bytes = [IO.File]::ReadAllBytes($wrapper)
if ($bytes.Length -ge 2 -and (($bytes[0] -eq 255 -and $bytes[1] -eq 254) -or
    ($bytes[0] -eq 254 -and $bytes[1] -eq 255))) { throw 'EXPECTED_UTF8_AGENT_WRAPPER' }
# Always write UTF-8 with BOM so Windows PowerShell 5.1 and PowerShell 7 both decode Chinese text safely.
$encoding = [Text.UTF8Encoding]::new($true, $true)
$priorHashes = @($liveFiles | ForEach-Object { Get-Hash $_ })

$backupRoot = Join-Path $startup 'backups'
if (!(Test-Path -LiteralPath $backupRoot)) { New-Item -ItemType Directory -Path $backupRoot | Out-Null }
$backupRoot = Get-RegularDirectory $backupRoot
$backup = Join-Path $backupRoot $manifest.PairId
if (Test-Path -LiteralPath $backup) { throw 'ENTRY_BACKUP_EXISTS' }
New-Item -ItemType Directory -Path $backup | Out-Null
foreach ($file in $liveFiles) { Copy-Item -LiteralPath $file -Destination $backup }
$staged = Join-Path $backup 'Start-YeyeAgent.staged.ps1'
[IO.File]::WriteAllText($staged, $next, $encoding)
Confirm-CheckOnly $staged
for ($i = 0; $i -lt $liveFiles.Count; $i++) {
    if ((Get-Hash $liveFiles[$i]) -cne $priorHashes[$i]) { throw 'ENTRY_CHANGED_DURING_PRECHECK' }
}
$expectedAgent = Read-Link $agentFile
$expectedAgent.Target = [string]$manifest.PowerShell
$expectedAgent.Working = $release
$expectedHook = Read-Link $hookFile
$expectedHook.Target = [string]$manifest.PowerShell
$expectedHook.Args = $expectedHook.Args.Replace('"' + $oldHookEntry + '"', '"' + $newHookEntry + '"')
$expectedHook.Working = $release

try {
    [IO.File]::Replace($staged, $wrapper, (Join-Path $backup 'Start-YeyeAgent.before-swap.ps1'))
    $link = $shell.CreateShortcut($agentFile)
    $link.TargetPath = $expectedAgent.Target
    $link.WorkingDirectory = $expectedAgent.Working
    $link.Save()
    $link = $shell.CreateShortcut($hookFile)
    $link.TargetPath = $expectedHook.Target
    $link.Arguments = $expectedHook.Args
    $link.WorkingDirectory = $expectedHook.Working
    $link.Save()
    $afterAgent = Read-Link $agentFile
    $afterHook = Read-Link $hookFile
    if (!(Same-Fields $afterAgent $expectedAgent) -or !(Same-Fields $afterHook $expectedHook) -or
        [IO.File]::ReadAllText($wrapper, [Text.UTF8Encoding]::new($true, $true)) -cne $next) { throw 'DESKTOP_ENTRY_READBACK_FAILED' }
    Confirm-CheckOnly $wrapper
    Confirm-Acceptance
    $readbackJson = ([ordered]@{ Result = 'PASS'; PairId = $manifest.PairId; Fixture = [bool]$FixtureRoot;
        BeforeAgent = $beforeAgent; BeforeHook = $beforeHook; AfterAgent = $afterAgent; AfterHook = $afterHook } |
        ConvertTo-Json -Depth 5) + "`n"
    [IO.File]::WriteAllText((Join-Path $backup 'desktop-readback.json'), $readbackJson, [Text.UTF8Encoding]::new($false))
    'DESKTOP_ENTRY_READBACK=PASS'
} catch {
    $failure = $_
    for ($i = 0; $i -lt $liveFiles.Count; $i++) {
        Copy-Item -LiteralPath (Join-Path $backup (Split-Path -Leaf $liveFiles[$i])) -Destination $liveFiles[$i] -Force
        if ((Get-Hash $liveFiles[$i]) -cne $priorHashes[$i]) { throw 'DESKTOP_ENTRY_RESTORE_FAILED' }
    }
    throw $failure
}
