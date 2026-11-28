# NOVA-Guard v5 release & Inno Setup staging script.
# Usage: pwsh -ExecutionPolicy Bypass -File make-release.ps1 [-Ver 5.0.0]
param(
    [string]$Ver = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if ([string]::IsNullOrWhiteSpace($Ver)) {
    $daemonToml = Get-Content (Join-Path $root "crates\cg-daemon\Cargo.toml") -Raw
    $m = [regex]::Match($daemonToml, '(?m)^version\s*=\s*"([^"]+)"')
    if (-not $m.Success) { throw "failed to parse version from crates\cg-daemon\Cargo.toml" }
    $Ver = $m.Groups[1].Value
}

$outDir = Join-Path $root "installer"
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }
$setup = Join-Path $outDir "NOVA-Guard-v$Ver-setup.exe"
$portableZip = Join-Path $outDir "NOVA-Guard-v$Ver-portable.zip"
$isccCmd = Get-Command iscc.exe -ErrorAction SilentlyContinue
$isccCandidates = @(
    $(if ($isccCmd) { $isccCmd.Source }),
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
    "C:\Program Files\Inno Setup 6\ISCC.exe"
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
$iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
    throw "ISCC.exe not found. Checked: $($isccCandidates -join '; ')"
}
Write-Host "Using Inno Setup compiler: $iscc"

$daemonCargoVer = ([regex]::Match((Get-Content (Join-Path $root "crates\cg-daemon\Cargo.toml") -Raw), '(?m)^version\s*=\s*"([^"]+)"')).Groups[1].Value
$guiCargoVer = ([regex]::Match((Get-Content (Join-Path $root "crates\cg-gui\Cargo.toml") -Raw), '(?m)^version\s*=\s*"([^"]+)"')).Groups[1].Value
if ($daemonCargoVer -ne $Ver) { throw "cg-daemon version mismatch: Cargo.toml=$daemonCargoVer, -Ver=$Ver" }
if ($guiCargoVer -ne $Ver) { throw "cg-gui version mismatch: Cargo.toml=$guiCargoVer, -Ver=$Ver" }

Write-Host "Building backend release binaries (target-ws\release)..."
cargo build --release --locked --manifest-path (Join-Path $root "Cargo.toml") --target-dir (Join-Path $root "target-ws") --bins
if ($LASTEXITCODE -ne 0) { throw "backend release build failed with exit code $LASTEXITCODE" }

Write-Host "Building GUI release binary (target-gui\release)..."
cargo build --release --locked --manifest-path (Join-Path $root "crates\cg-gui\Cargo.toml") --target-dir (Join-Path $root "target-gui")
if ($LASTEXITCODE -ne 0) { throw "GUI release build failed with exit code $LASTEXITCODE" }

$stageDir = Join-Path $root "target\release"
if (-not (Test-Path $stageDir)) { New-Item -ItemType Directory -Path $stageDir | Out-Null }

$daemonSrc = Join-Path $root "target-ws\release\nova-guard-daemon.exe"
$cliSrc    = Join-Path $root "target-ws\release\nova-guard-cli.exe"
$guiSrc    = Join-Path $root "target-gui\release\nova-guard-gui.exe"

foreach ($p in @($daemonSrc, $cliSrc, $guiSrc)) {
    if (-not (Test-Path $p)) { throw "missing release binary: $p" }
}

Copy-Item $daemonSrc (Join-Path $stageDir "nova-guard-daemon.exe") -Force
Copy-Item $cliSrc    (Join-Path $stageDir "nova-guard-cli.exe")    -Force
Copy-Item $guiSrc    (Join-Path $stageDir "nova-guard-gui.exe")    -Force

$daemonProdVer = (Get-Item (Join-Path $stageDir "nova-guard-daemon.exe")).VersionInfo.ProductVersion
if ($daemonProdVer -ne $Ver) {
    throw "nova-guard-daemon.exe ProductVersion='$daemonProdVer' does not match '$Ver'"
}

$guiStageExe = Join-Path $stageDir "nova-guard-gui.exe"
$guiProdVer = (Get-Item $guiStageExe).VersionInfo.ProductVersion
if ($guiProdVer -ne $Ver) {
    throw "nova-guard-gui.exe ProductVersion='$guiProdVer' does not match '$Ver'"
}

if (-not ("CgPeResourceProbe" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class CgPeResourceProbe {
private const uint LOAD_LIBRARY_AS_DATAFILE = 0x00000002;
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
private static extern IntPtr LoadLibraryExW(string lpFileName, IntPtr hFile, uint dwFlags);
[DllImport("kernel32.dll", SetLastError = true)]
private static extern IntPtr FindResourceW(IntPtr hModule, IntPtr lpName, IntPtr lpType);
[DllImport("kernel32.dll", SetLastError = true)]
private static extern uint SizeofResource(IntPtr hModule, IntPtr hResInfo);
[DllImport("kernel32.dll", SetLastError = true)]
private static extern bool FreeLibrary(IntPtr hModule);

public static bool HasGroupIcon(string exePath, int resourceId) {
    IntPtr hMod = LoadLibraryExW(exePath, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
    if (hMod == IntPtr.Zero) {
        return false;
    }
    try {
        IntPtr hRes = FindResourceW(hMod, (IntPtr)resourceId, (IntPtr)14);
        return hRes != IntPtr.Zero && SizeofResource(hMod, hRes) > 0;
    } finally {
        FreeLibrary(hMod);
    }
}
}
"@
}
if (-not [CgPeResourceProbe]::HasGroupIcon($guiStageExe, 1)) {
    throw "nova-guard-gui.exe missing embedded RT_GROUP_ICON (#1)"
}

$guiBytes = [System.IO.File]::ReadAllBytes($guiStageExe)
$guiAscii = [System.Text.Encoding]::ASCII.GetString($guiBytes)
if (-not $guiAscii.Contains("asInvoker")) {
    throw "nova-guard-gui.exe manifest missing level='asInvoker'"
}
if ($guiAscii.Contains("requireAdministrator")) {
    throw "nova-guard-gui.exe must NOT contain requireAdministrator"
}

& $iscc "/DMyAppVersionStr=$Ver" (Join-Path $root "claude-guard.iss") | ForEach-Object { Write-Host $_ }
if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }

if (-not (Test-Path $setup)) { throw "setup exe not produced: $setup" }

$portableStage = Join-Path $root ("target\portable-stage-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $portableStage | Out-Null
try {
    Copy-Item (Join-Path $stageDir "nova-guard-daemon.exe") $portableStage -Force
    Copy-Item (Join-Path $stageDir "nova-guard-cli.exe")    $portableStage -Force
    Copy-Item (Join-Path $stageDir "nova-guard-gui.exe")    $portableStage -Force
    $licenses = New-Item -ItemType Directory -Path (Join-Path $portableStage "licenses")
    Copy-Item -LiteralPath "LICENSE", "LICENSES\Apache-2.0.txt", "NOTICE" -Destination $licenses.FullName
    Compress-Archive -Path (Join-Path $portableStage "*") -DestinationPath $portableZip -CompressionLevel Optimal -Force
} finally {
    if (Test-Path $portableStage) { Remove-Item $portableStage -Recurse -Force }
}

$artifacts = @($setup, $portableZip)
$sumsPath = Join-Path $outDir "SHA256SUMS.txt"
$sumLines = foreach ($artifact in $artifacts) {
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $artifact).Hash.ToLowerInvariant()
    "$hash  $([System.IO.Path]::GetFileName($artifact))"
}
[System.IO.File]::WriteAllText($sumsPath, ($sumLines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
$sumLines
