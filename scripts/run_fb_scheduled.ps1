# RENT_RADAR 本機 FB 社團自動排程腳本（每天 12:00 與 00:00 由 Windows 工作排程器執行）
# 功能：
#   1. 先同步最新 GitHub main（避免與雲端 12:00/00:00 排程衝突）
#   2. 執行 node scrapers/fetch_fb_local.js（自動先掃描 /groups/joins/ 匯入新社團 -> 抓貼文 -> AI 過濾合併）
#   3. 若有更新（fb_groups.json / listings.json / seen.json），自動 commit 並 push 到 GitHub
#   4. 若 push 時剛好遇到雲端 GitHub Actions 剛推送新資料，自動無衝突重整合併再推一次

$ErrorActionPreference = 'Continue'
chcp 65001 > $null
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$LogFile = Join-Path $RepoRoot 'data\fb_scheduled.log'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null

function Write-Log($msg) {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
  Write-Output $line
  Add-Content -Path $LogFile -Value $line -Encoding UTF8
}

Write-Log "========== 開始執行 RENT_RADAR 本機 FB 定時同步與抓取 =========="

# 1. 拉取遠端最新進度
git fetch origin main 2>&1 | ForEach-Object { Write-Log $_ }
git pull --rebase --autostash origin main 2>&1 | ForEach-Object { Write-Log $_ }

# 2. 執行 FB 同步新社團 + 抓取貼文 + AI 過濾合併
node scrapers/fetch_fb_local.js 2>&1 | ForEach-Object { Write-Log $_ }
if ($LASTEXITCODE -ne 0) {
  Write-Log "⚠ fetch_fb_local.js 結束碼為 $LASTEXITCODE，略過本次推送。"
  exit $LASTEXITCODE
}

# 3. 檢查是否有資料變更
git add fb_groups.json data/listings.json data/seen.json docs/data/listings.json 2>&1 | Out-Null
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) {
  Write-Log "✅ 本次沒有新的社團或 FB 房源異動，無需 commit。"
  exit 0
}

git commit -m "chore(data): scheduled local FB groups listings update" 2>&1 | ForEach-Object { Write-Log $_ }

# 4. 嘗試推送；若剛好撞到 GitHub Actions 剛推送，自動取出本次 FB 房源並重合併到最新 origin/main
git push origin main 2>&1 | ForEach-Object { Write-Log $_ }
if ($LASTEXITCODE -ne 0) {
  Write-Log "ℹ 遠端 main 剛有新提交，啟動自動無衝突重合併..."

  # 備份本次抓到的所有 FB 物件與 fb_groups.json
  $TempFbFile = Join-Path $RepoRoot 'data\fb_remerge_tmp.json'
  node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync('data/listings.json','utf8')); const fb=(d.listings||[]).filter(l=>(l.sources||[]).some(s=>s.platform==='fb')); fs.writeFileSync('data/fb_remerge_tmp.json', JSON.stringify(fb));"
  Copy-Item -Path (Join-Path $RepoRoot 'fb_groups.json') -Destination (Join-Path $RepoRoot 'data\fb_groups_tmp.json') -Force

  git fetch origin main 2>&1 | ForEach-Object { Write-Log $_ }
  git reset --hard origin/main 2>&1 | ForEach-Object { Write-Log $_ }
  Copy-Item -Path (Join-Path $RepoRoot 'data\fb_groups_tmp.json') -Destination (Join-Path $RepoRoot 'fb_groups.json') -Force

  node -e "import('node:fs').then(async ({default:fs})=>{ const fb=JSON.parse(fs.readFileSync('data/fb_remerge_tmp.json','utf8')); const { mergeAndSaveListings } = await import('./utils/listings_store.js'); mergeAndSaveListings({ structuredItems: fb, rawItemsForSeen: [], mode: 'update', metaMode: 'MULTI_LIVE_WITH_FB' }); });" 2>&1 | ForEach-Object { Write-Log $_ }

  Remove-Item -Force -ErrorAction SilentlyContinue $TempFbFile, (Join-Path $RepoRoot 'data\fb_groups_tmp.json')

  git add fb_groups.json data/listings.json docs/data/listings.json 2>&1 | Out-Null
  git diff --cached --quiet
  if ($LASTEXITCODE -ne 0) {
    git commit -m "chore(data): scheduled local FB groups listings update" 2>&1 | ForEach-Object { Write-Log $_ }
    git push origin main 2>&1 | ForEach-Object { Write-Log $_ }
  }
}

Write-Log "========== 本機 FB 定時同步與抓取完成 =========="
