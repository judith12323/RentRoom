# 註冊 Windows 工作排程器：每天 12:00 與 00:00 自動執行 RENT_RADAR 本機 FB 社團同步與抓取
# 支援：若錯過時間（電腦關機／休眠），開機後自動補跑；支援筆電使用電池時也能執行。
#
# 使用方式：
#   powershell -ExecutionPolicy Bypass -File scripts\register_fb_schedule.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\register_fb_schedule.ps1 -Unregister

param(
  [switch]$Unregister
)

$TaskName = 'RENT_RADAR_FB_TwiceDaily'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$RunnerScript = Join-Path $RepoRoot 'scripts\run_fb_scheduled.ps1'

if ($Unregister) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "✅ 已移除 Windows 排程任務：$TaskName"
  } else {
    Write-Output "ℹ 找不到排程任務：$TaskName"
  }
  exit 0
}

$Action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$RunnerScript`"" `
  -WorkingDirectory $RepoRoot

$TriggerNoon = New-ScheduledTaskTrigger -Daily -At '12:00'
$TriggerMidnight = New-ScheduledTaskTrigger -Daily -At '00:00'

$Settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -MultipleInstances IgnoreNew

$Principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive `
  -RunLevel Limited

Register-ScheduledTask `
  -TaskName $TaskName `
  -Description '每天 12:00 與 00:00 自動同步新加入的雙北 FB 租屋社團、抓取貼文並推送至 GitHub Pages' `
  -Action $Action `
  -Trigger @($TriggerNoon, $TriggerMidnight) `
  -Settings $Settings `
  -Principal $Principal `
  -Force | Out-Null

$Task = Get-ScheduledTask -TaskName $TaskName
$Info = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Output "✅ 已成功註冊 Windows 排程任務：$($Task.TaskName)"
Write-Output "   排程時段：每天 12:00 與 00:00（錯過開機後自動補跑）"
Write-Output "   執行腳本：$RunnerScript"
Write-Output "   下次執行：$($Info.NextRunTime)"
