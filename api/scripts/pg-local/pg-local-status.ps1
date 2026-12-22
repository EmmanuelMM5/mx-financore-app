<#
.SYNOPSIS
  Verifica estado, enlace exclusivo a loopback y una consulta trivial. NO modifica nada.
  Codigos de salida: 0 en marcha y correcto, 3 detenido, 1 problema.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot
$pgctl = Get-PgTool 'pg_ctl'

& $pgctl status -D $script:PgData | Out-Null
if ($LASTEXITCODE -eq 3) { Write-Host 'Detenido.'; exit 3 }
if ($LASTEXITCODE -ne 0) { Write-Host 'Estado desconocido.'; exit 1 }

$listening = @(Get-NetTCPConnection -State Listen -LocalPort $script:PgPort -ErrorAction SilentlyContinue)
if ($listening.Count -eq 0 -or @($listening | Where-Object { $_.LocalAddress -ne $script:PgHost }).Count -gt 0) {
    Write-Host 'PROBLEMA: no escucha exclusivamente en 127.0.0.1.'; exit 1
}

$one = Invoke-Psql 'select 1'
if ("$one".Trim() -ne '1') { Write-Host 'PROBLEMA: la consulta de prueba fallo.'; exit 1 }
Write-Host "En marcha en $($script:PgHost):$($script:PgPort), solo loopback, consulta correcta."
exit 0
