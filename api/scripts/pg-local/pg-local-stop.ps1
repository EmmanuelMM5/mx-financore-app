<#
.SYNOPSIS
  Detiene SOLO el servidor de este cluster (por su directorio de datos). Nunca mata procesos ajenos.
  NO SE EJECUTA AUTOMATICAMENTE.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot
$pgctl = Get-PgTool 'pg_ctl'

if (-not (Test-ClusterRunning)) { Write-Host 'El servidor no esta en marcha.'; return }
& $pgctl stop -D $script:PgData -m fast -w -t 60
if ($LASTEXITCODE -ne 0) { throw 'pg_ctl stop fallo.' }
Write-Host 'Servidor detenido.'
