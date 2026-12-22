# Funciones comunes de los scripts de PostgreSQL local (FA-03 B1.1a).
# Este archivo solo define funciones y constantes: no hace nada al cargarse.
# ASCII solamente: Windows PowerShell 5.1 lee mal un UTF-8 sin BOM.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:PgVersion = '17.12'
$script:PgPort = 54329
$script:PgHost = '127.0.0.1'
$script:PgUser = 'postgres'
$script:PgDatabase = 'postgres'

if (-not $env:LOCALAPPDATA) { throw 'LOCALAPPDATA no esta definida.' }

# Todo vive aqui, FUERA de OneDrive y fuera del repositorio.
$script:PgRoot = Join-Path $env:LOCALAPPDATA 'mx-financore\pg'
$script:PgBin = Join-Path $script:PgRoot 'bin\pgsql\bin'
$script:PgData = Join-Path $script:PgRoot 'data'
$script:PgSecrets = Join-Path $script:PgRoot 'secrets'
$script:PgPasswordFile = Join-Path $script:PgSecrets 'pg-password.txt'
$script:PgLog = Join-Path $script:PgRoot 'server.log'
$script:PgDownload = Join-Path $script:PgRoot 'download'

function Assert-SafeRoot {
    # Rechaza cualquier raiz que quede bajo OneDrive (sincronizaria contrasena y datos a la nube).
    $full = [System.IO.Path]::GetFullPath($script:PgRoot)
    foreach ($od in @($env:OneDrive, $env:OneDriveConsumer, $env:OneDriveCommercial)) {
        if ($od -and $full.StartsWith([System.IO.Path]::GetFullPath($od), [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'La raiz de PostgreSQL local no puede estar dentro de OneDrive.'
        }
    }
    if ($full -match '(?i)onedrive') { throw 'La raiz de PostgreSQL local no puede estar dentro de OneDrive.' }
    if (-not $full.EndsWith('mx-financore\pg', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Raiz inesperada; se rechaza por seguridad.'
    }
}

function Assert-UnderRoot([string]$Path) {
    # Garantiza que una ruta a borrar o escribir esta DENTRO de la raiz. Nunca fuera.
    $root = [System.IO.Path]::GetFullPath($script:PgRoot).TrimEnd('\') + '\'
    $full = [System.IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Ruta fuera de la raiz de PostgreSQL local; se rechaza.'
    }
}

function Get-PgTool([string]$Name) {
    $exe = Join-Path $script:PgBin "$Name.exe"
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        throw "No se encontro $Name.exe. Ejecuta primero pg-local-install.ps1."
    }
    return $exe
}

function Test-ClusterRunning {
    return (Test-Path -LiteralPath (Join-Path $script:PgData 'postmaster.pid') -PathType Leaf)
}

function Restrict-ToCurrentUser([string]$Path) {
    # Quita la herencia y deja solo al usuario actual. icacls no recibe secretos.
    $user = "$env:USERDOMAIN\$env:USERNAME"
    & icacls.exe $Path /inheritance:r /grant:r "${user}:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo restringir el acceso a la ruta.' }
}

function New-RandomPassword([int]$Length = 32) {
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
    $bytes = New-Object byte[] $Length
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $chars = foreach ($b in $bytes) { $alphabet[$b % $alphabet.Length] }
    return (-join $chars)
}

function Get-PgPassword {
    if (-not (Test-Path -LiteralPath $script:PgPasswordFile -PathType Leaf)) {
        throw 'No existe el archivo de contrasena. Ejecuta pg-local-init.ps1.'
    }
    return (Get-Content -LiteralPath $script:PgPasswordFile -TotalCount 1)
}

function Test-PortBusy([int]$Port) {
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Parse($script:PgHost), $Port)
        $listener.Start()
        return $false
    } catch {
        return $true
    } finally {
        if ($listener) { $listener.Stop() }
    }
}

function Invoke-Psql([string]$Sql) {
    # La contrasena solo existe en el entorno de ESTE proceso y se borra al terminar. Nunca va en argumentos.
    $psql = Get-PgTool 'psql'
    $env:PGPASSWORD = Get-PgPassword
    try {
        $out = & $psql -X -q -t -A -h $script:PgHost -p $script:PgPort -U $script:PgUser -d $script:PgDatabase -c $Sql
        if ($LASTEXITCODE -ne 0) { throw 'psql fallo.' }
        return $out
    } finally {
        Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
    }
}
