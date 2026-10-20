# Compatibility entry point. The maintained Windows implementation lives under windows/.
#Requires -Version 5.1

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Health,
    [switch]$Backup,
    [switch]$CreateDatabaseUser,
    [switch]$CreateGlobalDatabaseUser,
    [switch]$ListDatabaseUsers,
    [switch]$Update,
    [switch]$Help,
    [switch]$NoElevate,
    [Parameter(Position=0, ValueFromRemainingArguments=$true)]
    [string[]]$RuntimeArguments
)

& (Join-Path $PSScriptRoot 'windows\neem.ps1') @PSBoundParameters
