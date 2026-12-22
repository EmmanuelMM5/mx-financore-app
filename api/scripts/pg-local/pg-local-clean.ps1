<#
.SYNOPSIS
  Detiene el servidor y borra datos, secretos y registro de ESTE entorno local.
  Con -All borra tambien binarios y descargas. NO SE EJECUTA AUTOMATICAMENTE.
  Pide confirmacion salvo que se pase -Confirm:$false. Solo borra rutas dentro de la raiz.
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param([switch]$All)

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot

$targets = @($script:PgData, $script:PgSecrets, $script:PgLog)
if ($All) { $targets += @((Join-Path $script:PgRoot 'bin'), $script:PgDownload, (Join-Path $script:PgRoot 'staging')) }

if (-not $PSCmdlet.ShouldProcess($script:PgRoot, 'Detener el servidor y borrar datos y secretos locales')) { return }

if ((Test-ClusterRunning) -and (Test-Path -LiteralPath (Join-Path $script:PgBin 'pg_ctl.exe'))) {
    & (Get-PgTool 'pg_ctl') stop -D $script:PgData -m fast -w -t 60 | Out-Null
}
foreach ($t in $targets) {
    Assert-UnderRoot $t
    if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Recurse -Force }
}
Write-Host 'Entorno local limpiado.'
