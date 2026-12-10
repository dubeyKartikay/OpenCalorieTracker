param(
  [string]$Tag = "packs-v1",
  [string]$Title = "Food Packs ($Tag)",
  [string]$BundleDir = "dist/pack-release",
  [switch]$RecommendedOnly,
  [switch]$PruneStale
)

$ErrorActionPreference = "Stop"

$publishArgs = @(
  "tools/pack-publisher/src/cli.mjs",
  "--config", "tools/pack-publisher/pack-release.config.json",
  "--out", $BundleDir
)
if ($RecommendedOnly) {
  $publishArgs += "--recommended-only"
}

Write-Host "1/2 Building validated static pack bundle -> $BundleDir"
node @publishArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$catalogPath = Join-Path $BundleDir "packs-catalog.v1.json"
$checksumPath = Join-Path $BundleDir "SHA256SUMS.txt"
$catalog = Get-Content -Raw $catalogPath | ConvertFrom-Json
$files = @((Resolve-Path $catalogPath).Path, (Resolve-Path $checksumPath).Path)
foreach ($pack in $catalog.packs) {
  $assetPath = Join-Path $BundleDir $pack.urls[0]
  if (Test-Path $assetPath) {
    $files += (Resolve-Path $assetPath).Path
  }
}
if ($files.Count -le 2) {
  throw "No pack assets found in $BundleDir"
}

Write-Host "2/2 Uploading $($files.Count) assets to GitHub release '$Tag'..."
$prevPref = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$existingTags = @(gh release list --limit 100 --json tagName --jq '.[].tagName' 2>$null)
$listCode = $LASTEXITCODE
$ErrorActionPreference = $prevPref
if ($listCode -ne 0) {
  throw "Could not query GitHub releases via gh CLI (check gh auth status)"
}

if ($existingTags -contains $Tag) {
  gh release upload $Tag $files --clobber
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if ($PruneStale) {
    $keepNames = @($files | ForEach-Object { Split-Path -Leaf $_ })
    $remoteAssets = @(gh release view $Tag --json assets --jq '.assets[].name')
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    foreach ($asset in $remoteAssets) {
      if ($asset -notin $keepNames) {
        Write-Host "  Removing stale asset: $asset"
        gh release delete-asset $Tag $asset --yes
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
      }
    }
  }
} else {
  $notes = 'Static food pack release bundle (`packs-catalog.v1.json` + validated `.octpack.sqlite` files + `SHA256SUMS.txt`).'
  gh release create $Tag $files --title $Title --notes $notes --latest=false
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$repo = (gh repo view --json nameWithOwner --jq .nameWithOwner).Trim()
Write-Host ""
Write-Host "Published! Static catalog URL:"
Write-Host "  https://github.com/$repo/releases/download/$Tag/packs-catalog.v1.json"
