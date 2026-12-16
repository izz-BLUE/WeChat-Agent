[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$releaseEntry = Join-Path $PSScriptRoot 'Start-Yeye.ps1'

$hadUsableKey = ![string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_API_KEY)
try {
    if ($CheckOnly) {
        & $releaseEntry -Component Agent -CheckOnly
        return
    }

    if (!$hadUsableKey) {
        $credentialPath = Join-Path $env:LOCALAPPDATA 'WeChatAgent\secrets\doubao-tts-api-key.dpapi'
        try {
            $encryptedKey = [IO.File]::ReadAllText($credentialPath).Trim()
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
            throw 'DOUBAO_TTS_CREDENTIAL_MISSING：本机加密凭据文件不存在。'
        } catch {
            throw 'DOUBAO_TTS_CREDENTIAL_UNREADABLE：无法读取本机加密凭据文件。'
        }

        $secureKey = $null
        try {
            $secureKey = ConvertTo-SecureString -String $encryptedKey
            $env:DOUBAO_TTS_API_KEY = [Net.NetworkCredential]::new('', $secureKey).Password.Trim()
        } catch {
            throw 'DOUBAO_TTS_CREDENTIAL_DECRYPT_FAILED：无法解密豆包凭据，请确认文件由当前 Windows 用户在本机生成。'
        } finally {
            if ($secureKey) { $secureKey.Dispose() }
        }
        if ([string]::IsNullOrWhiteSpace($env:DOUBAO_TTS_API_KEY)) {
            throw 'DOUBAO_TTS_CREDENTIAL_EMPTY：解密后的豆包凭据为空。'
        }
    }

    & $releaseEntry -Component Agent
    exit $LASTEXITCODE
} finally {
    if (!$hadUsableKey) {
        Remove-Item -LiteralPath Env:\DOUBAO_TTS_API_KEY -ErrorAction SilentlyContinue
    }
}
