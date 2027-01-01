$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$rustDir = Join-Path $root 'src-rust'
$outDir = Join-Path $root 'dist-release'

$env:PATH = "F:\donnee_app\dev_tool\node;$env:USERPROFILE\.cargo\bin;$env:PATH"

$pkg = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $pkg.version
Write-Host "=== Build Vanguard Core v$version (Rust + WebView2) ===" -ForegroundColor Cyan

# 1. Build UI React/Vite
Push-Location $root
try {
  Write-Host "[1/4] Build UI React (Vite)..." -ForegroundColor Yellow
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "vite build failed" }
} finally {
  Pop-Location
}

# 2. Build Rust main + uninstaller
Push-Location $rustDir
try {
  Write-Host "[2/4] Cargo build release (vanguard-core & vanguard-core-uninstall)..." -ForegroundColor Yellow
  cargo build --release --bin vanguard-core --bin vanguard-core-uninstall
  if ($LASTEXITCODE -ne 0) { throw "cargo build main/uninstall failed" }

  # 3. Build self-extracting setup exe
  Write-Host "[3/4] Cargo build release (vanguard-core-setup)..." -ForegroundColor Yellow
  cargo build --release --features installer --bin vanguard-core-setup
  if ($LASTEXITCODE -ne 0) { throw "cargo build setup failed" }
} finally {
  Pop-Location
}

# 4. Copy single versioned setup + generate latest.yml transition manifest (for Electron v1.0.13 auto-update)
Write-Host "[4/4] Assemblage artefact & manifeste latest.yml..." -ForegroundColor Yellow
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$setupName = "Vanguard-Core-Setup-$version-x64.exe"
$srcSetup = Join-Path $rustDir 'target\release\vanguard-core-setup.exe'
$dstSetup = Join-Path $outDir $setupName
Copy-Item -LiteralPath $srcSetup -Destination $dstSetup -Force

$bytes = [System.IO.File]::ReadAllBytes($dstSetup)
$size = $bytes.Length
$sha512Bytes = [System.Security.Cryptography.SHA512]::Create().ComputeHash($bytes)
$sha512 = [Convert]::ToBase64String($sha512Bytes)
$releaseDate = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")

$latestYml = @"
version: $version
files:
  - url: $setupName
    sha512: $sha512
    size: $size
path: $setupName
sha512: $sha512
releaseDate: '$releaseDate'
"@
$ymlPath = Join-Path $outDir 'latest.yml'
[System.IO.File]::WriteAllText($ymlPath, $latestYml, [System.Text.UTF8Encoding]::new($false))

Write-Host "OK: $dstSetup ($([math]::Round($size / 1MB, 2)) Mo)" -ForegroundColor Green
Write-Host "OK: $ymlPath (sha512=$sha512)" -ForegroundColor Green
