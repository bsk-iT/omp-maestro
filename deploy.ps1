param(
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
$dst = Join-Path (Join-Path $HOME '.omp') 'agent'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not (Test-Path $dst)) { Write-Error "Destino nao encontrado: $dst (rode o omp uma vez)"; exit 1 }

$extDir = Join-Path $dst 'extensions'

if ($DryRun) {
    Write-Host '[dry-run] copiaria: extensions\maestro.ts -> extensions\'
} else {
    New-Item -ItemType Directory -Force -Path $extDir | Out-Null

    $extTarget = Join-Path $extDir 'maestro.ts'
    if (Test-Path $extTarget) { Copy-Item $extTarget "$extTarget.bak-$stamp" }
    Copy-Item (Join-Path $src 'extensions\maestro.ts') $extTarget -Force
    Write-Host 'ok: extensions\maestro.ts'
}

if ($DryRun) {
    Write-Host '[dry-run] nada foi copiado'
} else {
    Write-Host "Deploy concluido. Backups: *.bak-$stamp"
    Write-Host 'Reinicie o omp e rode /maestro status.'
}
