# Render the packaged GPUI pages on a disposable Windows desktop. Demo data only:
# this never proves a real Claude login, subscription, proxy or account switch.
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Executable, [string]$Output = 'windows-ui-acceptance')
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $Executable).Path
New-Item -ItemType Directory -Path $Output -Force | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NovaWindowAcceptance {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
}
'@
# Measure and capture physical pixels on the same per-monitor DPI context as GPUI.
# Otherwise GetWindowRect virtualization can crop the custom titlebar in screenshots.
[void][NovaWindowAcceptance]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
$records = @()
foreach ($page in @('overview','usage','vaults','cleanroom','targets','breaker','env','audit','updates','notify')) {
    $process = Start-Process -FilePath $exe -ArgumentList '--demo','pass','--nav',$page -PassThru -RedirectStandardOutput (Join-Path $Output "$page.stdout.log") -RedirectStandardError (Join-Path $Output "$page.stderr.log")
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 250
            $process.Refresh()
            if ($process.HasExited) { throw "GUI exited before opening $page" }
            if ($timer.Elapsed.TotalSeconds -gt 25) { throw "No native window for $page" }
        } while ($process.MainWindowHandle -eq [IntPtr]::Zero)
        if (-not $process.WaitForInputIdle(15000)) { throw "Window input loop stalled for $page" }
        [void][NovaWindowAcceptance]::ShowWindow($process.MainWindowHandle, 3)
        [void][NovaWindowAcceptance]::SetForegroundWindow($process.MainWindowHandle)
        Start-Sleep -Milliseconds 1500
        $process.Refresh()
        if ($process.HasExited -or -not $process.Responding) { throw "Window stopped responding for $page" }
        $rect = New-Object NovaWindowAcceptance+Rect
        if (-not [NovaWindowAcceptance]::GetWindowRect($process.MainWindowHandle, [ref]$rect)) { throw 'Cannot read native window rectangle.' }
        $width = $rect.Right - $rect.Left
        $height = $rect.Bottom - $rect.Top
        if ($width -lt 300 -or $height -lt 300) { throw "Invalid window size for $page" }
        $bitmap = New-Object Drawing.Bitmap($width, $height)
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
            $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bitmap.Size)
            $colors = [Collections.Generic.HashSet[int]]::new()
            for ($x=20; $x -lt ($width-20); $x+=20) {
                for ($y=60; $y -lt ($height-20); $y+=20) { [void]$colors.Add($bitmap.GetPixel($x,$y).ToArgb()) }
            }
            if ($colors.Count -lt 15) { throw "No usable rendered page content for $page" }
            $bitmap.Save((Join-Path (Resolve-Path $Output).Path "$page.png"), [Drawing.Imaging.ImageFormat]::Png)
        } finally { $graphics.Dispose(); $bitmap.Dispose() }
        $records += @{page=$page; nativeWindow=$true; responsive=$true; width=$width; height=$height; left=$rect.Left; top=$rect.Top; dpi=[NovaWindowAcceptance]::GetDpiForWindow($process.MainWindowHandle); sampledColors=$colors.Count}
    } finally {
        $process.Refresh()
        if (-not $process.HasExited) {
            Stop-Process -Id $process.Id -Force
            $process.WaitForExit(10000) | Out-Null
        }
    }
}
@{mode='Demo page rendering only; real Claude account switching not accepted'; pages=$records} |
    ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Output 'results.json') -Encoding UTF8
Write-Host 'Ten native Windows windows opened and rendered. Real Claude login switching remains a separate acceptance gate.'
