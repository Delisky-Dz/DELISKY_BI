$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
$env:DB_NAME = 'delisky_bi'
& '.\.venv\Scripts\python.exe' manage.py sync_cloud_recruitment --settings=config.settings.production
exit $LASTEXITCODE
