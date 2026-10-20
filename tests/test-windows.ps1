$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'TestHelpers.ps1')

Write-Host 'Windows PowerShell suite'

$entry = Join-Path $root 'windows\neem.ps1'
$modules = @(Get-ChildItem (Join-Path $root 'windows\modules') -Filter '*.ps1' | Sort-Object Name)
Assert-Equal 8 $modules.Count 'eight focused PowerShell modules are present'

foreach ($file in @((Get-Item $entry)) + $modules) {
    $errors = $null
    $tokens = $null
    [void][Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    Assert-Equal 0 $errors.Count "$($file.Name) parses successfully"
}

$expectedModules = @('Core.ps1','Packages.ps1','Web.ps1','Health.ps1','MySQL.ps1','Components.ps1','Runtime.ps1','Menu.ps1')
$entryText = Get-Content $entry -Raw
foreach ($moduleName in $expectedModules) {
    Assert-True $entryText.Contains("'$moduleName'") "entry point loads $moduleName"
}

$script:ProjectRoot = $root
$script:Version = (Get-Content (Join-Path $root 'VERSION') -Raw).Trim()
$script:PackageManager = 'test'
$script:SupportsTrueColor = $false
$script:SupportsHyperlinks = $false
$script:Theme = @{}
foreach ($moduleName in $expectedModules) {
    . (Join-Path $root "windows\modules\$moduleName")
}

Assert-True (Test-Domain 'example.com') 'domain validator accepts a normal hostname'
Assert-True (Test-Domain 'api.dev.example.co.uk') 'domain validator accepts subdomains'
Assert-True (-not (Test-Domain 'https://example.com')) 'domain validator rejects URLs'
Assert-True (-not (Test-Domain 'bad_name.example')) 'domain validator rejects underscores'
Assert-True (Test-Port '1') 'port validator accepts the minimum port'
Assert-True (Test-Port '65535') 'port validator accepts the maximum port'
Assert-True (-not (Test-Port '0')) 'port validator rejects port zero'
Assert-True (-not (Test-Port '65536')) 'port validator rejects ports above 65535'
Assert-True (-not (Test-Port 'abc')) 'port validator rejects non-numeric input'
Assert-True (-not (Test-CloudflareTunnelToken 'not-a-token')) 'tunnel validator rejects malformed tokens'

$profilePath = [Environment]::GetFolderPath('UserProfile')
Assert-Equal ([IO.Path]::GetFullPath((Join-Path $profilePath 'NEEM Test'))) (Resolve-BackupDirectory '~/NEEM Test') 'backup paths expand tilde'
Assert-Equal 'C:\NEEM Test' (Resolve-BackupDirectory 'C:/NEEM Test') 'backup paths accept forward-slash Windows paths'
Assert-Equal 'C:\NEEM Test' (Resolve-BackupDirectory '/c/NEEM Test') 'backup paths accept Git Bash drive paths'
Assert-Equal 'C:\NEEM Test' (Resolve-BackupDirectory '/mnt/c/NEEM Test') 'backup paths accept WSL drive paths'
Assert-Equal 'C:\NEEM Test' (Resolve-BackupDirectory '"C:\NEEM Test"') 'backup paths remove pasted quotes'

$catalog = @(Get-ComponentCatalog)
Assert-True ($catalog.Count -ge 8) 'component catalog contains the supported stack'
Assert-Equal $catalog.Count @($catalog.Name | Select-Object -Unique).Count 'component names are unique'
$actions = @(Get-MainActions)
Assert-True ($actions.Count -ge 10) 'main menu exposes all primary workflows'
Assert-Equal $actions.Count @($actions.Id | Select-Object -Unique).Count 'main-menu identifiers are unique'

$powerShell = (Get-Command powershell.exe).Source
foreach ($scriptPath in @('neem.ps1','windows\neem.ps1')) {
    $quotedPath = '"' + (Join-Path $root $scriptPath) + '"'
    $result = Invoke-TestProcess $powerShell "-NoLogo -NoProfile -ExecutionPolicy Bypass -File $quotedPath -Help" $root
    Assert-Equal 0 $result.ExitCode "$scriptPath help exits successfully"
    Assert-True $result.Output.Contains("NEEM Stack Setup v$script:Version") "$scriptPath reads the shared version"
    Assert-True $result.Output.Contains('-Backup') "$scriptPath help includes backup commands"
    if (Get-Command node -ErrorAction SilentlyContinue) {
        $runtimeHelp = Invoke-TestProcess $powerShell "-NoLogo -NoProfile -ExecutionPolicy Bypass -File $quotedPath persist --help" $root
        Assert-Equal 0 $runtimeHelp.ExitCode "$scriptPath forwards persistent commands without elevation"
        Assert-True $runtimeHelp.Output.Contains('persist add --file') "$scriptPath preserves runtime help and command arguments"
    }
}

$invalid = Invoke-TestProcess $powerShell ('-NoLogo -NoProfile -ExecutionPolicy Bypass -File "' + $entry + '" -NotARealOption') $root
Assert-True ($invalid.ExitCode -ne 0) 'PowerShell rejects unknown command-line options'
Assert-True ($invalid.Output -match 'NotARealOption') 'PowerShell identifies the unknown option'

foreach ($module in $modules) {
    $bytes = [IO.File]::ReadAllBytes($module.FullName)
    Assert-True ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) "$($module.Name) is PowerShell 5.1-safe UTF-8"
}

$nodeMetadata = '[{"version":"v26.1.0","lts":false},{"version":"v24.9.0","lts":"Example"},{"version":"v24.10.0","lts":"Example"}]'
Assert-Equal '24.10.0' (ConvertFrom-ProductionMetadata node $nodeMetadata) 'native Node parser excludes current releases and sorts patches numerically'
$mysqlMetadata = '<option value="26.7">26.7.0</option><option value="9.7">9.7.2 LTS</option><option value="8.4">8.4.11 LTS</option>'
Assert-Equal '9.7.2' (ConvertFrom-ProductionMetadata mysql $mysqlMetadata) 'native MySQL parser requires an LTS label'
$nginxMetadata = '<h4>Mainline version</h4>nginx-1.31.5.tar.gz<h4>Stable version</h4>nginx-1.30.4.tar.gz<h4>Legacy versions</h4>nginx-1.28.3.tar.gz'
Assert-Equal '1.30.4' (ConvertFrom-ProductionMetadata nginx $nginxMetadata) 'native Nginx parser excludes mainline and legacy'
foreach ($component in @('node','mysql','nginx')) {
    $rejected = $false
    try { ConvertFrom-ProductionMetadata $component '[]' } catch { $rejected = $true }
    Assert-True $rejected "$component rejects missing release metadata"
}

# Mock external package commands to verify version arguments without installing.
function Get-ProductionVersion { param($Component) return '24.10.0' }
function winget { $script:PackageArguments = @($args); $global:LASTEXITCODE = 0 }
function choco { $script:PackageArguments = @($args); $global:LASTEXITCODE = 0 }
$DryRun = $false
$script:PackageManager = 'winget'
Install-ProductionPackage node OpenJS.NodeJS.LTS nodejs-lts
Assert-True (($script:PackageArguments -join ' ') -match '--version 24.10.0') 'winget installs the resolved exact patch'
$script:PackageManager = 'choco'
Install-ProductionPackage node OpenJS.NodeJS.LTS nodejs-lts
Assert-True (($script:PackageArguments -join ' ') -match '--version 24.10.0') 'Chocolatey installs the resolved exact patch'
$DryRun = $true
function Get-ProductionVersion { throw 'Dry run must not fetch metadata' }
Install-ProductionPackage node OpenJS.NodeJS.LTS nodejs-lts
Assert-True $true 'release selection dry run works without network access'

& {
    $script:RemovalCalls = @()
    function Select-Components { @(Get-ComponentCatalog | Where-Object { $_.Probe -in @('node','pm2') }) }
    function Confirm-Action { return $true }
    function Remove-Node { $script:RemovalCalls += 'node' }
    function Remove-PM2 { $script:RemovalCalls += 'pm2' }
    Invoke-ComponentWorkflow -Mode Remove
    Assert-Equal 'pm2,node' ($script:RemovalCalls -join ',') 'Windows removes PM2 before its Node runtime'
}

& {
    $DryRun = $false
    $script:PasswordSql = ''
    function Get-Command { [pscustomobject]@{ Source='Invoke-PasswordTestMysql' } }
    function Invoke-PasswordTestMysql {
        $global:LASTEXITCODE = 0
        if (($args -join ' ') -match 'SELECT JSON_ARRAY') { '["theuser","%"]' }
        else { $script:PasswordSql = $input -join "`n" }
    }
    function Read-Host { '' }
    function Read-HiddenPasteInput { ConvertTo-SecureString "long-password'with\quote" -AsPlainText -Force }
    function Select-MySQLDatabase { param($Databases,$Title) $Databases[0] }
    function Confirm-Action { $false }
    Set-MySQLUserPassword
    Assert-Equal '' $script:PasswordSql 'cancelled Windows password change executes no SQL'
    function Confirm-Action { $true }
    Set-MySQLUserPassword
    Assert-True ($script:PasswordSql.Contains("ALTER USER 'theuser'@'%'")) 'Windows password change targets the selected account host'
    Assert-True ($script:PasswordSql.Contains("long-password''with\quote")) 'Windows password change escapes quotes without corrupting backslashes'
}

& {
    $fixture = Join-Path ([IO.Path]::GetTempPath()) ('neem gzip ' + [guid]::NewGuid())
    [void][IO.Directory]::CreateDirectory($fixture)
    $raw = Join-Path $fixture 'backup.sql'
    $archive = "$raw.gz"
    try {
        [IO.File]::WriteAllText($raw, 'SELECT ''hello world'';')
        Compress-MySQLDump -Source $raw -Target $archive
        Assert-True (-not (Test-Path -LiteralPath $raw)) 'successful gzip removes raw SQL'
        $stream = [IO.File]::OpenRead($archive)
        $gzip = [IO.Compression.GZipStream]::new($stream, [IO.Compression.CompressionMode]::Decompress)
        $reader = [IO.StreamReader]::new($gzip)
        try { Assert-Equal 'SELECT ''hello world'';' $reader.ReadToEnd() 'gzip backup preserves SQL content' }
        finally { $reader.Dispose(); $gzip.Dispose(); $stream.Dispose() }
        [IO.File]::WriteAllText($raw, 'retained')
        $failed = $false
        try { Compress-MySQLDump -Source $raw -Target $archive } catch { $failed = $true }
        Assert-True $failed 'gzip refuses to overwrite an existing backup'
        Assert-True (Test-Path -LiteralPath $raw) 'failed gzip retains raw SQL'
    } finally {
        Remove-Item -LiteralPath $raw, $archive -Force -ErrorAction SilentlyContinue
        [IO.Directory]::Delete($fixture)
    }
}

& {
    function Clear-Host {}
    function Show-Brand {}
    function Write-Rule {}
    function Write-Theme {}
    function Read-NEEMMenuKey {
        if ($script:RuntimeKeys.Count -eq 0) { throw 'Runtime menu consumed too many keys.' }
        return $script:RuntimeKeys.Dequeue()
    }
    $options = @(
        [pscustomobject]@{ Id='list'; Label='List saved apps'; Hint='View status.' }
        [pscustomobject]@{ Id='add'; Label='Save app'; Hint='Save config.' }
        [pscustomobject]@{ Id='return'; Label='Return to main menu'; Hint='Go back.' }
    )
    $script:RuntimeKeys = [Collections.Generic.Queue[int]]::new()
    @(40,13) | ForEach-Object { $script:RuntimeKeys.Enqueue($_) }
    Assert-Equal 'add' (Select-NEEMRuntimeAction TEST $options list) 'runtime menu uses Down and Enter to select an action'
    @(38,13) | ForEach-Object { $script:RuntimeKeys.Enqueue($_) }
    Assert-Equal 'return' (Select-NEEMRuntimeAction TEST $options list) 'runtime menu wraps Up to the visible return item'
    $script:RuntimeKeys.Enqueue(27)
    Assert-Equal 'return' (Select-NEEMRuntimeAction TEST $options add) 'Escape returns without running the highlighted action'
    $script:RuntimeKeys.Enqueue(13)
    Assert-Equal 'add' (Select-NEEMRuntimeAction TEST $options add) 'runtime menu preserves the previous highlight'
}
& {
    $script:RuntimeVisits = 0
    $script:RuntimeCalls = @()
    $script:RuntimePrompts = @()
    $DryRun = $false
    function Clear-Host {}
    function Show-Brand {}
    function Select-NEEMRuntimeAction {
        param($Title, $Actions, $SelectedId)
        $script:RuntimeVisits++
        if ($script:RuntimeVisits -eq 1) { return 'status' }
        Assert-Equal 'status' $SelectedId 'submenu remembers the completed action'
        return 'return'
    }
    function Invoke-NEEMRuntime { param($CommandArguments); $script:RuntimeCalls += ($CommandArguments -join ' '); throw 'Simulated offline state' }
    function Write-Warn {}
    function Read-Host { param($Prompt); $script:RuntimePrompts += $Prompt; return '' }
    Show-TelegramAlertManager
    Assert-Equal 'notify telegram status' $script:RuntimeCalls[0] 'Telegram submenu dispatches its selected action'
    Assert-Equal 2 $script:RuntimeVisits 'Telegram submenu remains open after an action fails'
    Assert-Equal 1 $script:RuntimePrompts.Count 'Escape adds no extra continue prompt'
    $script:RuntimeVisits = 0
    Show-PersistentProcessManager
    Assert-Equal 'service status' $script:RuntimeCalls[1] 'persistent submenu dispatches boot service status'
    Assert-Equal 2 $script:RuntimeVisits 'persistent submenu stays open until return is selected'
}

Write-Host "`nWindows PowerShell suite passed ($script:TestCount assertions)." -ForegroundColor Green
