param([Parameter(Mandatory=$true)][string]$ClientPath)
$ErrorActionPreference = 'Stop'
(Get-Item -LiteralPath $ClientPath).VersionInfo.ProductVersion
