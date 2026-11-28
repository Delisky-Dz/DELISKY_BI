$ErrorActionPreference = 'Stop'
Get-ScheduledTask -TaskName 'DELISKY Recruitment Sync' | Select-Object TaskName,State,Actions,Triggers
Get-ScheduledTaskInfo -TaskName 'DELISKY Recruitment Sync' | Select-Object LastRunTime,LastTaskResult,NextRunTime
