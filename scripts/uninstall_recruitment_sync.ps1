$ErrorActionPreference = 'Stop'
Unregister-ScheduledTask -TaskName 'DELISKY Recruitment Sync' -Confirm:$false
