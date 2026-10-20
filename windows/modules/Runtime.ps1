# Shared persistent-process and notification runtime. Legacy setup stays native.
function Invoke-NEEMRuntime {
    param([string[]]$CommandArguments)
    if ($DryRun) { Write-Info 'Would run the Neem persistent-process runtime.'; return }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw 'Install Node.js 22.18 or newer to use persistent processes and alerts.'
    }
    & node (Join-Path $script:ProjectRoot 'runtime\cli.mjs') @CommandArguments
    if ($LASTEXITCODE -ne 0) { throw 'Neem runtime command failed. Review the message above.' }
}

function Read-NEEMMenuKey {
    return $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown').VirtualKeyCode
}

function Select-NEEMRuntimeAction {
    param([string]$Title, [object[]]$Actions, [string]$SelectedId)
    $cursor = 0
    for ($index = 0; $index -lt $Actions.Count; $index++) {
        if ($Actions[$index].Id -eq $SelectedId) { $cursor = $index }
    }
    Clear-Host
    Show-Brand
    Write-Rule $Title
    Write-Theme -Text '  Up/Down move  |  Enter select  |  Esc return' -Role Muted
    Write-Host ''
    $listTop = $Host.UI.RawUI.CursorPosition.Y
    $render = {
        try { $Host.UI.RawUI.CursorPosition = [System.Management.Automation.Host.Coordinates]::new(0, $listTop) } catch {}
        for ($index = 0; $index -lt $Actions.Count; $index++) {
            $pointer = if ($index -eq $cursor) { '>' } else { ' ' }
            $role = if ($index -eq $cursor) { 'Selected' } elseif ($Actions[$index].Id -eq 'return') { 'Muted' } else { 'Primary' }
            Write-Theme -Text ("  {0} {1,-40}" -f $pointer, $Actions[$index].Label) -Role $role
        }
        Write-Theme -Text ("      {0,-68}" -f $Actions[$cursor].Hint) -Role Secondary
    }
    & $render
    while ($true) {
        switch (Read-NEEMMenuKey) {
            38 { $cursor = ($cursor - 1 + $Actions.Count) % $Actions.Count }
            40 { $cursor = ($cursor + 1) % $Actions.Count }
            13 { return $Actions[$cursor].Id }
            27 { return 'return' }
        }
        & $render
    }
}

function Show-PersistentProcessManager {
    $actions = @(
        [pscustomobject]@{ Id='list'; Label='List saved apps'; Hint='See saved settings, live status and recent restore errors.' }
        [pscustomobject]@{ Id='add'; Label='Save a PM2 app'; Hint='Keep a copy of its launch settings for automatic recovery.' }
        [pscustomobject]@{ Id='pause'; Label='Pause an app'; Hint='Stop the app and keep it stopped until you resume it.' }
        [pscustomobject]@{ Id='resume'; Label='Resume an app'; Hint='Clear its pause or crash limit and restore it.' }
        [pscustomobject]@{ Id='restore'; Label='Restore saved apps'; Hint='Recover enabled apps that are missing or stopped.' }
        [pscustomobject]@{ Id='install'; Label='Install boot service'; Hint='Start Neem automatically using this OS account.' }
        [pscustomobject]@{ Id='status'; Label='Boot service status'; Hint='Check whether automatic startup is registered.' }
        [pscustomobject]@{ Id='drift'; Label='Compare live and saved config'; Hint='Show changed settings with secret values hidden.' }
        [pscustomobject]@{ Id='return'; Label='Return to main menu'; Hint='Leave persistent process management.' }
    )
    $action = 'list'
    while ($true) {
        $action = Select-NEEMRuntimeAction -Title 'PERSISTENT PROCESSES' -Actions $actions -SelectedId $action
        if ($action -eq 'return') { return }
        Clear-Host
        Show-Brand
        Write-Host ''
        try {
            if ($action -in @('add','pause','resume','drift')) {
                Write-Rule 'CHOOSE APP'
                $prompt = if ($action -eq 'add') { 'PM2 app name or id (Enter to go back)' } else { 'Saved app name (Enter to go back)' }
                $name = Read-Host $prompt
                if (-not $name) { continue }
                Invoke-NEEMRuntime -CommandArguments @('persist', $action, $name)
            } else {
                switch ($action) {
                    'list' { Invoke-NEEMRuntime -CommandArguments @('persist','list') }
                    'restore' { Invoke-NEEMRuntime -CommandArguments @('persist','restore-all') }
                    'install' { Invoke-NEEMRuntime -CommandArguments @('service','install') }
                    'status' { Invoke-NEEMRuntime -CommandArguments @('service','status') }
                }
            }
        } catch { Write-Warn $_.Exception.Message }
        if (-not $DryRun) { [void](Read-Host 'Press Enter to return to Persistent processes') }
    }
}

function Show-TelegramAlertManager {
    $actions = @(
        [pscustomobject]@{ Id='status'; Label='Alert status'; Hint='Check delivery settings and queued notifications.' }
        [pscustomobject]@{ Id='setup'; Label='Set up alerts'; Hint='Connect your bot and choose the chats allowed to receive alerts.' }
        [pscustomobject]@{ Id='test'; Label='Send a test alert'; Hint='Send a test message to your saved chats.' }
        [pscustomobject]@{ Id='enable'; Label='Enable alerts'; Hint='Resume notifications for the events you selected.' }
        [pscustomobject]@{ Id='disable'; Label='Disable alerts'; Hint='Stop notifications and clear pending messages.' }
        [pscustomobject]@{ Id='rotate-token'; Label='Replace bot token'; Hint='Validate a new token before replacing the saved credential.' }
        [pscustomobject]@{ Id='remove'; Label='Remove Telegram settings'; Hint='Delete the saved credential, rules and pending messages.' }
        [pscustomobject]@{ Id='return'; Label='Return to main menu'; Hint='Leave Telegram alert settings.' }
    )
    $action = 'status'
    while ($true) {
        $action = Select-NEEMRuntimeAction -Title 'TELEGRAM ALERTS' -Actions $actions -SelectedId $action
        if ($action -eq 'return') { return }
        Clear-Host
        Show-Brand
        Write-Host ''
        try { Invoke-NEEMRuntime -CommandArguments @('notify','telegram',$action) }
        catch { Write-Warn $_.Exception.Message }
        if (-not $DryRun) { [void](Read-Host 'Press Enter to return to Telegram alerts') }
    }
}
