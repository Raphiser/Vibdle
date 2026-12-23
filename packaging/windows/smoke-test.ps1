[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallerPath,
    [ValidateSet('local', 'api', 'cloud')][string]$Profile = 'local'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$installer = (Resolve-Path -LiteralPath $InstallerPath).Path
$Profile = if ($Profile -eq 'api') { 'cloud' } else { $Profile.ToLowerInvariant() }
$edition = if ($Profile -eq 'cloud') { 'API' } else { 'Local' }
$cliProfile = $edition.ToLowerInvariant()
# The API CLI retains the original on-disk profile and API status name.
$namespace = if ($Profile -eq 'cloud') { 'openrouter' } else { 'local' }
$guide = if ($Profile -eq 'cloud') { 'quick-start.api.ko.txt' } else { 'quick-start.ko.txt' }
$scratch = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$logs = Join-Path $scratch "vibdle-installer-test-$Profile-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $logs -Force | Out-Null
$install = Join-Path $logs "비들 설치 확인\Vibdle $edition"
$exe = Join-Path $install 'vibdle.exe'
$uninstaller = Join-Path $install 'unins000.exe'
$shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) "Vibdle $edition\Vibdle $edition.lnk"
$installLog = Join-Path $logs 'install.log'
$setup = Start-Process -FilePath $installer -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR=""$install"" /LOG=""$installLog""" -Wait -PassThru
if ($setup.ExitCode -ne 0) {
    Get-Content -LiteralPath $installLog -Tail 35 -ErrorAction SilentlyContinue
    throw "Installer failed with exit code $($setup.ExitCode)."
}
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Missing installed executable.' }
if (-not (Test-Path -LiteralPath $shortcutPath -PathType Leaf)) { throw 'Missing Start menu shortcut.' }
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
$shortcutTarget = [Environment]::ExpandEnvironmentVariables($shortcut.TargetPath)
if ($shortcut.Arguments -cne "$cliProfile ui --open") {
    throw "Expected '$cliProfile ui --open' in the $edition shortcut, got '$($shortcut.Arguments)'."
}
# The shell can expand an 8.3 path in TEMP to its long name. Check file
# identity, including the volume and file index, before launching anything.
if (-not (Test-Path -LiteralPath $shortcutTarget -PathType Leaf)) {
    # Some WScript versions cannot preserve all Unicode path characters.
    $folder = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $shortcutPath -Parent))
    $link = $folder.ParseName((Split-Path $shortcutPath -Leaf)).GetLink
    $shortcutTarget = [Environment]::ExpandEnvironmentVariables($link.Path)
    if ($link.Arguments -cne "$cliProfile ui --open" -or -not (Test-Path -LiteralPath $shortcutTarget -PathType Leaf)) {
        throw "The $edition shortcut could not be resolved to an installed program: '$shortcutTarget'."
    }
}
$same = & python -c "import os, sys; print(int(os.path.samefile(sys.argv[1], sys.argv[2])))" $shortcutTarget $exe
if ($LASTEXITCODE -ne 0 -or $same -ne '1') { throw "Shortcut '$shortcutTarget' does not refer to '$exe'." }
Write-Host "Verified the installed $edition Start menu target and arguments."

$repository = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$notices = Join-Path (Split-Path -Parent $installer) 'notices'
$licenseSources = @{
    'quick-start.ko.txt' = (Join-Path $PSScriptRoot $guide)
    'PRIVACY.md' = (Join-Path $repository 'PRIVACY.md')
    'LICENSE.txt' = (Join-Path $repository 'LICENSE')
    'licenses\PSTACK-LICENSE.txt' = (Join-Path $repository 'skills\vibdle-core\PSTACK-LICENSE.txt')
    'licenses\lucide-LICENSE.txt' = (Join-Path $repository 'ui\lucide-LICENSE.txt')
    'licenses\marked-LICENSE.txt' = (Join-Path $repository 'ui\vendor\marked-LICENSE.txt')
    'licenses\dompurify-LICENSE.txt' = (Join-Path $repository 'ui\vendor\dompurify-LICENSE.txt')
    'licenses\pdfjs-dist-LICENSE.txt' = (Join-Path $repository 'ui\vendor\pdfjs-dist-LICENSE.txt')
    'licenses\pdfjs-bundled-LICENSE.txt' = (Join-Path $repository 'ui\vendor\pdfjs-bundled-LICENSE.txt')
    'licenses\core-js-LICENSE.txt' = (Join-Path $repository 'ui\vendor\core-js-LICENSE.txt')
    'licenses\THIRD-PARTY-NOTICES.txt' = (Join-Path $notices 'THIRD-PARTY-NOTICES.txt')
    'licenses\RUST-STANDARD-LIBRARY-COPYRIGHT.html' = (Join-Path $notices 'RUST-STANDARD-LIBRARY-COPYRIGHT.html')
}
foreach ($relativePath in $licenseSources.Keys) {
    $installed = Get-FileHash -LiteralPath (Join-Path $install $relativePath)
    $source = Get-FileHash -LiteralPath $licenseSources[$relativePath]
    if ($installed.Hash -ne $source.Hash) { throw "Installed file does not match: $relativePath" }
}
Write-Host 'Verified the installed guide, project license and all third-party notice files.'

# Use a fresh profile tree without reading the runner's configuration,
# provider keys, or system credential store. CI also tests the OS default.
$testRoot = Join-Path $logs '테스트 사용자'
$engineEnv = @{
    LOCALAPPDATA = $testRoot
    VIBDLE_CONFIG_DIR = (Join-Path $testRoot 'Vibdle')
    RIZZ_CONFIG_DIR = $null
    VIBDLE_LOCAL_BASE_URL = 'http://127.0.0.1:1/v1'
    VIBDLE_AUTO_DIAGNOSE = '0'
    VIBDLE_KEY_STORAGE = 'memory'
    OPENROUTER_API_KEY = $null
    OPENAI_API_KEY = $null
    ANTHROPIC_API_KEY = $null
    GEMINI_API_KEY = $null
}
$infoPath = Join-Path $logs 'extensions.json'
$info = Start-Process -FilePath $exe -ArgumentList $cliProfile, 'extensions' -Environment $engineEnv -WorkingDirectory $install -RedirectStandardOutput $infoPath -Wait -PassThru
if ($info.ExitCode -ne 0) { throw 'Failed to read the installed extensions.' }
$manifest = Get-Content -Raw -LiteralPath $infoPath -Encoding utf8 | ConvertFrom-Json
$settings = Join-Path $engineEnv.LOCALAPPDATA "Vibdle\$namespace"
if ($manifest.directory -ne $settings -or $manifest.defaultSkill.id -ne 'vibdle-core' -or 'brief' -notin $manifest.skills.id) {
    throw "The installed app could not load the $edition profile and embedded skills."
}
New-Item -ItemType Directory -Path $settings -Force | Out-Null
$marker = Join-Path $settings 'installer-test.marker'
Set-Content -LiteralPath $marker -Value 'The installer must preserve user settings.'
$stdout = Join-Path $logs 'ui.log'
$stderr = Join-Path $logs 'ui-error.log'
$server = Start-Process -FilePath $exe -ArgumentList $cliProfile, 'ui' -Environment $engineEnv -WorkingDirectory $install -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
try {
    $address = ''
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        $line = Get-Content -LiteralPath $stdout -TotalCount 1 -ErrorAction SilentlyContinue
        if ($line -match '^http://127\.0\.0\.1:\d+/\?key=[0-9a-f]{64}$') {
            $address = $line
            break
        }
        if ($server.HasExited) {
            Get-Content -LiteralPath $stderr -ErrorAction SilentlyContinue
            throw "Installed Vibdle exited with code $($server.ExitCode)."
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $address) { throw 'The installed UI did not start.' }
    $page = Invoke-WebRequest -Uri $address -SessionVariable browser -NoProxy -TimeoutSec 10
    $address = $address.Split('?')[0]
    $token = [regex]::Match($page.Content, 'name="vibdle-token" content="([0-9a-f]{64})"')
    if (-not $token.Success -or $page.Content -notmatch '<title>Vibdle by Raphiser') {
        throw 'Unable to load the embedded Vibdle UI.'
    }
    $status = Invoke-RestMethod -Uri ($address + 'api/status') -Headers @{
        'X-Vibdle-Token' = $token.Groups[1].Value
    } -NoProxy -TimeoutSec 10
    if ($status.profile -ne $namespace -or $status.maxAgents -ne 3) {
        throw "The installed $edition engine returned an unexpected profile."
    }
    if ($Profile -eq 'cloud' -and ($status.keyConfigured -or $status.keyStore -or $status.provider -ne 'openrouter')) {
        throw 'The installed API app did not start in an isolated keyless session.'
    }
    foreach ($asset in @('style.css', 'app.js', 'cloud.js', 'conversations.js', 'app-icon.png', 'fold.png')) {
        $response = Invoke-WebRequest -Uri ($address + $asset) -NoProxy -TimeoutSec 10
        if ($response.StatusCode -ne 200 -or -not $response.RawContentLength) {
            throw "Missing embedded asset: $asset"
        }
    }
} finally {
    if (-not $server.HasExited) {
        Stop-Process -Id $server.Id -Force
        $server.WaitForExit()
    }
}

& node (Join-Path $repository 'tests\installed-browser.cjs') $exe $Profile
if ($LASTEXITCODE -ne 0) { throw 'Installed browser regression failed.' }
if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Missing uninstaller.' }
$remove = Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait -PassThru
if ($remove.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $shortcutPath)) {
    throw "Uninstall failed with exit code $($remove.ExitCode)."
}
if (-not (Test-Path -LiteralPath $marker)) { throw 'Uninstall removed the app settings directory.' }
Write-Host 'Installed, launched on loopback, verified embedded assets, and uninstalled without deleting user data.'
