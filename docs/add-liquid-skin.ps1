# Adds (or removes) the PeerLoom liquid-glass stylesheet on pages in your docs folder.
# Run from the docs folder:   powershell -ExecutionPolicy Bypass -File .\add-liquid-skin.ps1
# Safe to run twice. Make a copy of docs\ first if you like.
# Remove it again:            ... -File .\add-liquid-skin.ps1 -Undo
param(
  [string[]]$Pages = @('notifications','profile','feed','skrolz','membership','lecturer-membership','settings','courses','connections','groups','activity'),
  [switch]$Undo
)
$tag = '<link rel="stylesheet" href="/liquid-skin.css" id="lg-skin-link">'
if (-not (Test-Path '.\liquid-skin.css')) { Write-Host 'liquid-skin.css is not in this folder. Copy it here first.' -ForegroundColor Red; exit 1 }
foreach ($name in $Pages) {
  $f = ".\$name.html"
  if (-not (Test-Path $f)) { continue }
  $raw = [System.IO.File]::ReadAllText((Resolve-Path $f), [System.Text.Encoding]::UTF8)
  if ($Undo) {
    if ($raw.Contains('id="lg-skin-link"')) {
      $new = $raw.Replace($tag + "`r`n", '').Replace($tag, '')
      [System.IO.File]::WriteAllText((Resolve-Path $f), $new, (New-Object System.Text.UTF8Encoding($false)))
      Write-Host "removed  $name.html"
    }
    continue
  }
  if ($raw.Contains('id="lg-skin-link"') -or $raw.Contains('id="lg-skin"')) { Write-Host "already  $name.html"; continue }
  if ($raw -notmatch '</head>') { Write-Host "skipped  $name.html (no </head>)" -ForegroundColor Yellow; continue }
  $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
  $new = ([regex]'</head>').Replace($raw, $tag + $nl + '</head>', 1)
  [System.IO.File]::WriteAllText((Resolve-Path $f), $new, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "added    $name.html"
}
Write-Host 'Done. Hard-refresh the browser (Ctrl+Shift+R).'