# Registra (ou atualiza) a tarefa agendada "durable-ctl": sobe no login do Windows e reinicia se cair.
# Uso: powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 [-Remove] [-Name durable-ctl]
param([switch]$Remove, [string]$Name = "durable-ctl")
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if ($Remove) {
    Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction SilentlyContinue
    # Stop-ScheduledTask does not reliably end the supervisor loop: kill it FIRST, or it restarts node 60 s later.
    $escaped = [Management.Automation.WildcardPattern]::Escape($root)
    Get-CimInstance Win32_Process -Filter "name='powershell.exe'" |
        Where-Object { $_.CommandLine -like "*$escaped*while*main.ts*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    # Then the daemon itself, through its lock file.
    $pidFile = Join-Path $root "data\daemon.pid"
    if (Test-Path $pidFile) {
        $daemon = [int](Get-Content $pidFile)
        Stop-Process -Id $daemon -ErrorAction SilentlyContinue
        Remove-Item $pidFile -ErrorAction SilentlyContinue
    }
    "Tarefa $Name removida."
    return
}

$node = (Get-Command node -ErrorAction Stop).Source
New-Item -ItemType Directory -Force -Path (Join-Path $root "data") | Out-Null
# Supervisor loop: Task Scheduler's restart settings only cover a task that fails to START, not a process that
# dies later. Exit 0 = intentional (stopped, or another instance holds data/daemon.pid): stop. Anything else: wait 1 min
# and start again; durable work resumes where it stopped.
# The daemon writes its own UTF-8 log (--log): no shell redirection, no nested quoting.
$cmd = "Set-Location '$root'; while (`$true) { & '$node' src/main.ts --log data/daemon.log; if (`$LASTEXITCODE -eq 0) { break }; " +
    "[IO.File]::AppendAllText('$root\data\daemon.log', (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [service] daemon saiu com ' + `$LASTEXITCODE + '; reiniciando em 60s' + [Environment]::NewLine); Start-Sleep 60 }"
# No double quotes inside $cmd: it travels inside -Command "...".
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$cmd`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# RestartCount still covers a failed start (e.g. node missing at logon).
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $Name -Action $action -Trigger $trigger -Settings $settings -Force `
    -Description "durable-ctl: agentes duráveis no Discord ($root)" | Out-Null
"Tarefa $Name registrada (log: $root\data\daemon.log)."
"Iniciar agora: Start-ScheduledTask -TaskName $Name"
"Remover:       powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Remove"
