/**
 * Playwright 爬蟲共用工具模組
 * - 管理瀏覽器啟動、反偵測 Context、隨機 2~4 秒翻頁延遲
 * - 處理 180 天時間窗解析、Hash 雜湊計算與 seen.json 增量停止判定 (--init / --update)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../config.js';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
];

/**
 * 動態載入 Playwright（避免尚未 npm install 時語法檢查報錯）
 */
export async function launchStealthBrowser() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    headless: config.scraper.headless,
    args: ['--disable-blink-features=AutomationControlled'],
  });

  const userAgent = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  const context = await browser.newContext({
    userAgent,
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1366, height: 900 },
  });

  // 隱藏基本 webdriver 特徵
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  return { browser, context };
}

/**
 * 每頁 2~4 秒隨機延遲防封鎖
 */
export async function randomDelay(
  minMs = config.scraper.delayMinMs,
  maxMs = config.scraper.delayMaxMs,
) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  await new Promise((resolve) => setTimeout(resolve, ms));
  return ms;
}

/**
 * 解析中文相對時間與日期字串 -> ISO Timestamp
 */
export function parseRelativeTime(raw, now = new Date()) {
  if (!raw) return now.toISOString();
  const text = String(raw).trim();
  const ts = now.getTime();

  const dateMatch = text.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (dateMatch) {
    const [, y, m, d] = dateMatch;
    return new Date(Number(y), Number(m) - 1, Number(d)).toISOString();
  }
  if (/剛剛|今天|今日/.test(text)) return now.toISOString();
  if (/昨天|昨日/.test(text)) return new Date(ts - 86400_000).toISOString();

  const minM = text.match(/(\d+)\s*分鐘/);
  if (minM) return new Date(ts - Number(minM[1]) * 60_000).toISOString();
  const hrM = text.match(/(\d+)\s*(?:小時|時)/);
  if (hrM) return new Date(ts - Number(hrM[1]) * 3600_000).toISOString();
  const dayM = text.match(/(\d+)\s*(?:天|日)/);
  if (dayM) return new Date(ts - Number(dayM[1]) * 86400_000).toISOString();
  const weekM = text.match(/(\d+)\s*(?:週|周)/);
  if (weekM) return new Date(ts - Number(weekM[1]) * 7 * 86400_000).toISOString();
  const monthM = text.match(/(\d+)\s*個?月/);
  if (monthM) return new Date(ts - Number(monthM[1]) * 30 * 86400_000).toISOString();

  return now.toISOString();
}

/**
 * 檢查是否落在 180 天有效時間窗內
 */
export function isWithinWindow(isoDate, windowDays = config.windowDays) {
  const t = new Date(isoDate).getTime();
  if (Number.isNaN(t)) return true;
  return t >= Date.now() - windowDays * 86400_000;
}

/**
 * 產生穩定的內容雜湊（供比對是否重複或價格異動）
 */
export function computeListingHash(item) {
  const seed = [
    item.platform,
    item.externalId,
    item.title,
    item.rent,
    item.ping,
    item.floorText,
    item.address,
  ].join('|');
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

/**
 * 讀取 data/seen.json
 */
export function loadSeenMap(rootDir = process.cwd()) {
  const filePath = path.resolve(rootDir, config.paths.seenFile);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed?.entries || {};
  } catch {
    return {};
  }
}

/**
 * 解析單獨執行腳本時的模式 (--init / --update)
 */
export function parseScraperMode(argv = process.argv.slice(2)) {
  return argv.includes('--init') ? 'init' : 'update';
}
