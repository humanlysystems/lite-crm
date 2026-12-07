# Lite CRM installer for Windows (PowerShell):
#   irm https://litecrm.org/install.ps1 | iex
# Downloads the newest Lite CRM release into .\lite-crm (or $env:LITE_CRM_DIR), then runs the deploy, which
# asks where it should run and who the first Admin is. Running it again moves the copy to the newest release
# and deploys again. Set $env:LITE_CRM_VERSION (a release tag such as v1.2.0) to install that release instead.
$ErrorActionPreference = 'Stop'

$Repo = 'https://github.com/humanlysystems/lite-crm'
$Dir = if ($env:LITE_CRM_DIR) { $env:LITE_CRM_DIR } else { 'lite-crm' }
# The release workflow writes the release's own tag here in the copy it attaches, so that script installs its
# own release. Empty (as in the repository) means "find the newest release". LITE_CRM_VERSION overrides both.
$PinnedVersion = ''
# The commit that tag named when the release was made, written alongside it. A tag moved on GitHub afterwards
# no longer matches, and the install stops instead of deploying code that release never contained.
$PinnedCommit = ''

function Fail($message) { Write-Host "[x] $message" -ForegroundColor Red; exit 1 }

# Releases, not the main branch: a release is a tested point the deploy and its migrations were checked at.
# GitHub's /releases/latest redirects to /releases/tag/<newest tag>; the final address names the tag, so no
# API call is needed and nothing changes on litecrm.org when a release is cut.
function Get-LatestRelease {
  try {
    $response = Invoke-WebRequest -Uri "$Repo/releases/latest" -Method Head -UseBasicParsing
  } catch { Fail 'Could not reach GitHub to find the newest release.' }
  # Windows PowerShell 5.1 and PowerShell 7 keep the final address in different places.
  $final = if ($response.BaseResponse.ResponseUri) { $response.BaseResponse.ResponseUri.AbsoluteUri } else { $response.BaseResponse.RequestMessage.RequestUri.AbsoluteUri }
  if ($final -notmatch '/releases/tag/([^/?#]+)$') { Fail 'No Lite CRM release is published yet.' }
  return $Matches[1]
}
$Version = if ($env:LITE_CRM_VERSION) { $env:LITE_CRM_VERSION } elseif ($PinnedVersion) { $PinnedVersion } else { Get-LatestRelease }
# Refuse anything that isn't tag-shaped before it reaches git or a URL.
if ($Version -notmatch '^v\d+\.\d+\.\d+([.-][A-Za-z0-9.]+)?$') { Fail "`"$Version`" isn't a release tag (such as v1.2.0)." }
# The commit pin covers only the release this copy was attached to; LITE_CRM_VERSION naming another goes by tag.
$ExpectedCommit = if ($Version -ceq $PinnedVersion) { $PinnedCommit } else { '' }
# The download by commit can't be swapped by moving the tag; by tag only when there is no commit to go by.
$Archive = if ($ExpectedCommit) { "https://codeload.github.com/humanlysystems/lite-crm/zip/$ExpectedCommit" } else { "https://codeload.github.com/humanlysystems/lite-crm/zip/refs/tags/$Version" }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js 24 or later is needed: https://nodejs.org (or: winget install OpenJS.NodeJS.LTS).' }
$nodeMajor = [int](node -p 'process.versions.node.split(".")[0]')
if ($nodeMajor -lt 24) { Fail "Node.js 24 or later is needed; this is $(node -v)." }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm is needed; it comes with Node.js.' }

if (Test-Path (Join-Path $Dir '.git')) {
  Write-Host "[*] Updating $Dir to Lite CRM $Version..."
  # Local edits would be overwritten by the checkout; stop rather than lose them.
  git -C $Dir diff --quiet HEAD
  if ($LASTEXITCODE -ne 0) { Fail "$Dir has local changes. Commit or remove them, then run this again." }
  git -C $Dir fetch --depth 1 origin tag $Version
  if ($LASTEXITCODE -ne 0) { Fail 'git fetch failed.' }
  git -C $Dir checkout --quiet --detach "refs/tags/$Version"
  if ($LASTEXITCODE -ne 0) { Fail 'git checkout failed.' }
} elseif (Test-Path $Dir) {
  Fail "$Dir already exists and is not a git clone. Remove it, or set LITE_CRM_DIR to another folder."
} elseif (Get-Command git -ErrorAction SilentlyContinue) {
  Write-Host "[*] Downloading Lite CRM $Version into $Dir..."
  git -c advice.detachedHead=false clone --depth 1 --branch $Version $Repo $Dir
  if ($LASTEXITCODE -ne 0) { Fail 'git clone failed.' }
} else {
  Write-Host "[*] Downloading Lite CRM $Version into $Dir (no git; later updates need a fresh download)..."
  $zip = Join-Path ([System.IO.Path]::GetTempPath()) 'lite-crm.zip'
  $unpacked = Join-Path ([System.IO.Path]::GetTempPath()) 'lite-crm-unpacked'
  Invoke-WebRequest -Uri $Archive -OutFile $zip -UseBasicParsing
  if (Test-Path $unpacked) { Remove-Item $unpacked -Recurse -Force }
  Expand-Archive -Path $zip -DestinationPath $unpacked
  Move-Item (Get-ChildItem $unpacked | Select-Object -First 1).FullName $Dir
  Remove-Item $zip, $unpacked -Recurse -Force
}

if ($ExpectedCommit -and (Test-Path (Join-Path $Dir '.git'))) {
  if ((git -C $Dir rev-parse HEAD) -ne $ExpectedCommit) { Fail "Release $Version on GitHub no longer matches the commit it was published with. Nothing was deployed; report this at $Repo/issues." }
}

Set-Location $Dir
node scripts/deploy.mjs @args
exit $LASTEXITCODE
