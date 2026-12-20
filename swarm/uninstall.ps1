# Removes a node that install.ps1 made. Started by: blurit.cmd uninstall
# It deletes only what the installer created, never other files in that folder.
param([string]$Dir)
$ErrorActionPreference = 'Stop'
try {
  $Dir = [IO.Path]::GetFullPath($Dir).TrimEnd('\')
  if (-not (Test-Path -LiteralPath "$Dir\app\blurit.js")) { throw 'There is no Blurit node here.' }
  Set-Location $env:SystemRoot
  $running = Get-Process node, tor -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith("$Dir\", [StringComparison]::OrdinalIgnoreCase) }
  if ($running) { throw 'Your node is still running. Close the black "Blurit node" window first, then run this again.' }

  Write-Host 'This deletes your Blurit node from this computer.'
  Write-Host "Its Tor address will be gone forever. Posts stay on other people's nodes."
  Write-Host 'Type yes to delete it: ' -NoNewline
  if ([Console]::In.ReadLine() -ne 'yes') { Write-Host "`nNothing was deleted."; exit 1 }

  Get-ChildItem -LiteralPath $Dir -Force |
    Where-Object { $_.Name -match '^(app|app\.old|data|blurit\.cmd|node-v\d.*|tor-\d.*|install-[0-9a-f]{32})$' } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
  if (Get-ChildItem -LiteralPath $Dir -Force) { Write-Host "Other files in $Dir were kept." }
  else { Remove-Item -LiteralPath $Dir -Force }

  $link = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Blurit node.lnk'
  if ((Test-Path -LiteralPath $link) -and
      (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath -eq "$Dir\blurit.cmd") {
    Remove-Item -LiteralPath $link -Force
  }
  Write-Host 'Done. Blurit is gone from this computer.'
  exit 0
} catch {
  Write-Host $_.Exception.Message
  exit 1
}
