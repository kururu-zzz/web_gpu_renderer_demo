# Builds the tutorial HTML, then prints it to PDF with headless Microsoft Edge.
#   powershell -ExecutionPolicy Bypass -File tools/build-pdf.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
node (Join-Path $root 'tools/build-docs.mjs')

$edge = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { throw 'Microsoft Edge was not found.' }

$html = Join-Path $root 'docs/tutorial/AETHER-RT-tutorial.html'
$pdf = Join-Path $root 'docs/tutorial/AETHER-RT-tutorial.pdf'
$url = 'file:///' + ($html -replace '\\', '/')
# A fresh profile per run, so a lingering instance can never block the next one.
$profile = Join-Path ([System.IO.Path]::GetTempPath()) ("aether-pdf-profile-" + [guid]::NewGuid().ToString('N'))
if (Test-Path $pdf) { Remove-Item $pdf -Force }

$edgeArgs = @('--headless=new', '--disable-gpu', '--no-first-run', "--user-data-dir=$profile",
  '--no-pdf-header-footer', '--print-to-pdf-no-header', '--virtual-time-budget=5000',
  "--print-to-pdf=$pdf", $url)
$proc = Start-Process -FilePath $edge -ArgumentList $edgeArgs -PassThru -WindowStyle Hidden -RedirectStandardError (Join-Path $env:TEMP 'aether-pdf-edge.log')

# Wait until the PDF exists and its size stops changing (max 120 s).
$last = -1
for ($i = 0; $i -lt 240; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Path $pdf) {
    $size = (Get-Item $pdf).Length
    if ($size -gt 0 -and $size -eq $last) { break }
    $last = $size
  }
}

# Shut down only the Edge processes that use this run's private profile.
Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
  Where-Object { $_.CommandLine -like "*$profile*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500
Remove-Item -Recurse -Force $profile -ErrorAction SilentlyContinue

if (-not (Test-Path $pdf)) { throw 'PDF was not produced.' }
"wrote $pdf ($([math]::Round((Get-Item $pdf).Length / 1MB, 2)) MB)"
