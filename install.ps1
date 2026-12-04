# Lite CRM installer for Windows (PowerShell):
#   irm https://litecrm.org/install.ps1 | iex
# Downloads Lite CRM into .\lite-crm (or $env:LITE_CRM_DIR), then runs the deploy, which asks where it should
# run and who the first Admin is. Running it again updates the copy and deploys again.
$ErrorActionPreference = 'Stop'

$Repo = 'https://github.com/humanlysystems/lite-crm'
$Archive = 'https://codeload.github.com/humanlysystems/lite-crm/zip/refs/heads/master'
$Dir = if ($env:LITE_CRM_DIR) { $env:LITE_CRM_DIR } else { 'lite-crm' }

function Fail($message) { Write-Host "[x] $message" -ForegroundColor Red; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js 24 or later is needed: https://nodejs.org (or: winget install OpenJS.NodeJS.LTS).' }
$nodeMajor = [int](node -p 'process.versions.node.split(".")[0]')
if ($nodeMajor -lt 24) { Fail "Node.js 24 or later is needed; this is $(node -v)." }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm is needed; it comes with Node.js.' }

if (Test-Path (Join-Path $Dir '.git')) {
  Write-Host "[*] Updating $Dir..."
  git -C $Dir pull --ff-only
  if ($LASTEXITCODE -ne 0) { Fail 'git pull failed.' }
} elseif (Test-Path $Dir) {
  Fail "$Dir already exists and is not a git clone. Remove it, or set LITE_CRM_DIR to another folder."
} elseif (Get-Command git -ErrorAction SilentlyContinue) {
  Write-Host "[*] Downloading Lite CRM into $Dir..."
  git clone --depth 1 $Repo $Dir
  if ($LASTEXITCODE -ne 0) { Fail 'git clone failed.' }
} else {
  Write-Host "[*] Downloading Lite CRM into $Dir (no git; later updates need a fresh download)..."
  $zip = Join-Path ([System.IO.Path]::GetTempPath()) 'lite-crm.zip'
  $unpacked = Join-Path ([System.IO.Path]::GetTempPath()) 'lite-crm-unpacked'
  Invoke-WebRequest -Uri $Archive -OutFile $zip -UseBasicParsing
  if (Test-Path $unpacked) { Remove-Item $unpacked -Recurse -Force }
  Expand-Archive -Path $zip -DestinationPath $unpacked
  Move-Item (Get-ChildItem $unpacked | Select-Object -First 1).FullName $Dir
  Remove-Item $zip, $unpacked -Recurse -Force
}

Set-Location $Dir
node scripts/deploy.mjs @args
exit $LASTEXITCODE
