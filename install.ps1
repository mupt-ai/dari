# Installs the dari CLI for this user:
#
#   irm https://dari.dev/install.ps1 | iex
#
# DARI_CLI_VERSION installs that version and leaves automatic updates off.
# DARI_INSTALL_DIR installs somewhere other than %LOCALAPPDATA%\Programs\dari.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repo = 'https://github.com/mupt-ai/dari/releases'
$arch = switch ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
    'X64' { 'x86_64' }
    'Arm64' { 'arm64' }
    default { throw "Dari is not published for $_" }
}
$version = $env:DARI_CLI_VERSION
if (-not $version) {
    $version = (Invoke-RestMethod 'https://api.github.com/repos/mupt-ai/dari/releases/latest').tag_name
}
$version = $version -replace '^v', ''
if ($version -notmatch '^\d+\.\d+\.\d+([-+][A-Za-z0-9._+-]+)?$') { throw "Could not resolve the Dari version: $version" }

$archive = "dari_${version}_windows_$arch.tar.gz"
$checksums = "dari_${version}_checksums.txt"
$work = Join-Path ([IO.Path]::GetTempPath()) "dari-install-$([guid]::NewGuid())"
New-Item -ItemType Directory $work | Out-Null
try {
    foreach ($name in $archive, $checksums) {
        Invoke-WebRequest "$repo/download/v$version/$name" -OutFile (Join-Path $work $name) -UseBasicParsing
    }
    $line = Get-Content (Join-Path $work $checksums) | Where-Object { ($_ -split '\s+')[-1] -eq $archive } | Select-Object -First 1
    if (-not $line) { throw "The checksum file does not list $archive" }
    if ((Get-FileHash (Join-Path $work $archive) -Algorithm SHA256).Hash -ne ($line -split '\s+')[0]) { throw "Checksum mismatch for $archive" }
    & "$env:SystemRoot\System32\tar.exe" -xzf (Join-Path $work $archive) -C $work
    if ($LASTEXITCODE -ne 0) { throw "Could not unpack $archive" }

    $dir = $env:DARI_INSTALL_DIR
    if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'Programs\dari' }
    New-Item -ItemType Directory -Force $dir | Out-Null
    $exe = Join-Path $dir 'dari.exe'
    # Windows does not overwrite a program that is running, but renames it.
    if (Test-Path $exe) {
        Remove-Item "$exe.old" -Force -ErrorAction SilentlyContinue
        Move-Item $exe "$exe.old" -Force
    }
    Move-Item (Join-Path $work 'dari.exe') $exe -Force
    # Only a floating install belongs to the automatic updater.
    $marker = "$exe.auto-update"
    if ($env:DARI_CLI_VERSION -or $env:CI) { Remove-Item $marker -Force -ErrorAction SilentlyContinue }
    else { New-Item -ItemType File -Force $marker | Out-Null }
}
finally {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

$path = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($path -split ';') -notcontains $dir) {
    [Environment]::SetEnvironmentVariable('Path', (@($path, $dir) | Where-Object { $_ }) -join ';', 'User')
    $env:Path = "$env:Path;$dir"
    Write-Host "Added $dir to your PATH; open a new terminal to use dari there."
}
Write-Host "Dari CLI v$version installed at $exe"
