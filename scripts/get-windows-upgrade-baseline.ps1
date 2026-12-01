# Download the previous verified NOVA package for an actual cross-version upgrade test.
# The GitHub token is read only from the runner environment and never logged or saved.
[CmdletBinding()]
param([string]$ArtifactId = '15472685878', [string]$Output = 'windows-upgrade-baseline')
$ErrorActionPreference = 'Stop'
if (-not $env:NOVA_CI_TOKEN) { throw 'Missing CI artifact read credential.' }
New-Item -ItemType Directory -Path $Output -Force | Out-Null
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$client = [Net.Http.HttpClient]::new($handler)
$request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get,
    "https://api.github.com/repos/tetiplaybill-gif/nova-studio/actions/artifacts/$ArtifactId/zip")
$request.Headers.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $env:NOVA_CI_TOKEN)
$request.Headers.UserAgent.ParseAdd('NOVA-Guard-upgrade-acceptance')
try {
    $response = $client.SendAsync($request).GetAwaiter().GetResult()
    if ([int]$response.StatusCode -ne 302) { throw "Artifact redirect failed: $([int]$response.StatusCode)" }
    $location = $response.Headers.Location
    if ($location.Scheme -ne 'https' -or -not ($location.Host.EndsWith('.blob.core.windows.net') -or $location.Host.EndsWith('.githubusercontent.com') -or $location.Host.EndsWith('.actions.githubusercontent.com'))) {
        throw 'Unexpected artifact download origin.'
    }
    $download = [Net.Http.HttpClient]::new()
    try { $bytes = $download.GetByteArrayAsync($location).GetAwaiter().GetResult() }
    finally { $download.Dispose() }
    $zip = Join-Path (Resolve-Path $Output).Path 'baseline.zip'
    [IO.File]::WriteAllBytes($zip, $bytes)
    Expand-Archive -LiteralPath $zip -DestinationPath $Output -Force
    $installer = Get-ChildItem -LiteralPath $Output -Filter 'NOVA-Guard-v5.0.2-setup.exe' -Recurse | Select-Object -First 1
    $sums = Get-ChildItem -LiteralPath $Output -Filter 'SHA256SUMS.txt' -Recurse | Select-Object -First 1
    if (-not $installer -or -not $sums) { throw 'Baseline installer or checksums missing.' }
    $line = Get-Content $sums.FullName | Where-Object { $_ -match '^[a-fA-F0-9]{64}\s+NOVA-Guard-v5\.0\.2-setup\.exe$' } | Select-Object -First 1
    $actual = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
    if (-not $line -or $actual -ne ($line -split '\s+')[0]) { throw 'Baseline checksum mismatch.' }
    $installer.FullName | Set-Content (Join-Path $Output 'installer-path.txt') -Encoding UTF8
    Write-Host "Verified 5.0.2 upgrade baseline SHA256: $actual"
} finally { if ($response) { $response.Dispose() }; $request.Dispose(); $client.Dispose(); $handler.Dispose() }
