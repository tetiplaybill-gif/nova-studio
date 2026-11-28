# Windows installation and service smoke test on a disposable, clean machine.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Installer)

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
try {
    $argsList = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/TASKS=""', ('/DIR="' + $app + '"'))
    $install = Start-Process -FilePath $setup -ArgumentList $argsList -Wait -PassThru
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
    Write-Host 'Installed GUI/CLI/daemon identity, service, named pipe, disarmed state and licenses passed.'
} finally {
    $uninstaller = Join-Path $app 'unins000.exe'
    if (Test-Path $uninstaller) {
        $result = Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -PassThru -Wait
        if ($result.ExitCode -ne 0) { throw "Uninstaller failed with $($result.ExitCode)" }
    }
}
if (Get-Service 'NovaGuardService' -ErrorAction SilentlyContinue) { throw 'The service still exists after uninstall.' }
Write-Host 'The isolated installation unregistered the service.'
