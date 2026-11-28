param([string]$Account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$python = Join-Path $project '.venv\Scripts\python.exe'
if (!(Test-Path -LiteralPath $python)) { throw 'Project Python missing' }
$runner = Join-Path $PSScriptRoot 'run_recruitment_sync.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $project -Argument ('-NoProfile -NonInteractive -File "{0}"' -f $runner)
$boot = New-ScheduledTaskTrigger -AtStartup
$boot.Delay = 'PT2M'
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $Account -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'DELISKY Recruitment Sync' -Action $action -Trigger @($boot,$repeat) -Settings $settings -Principal $principal -Force
