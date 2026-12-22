<#
.SYNOPSIS
  Inicializa el cluster local: SCRAM-SHA-256, solo 127.0.0.1:54329, contrasena aleatoria.
  NO SE EJECUTA AUTOMATICAMENTE.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot
$initdb = Get-PgTool 'initdb'

if (Test-Path -LiteralPath (Join-Path $script:PgData 'PG_VERSION')) { throw 'El cluster ya esta inicializado. Usa pg-local-clean.ps1 para empezar de nuevo.' }
if (Test-Path -LiteralPath $script:PgPasswordFile) { throw 'Ya existe un archivo de contrasena sin cluster; ejecuta pg-local-clean.ps1.' }

New-Item -ItemType Directory -Force -Path $script:PgSecrets | Out-Null
Restrict-ToCurrentUser $script:PgSecrets

# La contrasena se escribe en un archivo restringido y initdb la lee con --pwfile. Nunca va en argumentos ni en pantalla.
$password = New-RandomPassword 32
[System.IO.File]::WriteAllText($script:PgPasswordFile, $password, (New-Object System.Text.UTF8Encoding($false)))
Restrict-ToCurrentUser $script:PgPasswordFile
$password = $null

& $initdb -D $script:PgData -U $script:PgUser -A scram-sha-256 --pwfile $script:PgPasswordFile -E UTF8 --locale=C
if ($LASTEXITCODE -ne 0) { throw 'initdb fallo.' }

# Una sola regla de acceso: loopback IPv4 con SCRAM. Sin trust, sin IPv6 y sin socket local.
$hba = "# Solo loopback IPv4 con SCRAM-SHA-256.`r`nhost all all 127.0.0.1/32 scram-sha-256`r`n"
[System.IO.File]::WriteAllText((Join-Path $script:PgData 'pg_hba.conf'), $hba, (New-Object System.Text.UTF8Encoding($false)))

# Configuracion minima y conservadora; no registra sentencias ni parametros.
$conf = @"

# --- mx-financore (local) ---
listen_addresses = '127.0.0.1'
port = $($script:PgPort)
password_encryption = 'scram-sha-256'
log_statement = 'none'
log_min_duration_statement = -1
log_connections = off
log_disconnections = off
idle_in_transaction_session_timeout = '60s'
statement_timeout = '30s'
"@
Add-Content -LiteralPath (Join-Path $script:PgData 'postgresql.conf') -Value $conf -Encoding Ascii

Write-Host 'Cluster inicializado. Siguiente paso: pg-local-start.ps1'
