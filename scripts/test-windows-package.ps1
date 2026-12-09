# Windows installation and service smoke test on a disposable, clean machine.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Installer, [string]$BaselineInstaller = '')

$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path -LiteralPath $Installer).Path
$data = Join-Path $env:ProgramData 'NovaGuard'
if ((Get-Service 'NovaGuardService' -ErrorAction SilentlyContinue) -or (Test-Path $data)) {
    throw 'This installation smoke test needs a clean NOVA Guard profile.'
}
$root = Join-Path ([IO.Path]::GetTempPath()) ("nova-guard-test-" + [Guid]::NewGuid())
$app = Join-Path $root 'App'
New-Item -ItemType Directory -Path $root,$data | Out-Null
[IO.File]::WriteAllText((Join-Path $data 'disarmed'), 'Package acceptance')
$sentinel = Join-Path $data 'package-preservation-fixture.txt'
[IO.File]::WriteAllText($sentinel, 'Synthetic account data must survive upgrade and uninstall')
$otherDir = Join-Path $root 'Unrelated'
New-Item -ItemType Directory -Path $otherDir | Out-Null
$otherExe = Join-Path $otherDir 'nova-guard-gui.exe'
Copy-Item (Join-Path $env:SystemRoot 'System32\PING.EXE') $otherExe
$other = $null
$firstInstaller = if ($BaselineInstaller) { (Resolve-Path -LiteralPath $BaselineInstaller).Path } else { $setup }
try {
    $argsList = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/TASKS=""', ('/DIR="' + $app + '"'))
    $install = Start-Process -FilePath $firstInstaller -ArgumentList $argsList -Wait -PassThru
    if ($install.ExitCode -ne 0) { throw "Installer failed with $($install.ExitCode)" }
    $service = Get-Service 'NovaGuardService' -ErrorAction Stop
    $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(25))
    foreach ($name in @('nova-guard-gui', 'nova-guard-daemon', 'nova-guard-cli')) {
        $info = (Get-Item -LiteralPath (Join-Path $app "$name.exe")).VersionInfo
        if ($info.ProductName -ne 'NOVA Guard') { throw "Incorrect product resource in $name.exe" }
    }
    $cli = Join-Path $app 'nova-guard-cli.exe'
    $timeout = [Diagnostics.Stopwatch]::StartNew()
    do {
        $output = & $cli --status
        $status = $output | ConvertFrom-Json
        if ($LASTEXITCODE -eq 0 -and $status.daemon_online) { break }
        if ($timeout.Elapsed.TotalSeconds -ge 25) { throw 'The installed service never answered the CLI.' }
        Start-Sleep -Milliseconds 200
    } while ($true)
    if ($status.pipe -ne '\\.\pipe\NovaGuardV5') { throw 'The CLI connected to an unexpected pipe.' }
    if ($status.disarmed -ne 'Package acceptance') { throw 'The service did not retain the disarmed state.' }
    foreach ($notice in @('LICENSE', 'Apache-2.0.txt', 'NOTICE')) {
        if (-not (Test-Path (Join-Path $app "licenses\$notice"))) { throw "Missing $notice" }
    }
    # The previous installer has the known basename-wide kill behavior. Start this probe
    # after baseline installation; only the 5.0.4 upgrade/uninstall may be judged by it.
    $other = Start-Process -FilePath $otherExe -ArgumentList '-t','127.0.0.1' -WindowStyle Hidden -PassThru
    $upgrade = Start-Process -FilePath $setup -ArgumentList $argsList -Wait -PassThru
    if ($upgrade.ExitCode -ne 0) { throw "In-place upgrade failed with $($upgrade.ExitCode)" }
    (Get-Service 'NovaGuardService').WaitForStatus('Running', [TimeSpan]::FromSeconds(25))
    $status = (& $cli --status) | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or -not $status.daemon_online) { throw 'Upgraded service did not answer.' }
    if ($status.disarmed -ne 'Package acceptance') { throw 'Upgrade changed the disarmed state.' }
    foreach ($name in @('nova-guard-gui','nova-guard-daemon','nova-guard-cli')) {
        if ((Get-Item -LiteralPath (Join-Path $app "$name.exe")).VersionInfo.ProductVersion -ne '5.0.4') { throw "Upgrade retained wrong binary version: $name" }
    }
    if ([IO.File]::ReadAllText($sentinel) -ne 'Synthetic account data must survive upgrade and uninstall') { throw 'Upgrade changed retained user data.' }
    $other.Refresh()
    if ($other.HasExited) { throw 'Installer killed an unrelated executable with the same basename.' }
    Write-Host 'Clean installation, in-place upgrade, retained data and unrelated-process isolation passed.'
} finally {
    $uninstaller = Join-Path $app 'unins000.exe'
    if (Test-Path $uninstaller) {
        $result = Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -PassThru -Wait
        if ($result.ExitCode -ne 0) { throw "Uninstaller failed with $($result.ExitCode)" }
    }
}
if (Get-Service 'NovaGuardService' -ErrorAction SilentlyContinue) { throw 'The service still exists after uninstall.' }
if ([IO.File]::ReadAllText($sentinel) -ne 'Synthetic account data must survive upgrade and uninstall') { throw 'Uninstall removed retained user data.' }
$other.Refresh()
if ($other.HasExited) { throw 'Uninstall killed an unrelated executable with the same basename.' }
Stop-Process -Id $other.Id -Force
Write-Host 'Uninstall restored/unregistered the service, retained user data and preserved unrelated processes.'
