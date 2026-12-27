param(
    [Parameter(Mandatory=$true)][ValidateSet('prepare','status','enable','disable')][string]$Action,
    [string]$State,
    [int]$Port=8798
)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
if(-not $State){$State=Join-Path $env:USERPROFILE '.config\agent-hub\windows-shared-desktop'}
$State=[IO.Path]::GetFullPath($State)
$sharedUser=[Security.Principal.WindowsIdentity]::GetCurrent().User
$configPath=Join-Path $State 'config.json'
$manifestPath=Join-Path $State 'installation.json'
$launcherPath=Join-Path $State 'launcher.exe'

function Assert-Private([string]$Path,[bool]$Directory=$false){
    $item=Get-Item -LiteralPath $Path -Force
    if($item.PSIsContainer -ne $Directory){throw 'SHARED_PATH_TYPE'}
    for($current=$item;$null -ne $current;$current=$current.Parent){
        if($current.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'SHARED_PATH_REPARSE'}
    }
    $acl=Get-Acl -LiteralPath $Path
    if(-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sharedUser.Value){throw 'SHARED_PATH_OWNER'}
    foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -ne $sharedUser.Value){throw 'SHARED_PATH_DACL'}
    }
}
function Protect-New([string]$Path,[bool]$Directory=$false){
    if($Directory){
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $rule=[Security.AccessControl.FileSystemAccessRule]::new($sharedUser,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    }else{
        $acl=[Security.AccessControl.FileSecurity]::new()
        $rule=[Security.AccessControl.FileSystemAccessRule]::new($sharedUser,'FullControl','Allow')
    }
    $acl.SetOwner($sharedUser)
    $acl.SetAccessRuleProtection($true,$false)
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $Path -AclObject $acl
    Assert-Private $Path $Directory
}
function Write-New([string]$Path,[string]$Text){
    if(Test-Path -LiteralPath $Path){throw 'SHARED_PRESERVE_EXISTING_FILE'}
    [IO.File]::WriteAllText($Path,$Text,[Text.UTF8Encoding]::new($false))
    Protect-New $Path
}
function Read-Manifest{
    Assert-Private $State $true
    Assert-Private $manifestPath
    Assert-Private $launcherPath
    Assert-Private $configPath
    $manifest=Get-Content -LiteralPath $manifestPath -Encoding UTF8 -Raw | ConvertFrom-Json
    if($manifest.format -ne 'agent-hub-windows-shared-installation-v1' -or $manifest.launcher -ne $launcherPath){throw 'SHARED_INSTALLATION_IDENTITY'}
    if((Get-FileHash -LiteralPath $launcherPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $manifest.launcherSha256){throw 'SHARED_LAUNCHER_MODIFIED'}
    $manifest
}
function Get-Override{
    [Environment]::GetEnvironmentVariable('CODEX_CLI_PATH','User')
}
function Get-Runtime([object]$Installation){
    $unavailable=[pscustomobject]@{ready=$false}
    try{
        $ownerPath=Join-Path $State 'owner.json'
        Assert-Private $ownerPath
        $owner=Get-Content -LiteralPath $ownerPath -Encoding UTF8 -Raw | ConvertFrom-Json
        if($owner.format -ne 'agent-hub-windows-shared-owner-v1' -or $owner.url -ne $Installation.url){return $unavailable}
        $launcher=Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner.launcherPid)"
        $executor=Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner.executorPid)"
        if($launcher.ExecutablePath -ne $launcherPath -or $executor.ParentProcessId -ne $launcher.ProcessId -or $executor.ExecutablePath -ne $owner.executable){return $unavailable}
        $desktop=Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$launcher.ParentProcessId)"
        if($desktop.Name -ne 'ChatGPT.exe'){return $unavailable}
        $original=Join-Path (Split-Path -Parent $desktop.ExecutablePath) 'resources\codex.exe'
        if($executor.ExecutablePath -ne $original){
            $staging=Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
            if(-not $executor.ExecutablePath.StartsWith($staging+'\',[StringComparison]::OrdinalIgnoreCase) -or
                $executor.ExecutablePath.Substring($staging.Length+1) -notmatch '\A[a-fA-F0-9]{16}\\codex\.exe\z' -or
                (Get-FileHash -LiteralPath $executor.ExecutablePath -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash){return $unavailable}
        }
        if((Get-Process -Id $launcher.ProcessId).SessionId -ne (Get-Process -Id $PID).SessionId){return $unavailable}
        $uri=[Uri]$Installation.url
        $listeners=@(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $uri.Port -ErrorAction SilentlyContinue)
        if($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne $executor.ProcessId){return $unavailable}
        [pscustomobject]@{ready=$true;desktopPid=$desktop.ProcessId;executorPid=$executor.ProcessId;executable=$executor.ExecutablePath}
    }catch{return $unavailable}
}
function Announce-Environment{
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AgentHubSharedEnvironmentNotice { [DllImport("user32.dll")] public static extern IntPtr GetShellWindow(); [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr h,uint m,UIntPtr w,string l,uint f,uint t,out UIntPtr r); }'
    $notice=[UIntPtr]::Zero
    $shellWindow=[AgentHubSharedEnvironmentNotice]::GetShellWindow()
    if($shellWindow -ne [IntPtr]::Zero){[void][AgentHubSharedEnvironmentNotice]::SendMessageTimeout($shellWindow,0x1a,[UIntPtr]::Zero,'Environment',2,2000,[ref]$notice)}
}

if($Action -eq 'prepare'){
    if($Port -lt 1024 -or $Port -gt 65535){throw 'SHARED_PORT_INVALID'}
    if(Test-Path -LiteralPath $manifestPath){
        $installed=Read-Manifest
        [pscustomobject]@{prepared=$true;preserved=$true;state=$State;url=$installed.url;enabled=((Get-Override) -eq $launcherPath);desktopRestartRequired=$true} | ConvertTo-Json -Compress
        exit
    }
    if(Test-Path -LiteralPath $State){
        Assert-Private $State $true
        if(@(Get-ChildItem -LiteralPath $State -Force).Count -ne 0){throw 'SHARED_PRESERVE_UNMANAGED_STATE'}
    }else{
        [void][IO.Directory]::CreateDirectory($State)
        Protect-New $State $true
    }
    $source=Join-Path $PSScriptRoot '..\packages\codex-adapter\windows\desktop-shared-launcher.cs'
    if(-not (Test-Path -LiteralPath $source -PathType Leaf)){throw 'SHARED_SOURCE_MISSING'}
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $compileOutput=& $compiler /nologo /target:exe /optimize+ /reference:System.Web.Extensions.dll "/out:$launcherPath" $source 2>&1
    if($LASTEXITCODE -ne 0){throw 'SHARED_LAUNCHER_COMPILATION_FAILED'}
    Protect-New $launcherPath
    $tokenPath=Join-Path $State 'capability-token'
    $random=[byte[]]::new(32)
    $rng=[Security.Cryptography.RandomNumberGenerator]::Create()
    try{$rng.GetBytes($random)}finally{$rng.Dispose()}
    $token=[Convert]::ToBase64String($random).TrimEnd('=').Replace('+','-').Replace('/','_')
    Write-New $tokenPath $token
    Write-New (Join-Path $State 'service.lock') ''
    Write-New (Join-Path $State 'owner.json') '{}'
    Write-New (Join-Path $State 'transport-state.json') '{}'
    $url="ws://127.0.0.1:$Port"
    Write-New $configPath (@{format='agent-hub-windows-shared-v1';url=$url;tokenFile=$tokenPath} | ConvertTo-Json -Compress)
    $previous=Get-Override
    if(-not [string]::IsNullOrWhiteSpace($previous)){throw 'SHARED_PRESERVE_OTHER_EXECUTABLE_OVERRIDE'}
    Write-New $manifestPath (@{format='agent-hub-windows-shared-installation-v1';launcher=$launcherPath;url=$url;previousOverride=$previous;sourceSha256=(Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant();launcherSha256=(Get-FileHash -LiteralPath $launcherPath -Algorithm SHA256).Hash.ToLowerInvariant()} | ConvertTo-Json -Compress)
    [pscustomobject]@{prepared=$true;state=$State;url=$url;enabled=$false;desktopProcessesStarted=0} | ConvertTo-Json -Compress
    exit
}
if(-not (Test-Path -LiteralPath $manifestPath)){
    [pscustomobject]@{prepared=$false;enabled=$false;desktopProcessesStarted=0} | ConvertTo-Json -Compress
    exit
}
$installed=Read-Manifest
$current=Get-Override
if($Action -eq 'enable'){
    if(-not [string]::IsNullOrWhiteSpace($current) -and $current -ne $launcherPath){throw 'SHARED_PRESERVE_OTHER_EXECUTABLE_OVERRIDE'}
    [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$launcherPath,'User')
    Announce-Environment
}elseif($Action -eq 'disable'){
    if($current -eq $launcherPath){
        [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH',$installed.previousOverride,'User')
        Announce-Environment
    }
}
[pscustomobject]@{prepared=$true;state=$State;url=$installed.url;enabled=((Get-Override) -eq $launcherPath);runtime=(Get-Runtime $installed);desktopRestartRequired=$true;desktopProcessesStarted=0} | ConvertTo-Json -Compress -Depth 4
