# Installs a Blurit node for the current user on Windows 10 or 11, then starts it.
# No administrator rights, no Docker and no domain. Run it again to update.
#
#   irm https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.ps1 | iex
#
# Everything lives in %LOCALAPPDATA%\BluritNode. To uninstall, close the
# node and run: & "$env:LOCALAPPDATA\BluritNode\blurit.cmd" uninstall

function Install-Blurit {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $key = 'dDe0H9ome3HOonWDKrAp9RBw6dUq9C40x8ofKerWmmk'
  $source = 'https://codeload.github.com/varadTheDeveloper/blurit/tar.gz/refs/heads/swarm-v5'
  if ($env:BLURIT_SOURCE) { $source = $env:BLURIT_SOURCE }
  $dir = Join-Path $env:LOCALAPPDATA 'BluritNode'
  if ($env:BLURIT_HOME) { $dir = $env:BLURIT_HOME }
  $node = 'v24.24.0'
  $tor = '16.0.4'
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'Blurit needs 64-bit Windows.' }
  if (-not (Test-Path $tar)) { throw 'Blurit needs Windows 10 version 1803 or newer.' }

  New-Item -ItemType Directory -Force $dir | Out-Null
  $work = Join-Path $dir ('install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $work | Out-Null

  function Get-Checked($address, $name, $hash) {
    $file = Join-Path $work $name
    Invoke-WebRequest -UseBasicParsing $address -OutFile $file
    if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $hash) {
      throw "$name does not match its known checksum. Nothing was installed."
    }
    $file
  }
  function Expand-To($file, $target, $strip) {
    New-Item -ItemType Directory $target | Out-Null
    & $tar -xf $file -C $target "--strip-components=$strip"
    if ($LASTEXITCODE -ne 0) { throw "Could not unpack $file" }
  }

  try {
    $nodeDir = Join-Path $dir "node-$node"
    if (-not (Test-Path "$nodeDir\node.exe")) {
      Write-Host 'Downloading Node.js...'
      $zip = Get-Checked "https://nodejs.org/dist/$node/node-$node-win-x64.zip" 'node.zip' '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
      Expand-To $zip "$work\node" 1
      Move-Item "$work\node" $nodeDir
    }
    $torDir = Join-Path $dir "tor-$tor"
    if (-not (Test-Path "$torDir\tor\tor.exe")) {
      Write-Host 'Downloading Tor...'
      $file = Get-Checked "https://archive.torproject.org/tor-package-archive/torbrowser/$tor/tor-expert-bundle-windows-x86_64-$tor.tar.gz" 'tor.tgz' 'a604c095282582fb7a466a47c945715f0ea148cbe8bbfe71a070970c702dbbd9'
      Expand-To $file "$work\tor" 0
      Move-Item "$work\tor" $torDir
    }

    Write-Host 'Downloading Blurit...'
    if ($source -like 'https://*') { Invoke-WebRequest -UseBasicParsing $source -OutFile "$work\src.tgz" }
    else { Copy-Item $source "$work\src.tgz" }
    Expand-To "$work\src.tgz" "$work\src" 1
    $app = "$work\src\swarm"
    if (-not (Test-Path "$app\RELEASE.json")) { throw 'The download is incomplete.' }

    # This check comes from the installer, not from the code it is checking.
    $check = @'
const c = require('crypto'), f = require('fs'), p = require('path'), [dir, key] = process.argv.slice(2);
const r = JSON.parse(f.readFileSync(p.join(dir, 'RELEASE.json'), 'utf8'));
const body = JSON.stringify(['blurit/5/release', r.version, Object.entries(r.files), Object.entries(r.page)]);
const pub = { key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' };
if (!c.verify(null, Buffer.from(body), pub, Buffer.from(r.sig, 'base64url'))) { console.log('Bad signature'); process.exit(1); }
const list = (d, b = '') => f.readdirSync(d, { withFileTypes: true }).flatMap(e => {
  if (!e.isFile() && !e.isDirectory()) { console.log('Unexpected link: ' + b + e.name); process.exit(1); }
  return e.isDirectory() ? list(p.join(d, e.name), b + e.name + '/') : [b + e.name];
});
const have = list(dir).filter(n => n !== 'RELEASE.json'), want = Object.keys(r.files);
const bad = [...new Set([...have, ...want])].filter(n => !have.includes(n) || !want.includes(n) ||
  c.createHash('sha256').update(f.readFileSync(p.join(dir, n))).digest('hex') !== r.files[n]);
if (bad.length) { console.log('Changed: ' + bad.join(', ')); process.exit(1); }
console.log('Genuine Blurit ' + r.version);
'@
    [IO.File]::WriteAllText("$work\check.cjs", $check)
    & "$nodeDir\node.exe" "$work\check.cjs" $app $key | Write-Host
    if ($LASTEXITCODE -ne 0) { throw 'This copy is not a genuine release. Nothing was installed.' }

    Push-Location $app
    $oldCache = $env:npm_config_cache
    $title = $Host.UI.RawUI.WindowTitle   # npm changes it and leaves it like that
    try {
      $env:npm_config_cache = "$work\npm"
      & "$nodeDir\node.exe" "$nodeDir\node_modules\npm\bin\npm-cli.js" ci --ignore-scripts --omit=dev --no-fund --no-audit --loglevel=silent | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Could not install the libraries.' }
    } finally {
      $env:npm_config_cache = $oldCache
      Pop-Location
      if ($title) { $Host.UI.RawUI.WindowTitle = $title }
    }

    # Swap in the new version only after everything above worked.
    if (Test-Path "$dir\app.old") { Remove-Item -Recurse -Force "$dir\app.old" }
    if (Test-Path "$dir\app") {
      try { Move-Item "$dir\app" "$dir\app.old" } catch { throw 'Close your running Blurit node first, then try again.' }
    }
    Move-Item $app "$dir\app"

    $start = @"
@echo off
rem Starts your node. Extra options are passed on, for example: blurit status
rem This deletes the file itself, so (goto) first makes Windows stop reading it.
if /i "%~1"=="uninstall" ((goto) 2>nul & "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0app\uninstall.ps1" "%~dp0.")
set "BLURIT_DIR=%~dp0."
set "TOR_BIN=%~dp0tor-$tor\tor\tor.exe"
set "MODE=--tor --open"
for %%c in (status flagged hide website audit page fingerprint) do if /i "%~1"=="%%c" set "MODE="
if defined MODE title Blurit node
"%~dp0node-$node\node.exe" "%~dp0app\blurit.js" --data "%~dp0data" %MODE% %*
if errorlevel 1 pause
"@
    [IO.File]::WriteAllText("$dir\blurit.cmd", ($start -replace "`r?`n", "`r`n"))
    if (-not $env:BLURIT_NO_START) {
      $shell = New-Object -ComObject WScript.Shell
      $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Blurit node.lnk'))
      $link.TargetPath = "$dir\blurit.cmd"
      $link.WorkingDirectory = $dir
      $link.Save()
    }
    # Leave the user name out, because people share screenshots.
    $shown = $dir
    if (-not $env:BLURIT_HOME) { $shown = '$env:LOCALAPPDATA\BluritNode' }
    Write-Host @"

Installed. A black window called "Blurit node" runs your node, and the board opens in your browser.
Start it again any time with the desktop shortcut "Blurit node".

More commands, for this window:
  See reports:    & "$shown\blurit.cmd" flagged
  Hide a post:    & "$shown\blurit.cmd" hide KEY
  Check it:       & "$shown\blurit.cmd" status
  Delete Blurit:  & "$shown\blurit.cmd" uninstall
"@
  } finally {
    if (Test-Path $work) { Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue }
  }
  if (-not $env:BLURIT_NO_START) { Start-Process "$dir\blurit.cmd" }
}
Install-Blurit
