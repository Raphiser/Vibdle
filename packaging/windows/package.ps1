[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$EnginePath,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [ValidateSet('local', 'api', 'cloud')][string]$Profile = 'local'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

$repository = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$engine = (Resolve-Path -LiteralPath $EnginePath).Path
$Profile = if ($Profile -eq 'api') { 'cloud' } else { $Profile.ToLowerInvariant() }
$edition = if ($Profile -eq 'cloud') { 'API' } else { 'Local' }
# Both builds accept local commands. Check for the API-only CLI before
# selecting the installer's identity and generating the dependency notices.
$usage = (& $engine --help 2>&1 | Out-String)
if ($LASTEXITCODE -ne 0 -or $usage -notmatch 'vibdle \[local\] ui' -or
    (($usage -match 'vibdle api \[') -ne ($Profile -eq 'cloud'))) {
    throw "Expected a Vibdle $edition engine."
}
$output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$version = Select-String -LiteralPath (Join-Path $repository 'Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1
if (-not $version) { throw 'The app version is missing from Cargo.toml.' }

$iscc = Join-Path "${env:ProgramFiles(x86)}" 'Inno Setup 6\ISCC.exe'
if (-not (Test-Path -LiteralPath $iscc)) {
    $command = Get-Command ISCC.exe -CommandType Application -ErrorAction SilentlyContinue
    if (-not $command) { throw 'Inno Setup 6 is required on the build machine.' }
    $iscc = $command.Source
}

$notices = Join-Path $output 'notices'
& python (Join-Path $PSScriptRoot 'generate-notices.py') --output $notices --profile $Profile
if ($LASTEXITCODE -ne 0) { throw 'Could not generate dependency notices.' }
& $iscc "/DEdition=$edition" "/DAppVersion=$($version.Matches[0].Groups[1].Value)" "/DEnginePath=$engine" "/DNoticeDirectory=$notices" "/O$output" (Join-Path $PSScriptRoot 'installer.iss')
if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }
$installer = Join-Path $output "Vibdle-$edition-Windows-x64-Setup.exe"
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw 'The installer was not produced.'
}
Get-FileHash -LiteralPath $installer -Algorithm SHA256 | Format-List
