<#
.SYNOPSIS
  Inicia el servidor local y comprueba que solo escucha en 127.0.0.1:54329. NO SE EJECUTA AUTOMATICAMENTE.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot
$pgctl = Get-PgTool 'pg_ctl'

if (-not (Test-Path -LiteralPath (Join-Path $script:PgData 'PG_VERSION'))) { throw 'El cluster no esta inicializado. Ejecuta pg-local-init.ps1.' }
if (Test-ClusterRunning) { throw 'El servidor ya esta en marcha (hay postmaster.pid). Usa pg-local-status.ps1.' }
if (Test-PortBusy $script:PgPort) { throw "El puerto $($script:PgPort) esta ocupado por otro proceso. No se toca; libera el puerto o cambia la configuracion." }

& $pgctl start -D $script:PgData -l $script:PgLog -w -t 60
if ($LASTEXITCODE -ne 0) { throw 'pg_ctl start fallo. Revisa server.log (no contiene sentencias).' }

# Verifica que SOLO escucha en loopback.
$listening = Get-NetTCPConnection -State Listen -LocalPort $script:PgPort -ErrorAction SilentlyContinue
$bad = @($listening | Where-Object { $_.LocalAddress -ne $script:PgHost })
if ($bad.Count -gt 0 -or @($listening).Count -eq 0) {
    & $pgctl stop -D $script:PgData -m fast -w | Out-Null
    throw 'El servidor no escucha exclusivamente en 127.0.0.1; se detuvo por seguridad.'
}
Write-Host "PostgreSQL escuchando solo en $($script:PgHost):$($script:PgPort)"
