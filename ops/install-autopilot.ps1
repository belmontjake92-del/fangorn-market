# Register (or replace) the hourly "Fangorn Market Autopilot" task for the current user.
# It only runs while you're logged in, and it never starts a second copy while one is running.
#
# Install:   powershell -ExecutionPolicy Bypass -File ops\install-autopilot.ps1
# Run now:   Start-ScheduledTask -TaskName "Fangorn Market Autopilot"
# Pause:     Disable-ScheduledTask -TaskName "Fangorn Market Autopilot"
# Remove:    Unregister-ScheduledTask -TaskName "Fangorn Market Autopilot" -Confirm:$false

$ErrorActionPreference = "Stop"
$name = "Fangorn Market Autopilot"
$script = Join-Path $PSScriptRoot "autopilot.ps1"

$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Hours 1)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 75)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description "Runs Fangorn Market's signed-price agents on both testnets every hour." -Force | Out-Null

Write-Output "Installed '$name'. First run in about a minute, then every hour."
