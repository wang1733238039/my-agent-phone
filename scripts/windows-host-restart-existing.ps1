param(
    [Parameter(Mandatory=$true)][ValidateSet('stop','start')][string]$Action,
    [Parameter(Mandatory=$true)][string]$Program,
    [Parameter(Mandatory=$true)][string]$Node,
    [Parameter(Mandatory=$true)][string]$Configuration,
    [Parameter(Mandatory=$true)][string]$Launcher,
    [Parameter(Mandatory=$true)][string]$LauncherSha256
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
try {
    $taskName='CodexManage Host Agent'
    $task=Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $owner=[Security.Principal.NTAccount]::new($task.Principal.UserId).Translate([Security.Principal.SecurityIdentifier])
    $worker=Join-Path ([IO.Path]::GetFullPath($Program)) 'scripts\windows-desktop-worker.mjs'
    $expected='"'+$Node+'" "'+$worker+'" "'+$Configuration+'"'
    if($owner.Value -ne $sid.Value -or $task.Actions.Count -ne 1 -or
        $task.Actions[0].Execute -ne $Launcher -or $task.Actions[0].Arguments -ne $expected -or
        [IO.Path]::GetFileName($Launcher) -ne 'host-launcher.exe' -or
        (Get-FileHash -LiteralPath $Launcher -Algorithm SHA256).Hash.ToLowerInvariant() -ne $LauncherSha256 -or
        -not $task.Settings.Enabled){throw 'HOST_EXISTING_TASK_IDENTITY'}
    # Reuse the Host's retained-handle process tree cleanup, including supervised
    # children. Preserve the existing registration, triggers and enabled state.
    & (Join-Path $PSScriptRoot 'windows-host-task.ps1') -Action $Action -NodePath $Node -LauncherPath $Launcher -WorkerPath $worker -ConfigPath $Configuration -PreserveRegistration -CommandBudgetMs 45000
    if(-not $?){throw 'HOST_EXISTING_TASK_OPERATION_FAILED'}
}catch{
    # Do not emit task arguments, configuration or native exception contents.
    [Console]::Error.WriteLine('HOST_EXISTING_TASK_OPERATION_FAILED')
    exit 1
}
