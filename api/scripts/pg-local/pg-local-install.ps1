<#
.SYNOPSIS
  Descarga y extrae PostgreSQL 17.12 portable (Windows x64) en %LOCALAPPDATA%\mx-financore\pg.
  NO SE EJECUTA AUTOMATICAMENTE. Solo lo ejecuta una persona, con la URL y el SHA-256 que ella aporta.

.DESCRIPTION
  - Solo HTTPS y solo desde un host de la lista permitida (-AllowedHost).
  - Exige -Sha256: el hash que la persona obtiene de una fuente independiente. El hash calculado
    localmente NO es una prueba independiente; solo se compara con el esperado.
  - Verifica la firma Authenticode de postgres.exe, pg_ctl.exe, initdb.exe y psql.exe.
  - Rechaza entradas del ZIP que salgan del directorio de destino.
  - No modifica servicios, PATH, registro ni Microsoft Defender.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Url,
    [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$Sha256,
    [string]$AllowedHost = 'get.enterprisedb.com',
    [string]$ExpectedSigner = 'EnterpriseDB'
)

. (Join-Path $PSScriptRoot '_common.ps1')
Assert-SafeRoot

$uri = [System.Uri]$Url
if ($uri.Scheme -ne 'https') { throw 'Solo se permite HTTPS.' }
if ($uri.Host -ne $AllowedHost) { throw 'El host de descarga no esta en la lista permitida.' }

$zipPath = Join-Path $script:PgDownload 'postgresql-portable.zip'
$binRoot = Join-Path $script:PgRoot 'bin'
if (Test-Path -LiteralPath (Join-Path $script:PgBin 'postgres.exe')) { throw 'Ya hay binarios instalados. Usa pg-local-clean.ps1 -All para reinstalar.' }

New-Item -ItemType Directory -Force -Path $script:PgDownload | Out-Null
Restrict-ToCurrentUser $script:PgRoot

Write-Host 'Descargando...'
Invoke-WebRequest -Uri $uri -OutFile $zipPath -UseBasicParsing

$actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
if ($actual -ne $Sha256.ToUpperInvariant()) {
    Remove-Item -LiteralPath $zipPath -Force
    throw 'El SHA-256 no coincide con el esperado. Archivo eliminado; nada se extrajo.'
}
Write-Host "SHA-256 coincide con el valor aportado: $actual"

# Extraccion segura: ninguna entrada puede salir del destino (zip-slip).
Add-Type -AssemblyName System.IO.Compression.FileSystem
$staging = Join-Path $script:PgRoot 'staging'
if (Test-Path -LiteralPath $staging) { Assert-UnderRoot $staging; Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Force -Path $staging | Out-Null
$stagingFull = [System.IO.Path]::GetFullPath($staging).TrimEnd('\') + '\'
$archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
try {
    foreach ($entry in $archive.Entries) {
        $target = [System.IO.Path]::GetFullPath((Join-Path $staging $entry.FullName))
        if (-not $target.StartsWith($stagingFull, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'El ZIP contiene una ruta que sale del destino; se rechaza.'
        }
        if ($entry.FullName.EndsWith('/')) { New-Item -ItemType Directory -Force -Path $target | Out-Null; continue }
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
    }
} finally {
    $archive.Dispose()
}

# Firma Authenticode de los ejecutables que se van a usar.
foreach ($name in 'postgres', 'pg_ctl', 'initdb', 'psql') {
    $exe = Get-ChildItem -LiteralPath $staging -Recurse -Filter "$name.exe" | Select-Object -First 1
    if (-not $exe) { throw "Falta $name.exe en el ZIP." }
    $sig = Get-AuthenticodeSignature -LiteralPath $exe.FullName
    if ($sig.Status -ne 'Valid') { throw "Firma invalida en $name.exe." }
    if ($sig.SignerCertificate.Subject -notmatch [regex]::Escape($ExpectedSigner)) { throw "El firmante de $name.exe no es el esperado." }
}

# Version exacta.
$pgExe = (Get-ChildItem -LiteralPath $staging -Recurse -Filter 'postgres.exe' | Select-Object -First 1).FullName
$version = (& $pgExe --version)
if ($version -notmatch [regex]::Escape($script:PgVersion)) { throw "Version inesperada (se esperaba $($script:PgVersion))." }

New-Item -ItemType Directory -Force -Path $binRoot | Out-Null
Move-Item -LiteralPath (Join-Path $staging '*') -Destination $binRoot
Remove-Item -LiteralPath $staging -Recurse -Force
Remove-Item -LiteralPath $zipPath -Force
Write-Host "Instalado: $version"
Write-Host 'Siguiente paso: pg-local-init.ps1'
