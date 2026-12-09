/**
 * 本地端 Facebook 租屋社團抓取腳本（複用本機已登入的 Chrome Profile Session）
 *
 * 特色：
 * - 不包含任何自動登入或自動加社團邏輯，僅讀取您已手動加入的社團與貼文
 * - 使用 Playwright launchPersistentContext 並依規範拆分 User Data 目錄與 --profile-directory=Profile X
 * - 支援 --sync-groups：自動開啟 https://www.facebook.com/groups/joins/ 匯入您已加入的雙北租屋社團至 fb_groups.json
 * - 當 fb_groups.json 尚未填入任何網址時，執行抓貼文也會自動先同步已加入社團
 * - 呼叫專案現有 Gemini API（utils/ai_filter.js）過濾求租文、廣告文、已出租貼文，並轉為標準格式合併寫入 data/listings.json
 *
 * 使用前提醒：
 *   1. 請先關閉所有 Chrome 視窗（避免 Chrome 鎖定 User Data 目錄）
 *   2. 請確認 .env 已設定 CHROME_USER_DATA_DIR / CHROME_PROFILE_DIR 與 GEMINI_API_KEY
 *
 * 使用方式：
 *   node scrapers/fetch_fb_local.js --sync-groups       # 自動從 FB 已加入社團頁匯入租屋社團至 fb_groups.json
 *   node scrapers/fetch_fb_local.js                     # 抓取 fb_groups.json 中所有已填網址的社團
 *   node scrapers/fetch_fb_local.js --sparse-only       # 僅抓取標記為 sparse 的 13 個稀缺區社團
 *   node scrapers/fetch_fb_local.js --force             # 忽略 seen.json 重新送 AI 分析
 *   node scrapers/fetch_fb_local.js --dry-run           # 僅擷取與分析，不寫入 listings.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../config.js';
import {
  computeListingHash,
  isWithinWindow,
  loadSeenMap,
  parseRelativeTime,
  randomDelay,
} from './browser_helper.js';
import {
  analyzeListingsBatch,
  buildStructuredListing,
} from '../utils/ai_filter.js';
import {
  DISTRICT_TO_CITY,
  findOfficialDistrictInText,
  normalizeListingLocation,
  OFFICIAL_DISTRICTS,
} from '../utils/location_normalizer.js';
import { mergeAndSaveListings } from '../utils/listings_store.js';

// 輕量載入專案根目錄 .env（不強依賴 dotenv 套件，即使尚未完整安裝也能讀取環境變數）
function loadLocalEnv(rootDir = process.cwd()) {
  const envPath = path.resolve(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {
    // 忽略 .env 讀取錯誤
  }
}
loadLocalEnv();

const PLATFORM = 'fb';
const DEFAULT_USER_DATA_DIR = 'C:\\Users\\judyj\\AppData\\Local\\Google\\Chrome\\User Data';
const DEFAULT_PROFILE_DIR = 'Profile 5';
const FB_JOINS_URL = 'https://www.facebook.com/groups/joins/';

const DISTRICT_STEM_REGEX = new RegExp(
  OFFICIAL_DISTRICTS.map((d) => d.replace(/區$/, '')).join('|'),
);

/**
 * 判斷社團名稱是否與雙北租屋／房屋／套房／雅房相關
 */
export function isRentalRelatedGroup(groupName = '') {
  const name = String(groupName || '').replace(/臺/g, '台').trim();
  if (!name) return false;

  // 明確排除非租屋的買賣/純交友/純美食社團（除非同時含租屋字眼）
  const hasRentalCore =
    /租屋|租房|出租|招租|分租|合租|套房|雅房|找房|租賃|房東|房客|屋主自租|包租|代管|找室友|室友|社宅|社會住宅|租補|愛租|租屋網|租房子/.test(
      name,
    );
  if (hasRentalCore) return true;

  const hasHousingWord = /房屋|房子|住宅|公寓|華廈|不動產|好房/.test(name);
  const hasTaipeiRegion = /雙北|台北|新北|大台北/.test(name) || DISTRICT_STEM_REGEX.test(name);
  return hasHousingWord && hasTaipeiRegion;
}

/**
 * 根據社團名稱推斷預設縣市與正式行政區
 */
export function inferGroupLocation(groupName = '') {
  const name = String(groupName || '').replace(/臺/g, '台').trim();
  const district = findOfficialDistrictInText(name);
  if (district && DISTRICT_TO_CITY[district]) {
    return { city: DISTRICT_TO_CITY[district], district };
  }

  const hasTaipei = /台北/.test(name) && !/大台北/.test(name);
  const hasNewTaipei = /新北/.test(name);
  if (hasTaipei && !hasNewTaipei) return { city: '台北市', district: '' };
  if (hasNewTaipei && !hasTaipei) return { city: '新北市', district: '' };
  return { city: '雙北', district: '' };
}

/**
 * 解析 fb_groups.json 設定檔，並將 Chrome Profile 路徑依 Playwright 規範正確拆分：
 *   userDataDir:      C:\Users\judyj\AppData\Local\Google\Chrome\User Data
 *   profileDirectory: Profile 5  -> args: ['--profile-directory=Profile 5']
 */
export function loadFbConfig(rootDir = process.cwd()) {
  const configPath = path.resolve(rootDir, 'fb_groups.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`找不到 fb_groups.json，請確認檔案位於：${configPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

  let userDataDir =
    process.env.CHROME_USER_DATA_DIR ||
    raw?.chromeProfile?.userDataDir ||
    DEFAULT_USER_DATA_DIR;
  let profileDirectory =
    process.env.CHROME_PROFILE_DIR ||
    raw?.chromeProfile?.profileDirectory ||
    DEFAULT_PROFILE_DIR;

  // 若使用者把完整路徑（含 Profile X）誤填到 userDataDir，自動安全拆分並解析相對路徑
  if (!path.isAbsolute(userDataDir)) {
    userDataDir = path.resolve(rootDir, userDataDir);
  }
  const baseName = path.basename(userDataDir);
  if (/^(?:Profile\s+\d+|Default)$/i.test(baseName)) {
    profileDirectory = baseName;
    userDataDir = path.dirname(userDataDir);
  }

  const scrollSettings = {
    minScrolls: Number(raw?.scrollSettings?.minScrolls) || 4,
    maxScrolls: Number(raw?.scrollSettings?.maxScrolls) || 5,
    delayMinMs: Number(raw?.scrollSettings?.delayMinMs) || 3000,
    delayMaxMs: Number(raw?.scrollSettings?.delayMaxMs) || 6000,
  };

  // 展開支援單筆 url 字串或 urls 陣列
  const groups = [];
  for (const entry of raw?.groups || []) {
    if (entry.enabled === false) continue;
    const urls = [];
    if (typeof entry.url === 'string' && entry.url.trim()) {
      urls.push(entry.url.trim());
    }
    if (Array.isArray(entry.urls)) {
      for (const u of entry.urls) {
        if (typeof u === 'string' && u.trim()) urls.push(u.trim());
      }
    }
    for (const url of urls) {
      if (!/^https?:\/\/(?:www\.|m\.|mbasic\.)?facebook\.com\//i.test(url)) {
        console.warn(`[FB] 略過非 Facebook 網址：${url}`);
        continue;
      }
      groups.push({
        city: entry.city || '',
        district: entry.district || '',
        priority: entry.priority || 'normal',
        name: entry.name || `${entry.city || ''}${entry.district || ''}社團`,
        url,
      });
    }
  }

  return {
    configPath,
    rawJson: raw,
    userDataDir,
    profileDirectory,
    scrollSettings,
    groups,
  };
}

/**
 * 共用啟動本機 Chrome Persistent Context（拆分 User Data 與 --profile-directory）
 */
async function openChromeProfileContext(fbConf) {
  const { chromium } = await import('playwright');
  const isDefaultSystemChromeDir = /\\AppData\\Local\\Google\\Chrome\\User Data\\?$/i.test(
    fbConf.userDataDir,
  );

  console.log('[FB] 正在啟動 Chrome 瀏覽器...');
  try {
    const context = await chromium.launchPersistentContext(fbConf.userDataDir, {
      channel: 'chrome',
      headless: false,
      timeout: 25000,
      args: [
        `--profile-directory=${fbConf.profileDirectory}`,
        '--new-window',
        '--window-position=100,60',
        '--window-size=1280,860',
      ],
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      viewport: null,
    });
    console.log('[FB] Chrome 已就緒。');
    return context;
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Timeout 25000ms exceeded/i.test(msg) && isDefaultSystemChromeDir) {
      throw new Error(
        `Chrome 啟動逾時：Chrome 136+ 官方安全政策已禁止 Playwright 直接連線系統預設目錄（${fbConf.userDataDir}）。\n` +
          `請改將 .env 的 CHROME_USER_DATA_DIR 設為專案獨立目錄（例如：${path.resolve(process.cwd(), 'data/fb_profile')}）、CHROME_PROFILE_DIR=Default，並於首次開啟時手動登入一次 FB 即可。`,
      );
    }
    if (
      /SingletonLock|user data directory is already in use|Target page, context or browser has been closed|ProcessSingleton/i.test(
        msg,
      )
    ) {
      throw new Error(
        `無法開啟 Chrome Profile（${fbConf.profileDirectory}），因 Chrome 正在使用同一個 User Data 目錄。請先「完全關閉所有 Chrome 視窗」（含右下角系統匣常駐 Chrome）後再執行。\n原始錯誤：${msg}`,
      );
    }
    throw err;
  }
}

/**
 * 從 https://www.facebook.com/groups/joins/ 頁面擷取所有已加入的社團名稱與標準網址
 */
async function extractJoinedGroupsFromPage(page) {
  return page.evaluate(() => {
    const RESERVED = new Set([
      'feed', 'discover', 'joins', 'create', 'notifications',
      'search', 'browse', 'pending', 'category', 'your_groups', 'manage',
    ]);
    const GENERIC_LABELS = /^(查看社團|檢視社團|view group|已加入|joined|造訪社團|visit group|管理|manage|更多|more)$/i;

    const bySlug = new Map();
    const links = Array.from(document.querySelectorAll('a[href*="/groups/"]'));

    for (const a of links) {
      const rawHref = a.getAttribute('href') || '';
      let pathname = '';
      try {
        pathname = new URL(rawHref, location.origin).pathname;
      } catch {
        continue;
      }

      const match = pathname.match(/^\/groups\/([^/?#]+)\/?$/);
      if (!match) continue;
      const slug = match[1];
      if (!slug || RESERVED.has(slug.toLowerCase())) continue;

      const canonicalUrl = `https://www.facebook.com/groups/${slug}/`;

      // 優先讀取連結自身或 aria-label 的文字，過濾掉按鈕雜字與更新時間
      const candidates = [
        (a.getAttribute('aria-label') || '').trim(),
        (a.innerText || a.textContent || '').trim(),
      ];

      let bestName = '';
      for (const raw of candidates) {
        if (!raw) continue;
        const lines = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(
            (l) =>
              l.length >= 2 &&
              !GENERIC_LABELS.test(l) &&
              !/^(上次造訪|last visited|上次活躍|last active|\d+\s*(?:則|篇|位|個|小時|天|週|分鐘))/i.test(l),
          );
        if (lines.length > 0) {
          bestName = lines[0];
          break;
        }
      }

      // 若此連結本身是圖片或「查看社團」按鈕，往上找同張卡片裡的社團標題
      if (!bestName) {
        const card = a.closest('[role="listitem"], [role="article"], div');
        if (card) {
          const siblingLinks = Array.from(card.querySelectorAll(`a[href*="/groups/${slug}"]`));
          for (const sl of siblingLinks) {
            const txt = (sl.innerText || sl.getAttribute('aria-label') || '').trim().split(/\r?\n/)[0]?.trim() || '';
            if (txt.length >= 2 && !GENERIC_LABELS.test(txt)) {
              bestName = txt;
              break;
            }
          }
        }
      }

      const existing = bySlug.get(slug);
      if (!existing || (!existing.name && bestName) || (bestName.length > (existing.name || '').length && bestName.length <= 80)) {
        bySlug.set(slug, { slug, name: bestName, url: canonicalUrl });
      }
    }

    return [...bySlug.values()].filter((g) => g.name && g.name.length >= 2);
  });
}

/**
 * 偵測目前頁面是否處於未登入或安全驗證狀態（同時檢查網址與頁內登入表單 DOM）
 */
async function isLoginOrCheckpointPage(page) {
  const url = page.url();
  if (/\/login|\/checkpoint/i.test(url)) return true;
  return page
    .evaluate(() => {
      const hasPassInput = Boolean(document.querySelector('input[type="password"], input[name="pass"]'));
      const hasEmailInput = Boolean(document.querySelector('input[name="email"]'));
      const hasLoginForm = Boolean(document.querySelector('form[action*="login"], button[name="login"]'));
      return hasPassInput && (hasEmailInput || hasLoginForm);
    })
    .catch(() => false);
}

/**
 * 自動前往 https://www.facebook.com/groups/joins/ 匯入已加入的租屋相關社團至 fb_groups.json
 * 可傳入既有 BrowserContext 共用同一瀏覽器視窗，避免連續開啟兩次 Chrome。
 */
export async function syncJoinedFbGroups({ rootDir = process.cwd(), existingContext = null } = {}) {
  const fbConf = loadFbConfig(rootDir);

  console.log('\n=== 啟動 FB 已加入社團自動匯入 (--sync-groups) ===');
  console.log(`   Chrome User Data : ${fbConf.userDataDir}`);
  console.log(`   Profile Directory: ${fbConf.profileDirectory}`);
  console.log(`   目標頁面         : ${FB_JOINS_URL}\n`);

  const ownContext = !existingContext;
  const context = existingContext || (await openChromeProfileContext(fbConf));
  let allJoined = [];

  try {
    const page = context.pages()[0] || (await context.newPage());
    page.setDefaultTimeout(config.scraper.navigationTimeoutMs);
    await page.bringToFront().catch(() => null);

    await page.goto(FB_JOINS_URL, { waitUntil: 'domcontentloaded' });
    await page.bringToFront().catch(() => null);
    await randomDelay(3000, 4500);

    if (await isLoginOrCheckpointPage(page)) {
      console.log(
        `⚠ 偵測到尚未登入 Facebook（${page.url()}）。請直接在開啟的 Chrome 視窗中手動完成登入，登入後腳本會自動繼續（最多等待 5 分鐘）...`,
      );
      const deadline = Date.now() + 300_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 3000));
        if (!(await isLoginOrCheckpointPage(page)) && /facebook\.com/i.test(page.url())) {
          console.log('✅ 偵測到登入完成！準備自動掃描已加入社團清單...');
          await randomDelay(2500, 3500);
          break;
        }
      }
      if (await isLoginOrCheckpointPage(page)) {
        throw new Error('等待手動登入逾時（5 分鐘），請完成登入後再重試 --sync-groups。');
      }
      if (!/\/groups\/joins/i.test(page.url())) {
        await page.goto(FB_JOINS_URL, { waitUntil: 'domcontentloaded' });
        await randomDelay(3000, 4500);
      }
    }

    let prevCount = 0;
    let stableRounds = 0;
    const maxScrolls = 12;

    for (let s = 1; s <= maxScrolls; s++) {
      const current = await extractJoinedGroupsFromPage(page);
      console.log(`   ↳ 第 ${s} 次掃描：累計偵測到 ${current.length} 個已加入社團`);

      if (current.length === prevCount && s >= 3) {
        stableRounds += 1;
        if (stableRounds >= 2) {
          allJoined = current;
          break;
        }
      } else {
        stableRounds = 0;
        prevCount = current.length;
        allJoined = current;
      }

      // 同時向下滾動主視窗與內部可捲動容器（FB 社團清單有時在內層容器捲動）
      await page.evaluate(() => {
        window.scrollBy({ top: Math.floor(window.innerHeight * 0.95), behavior: 'smooth' });
        const scrollables = Array.from(document.querySelectorAll('div')).filter((el) => {
          const style = window.getComputedStyle(el);
          return (
            (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            el.scrollHeight > el.clientHeight + 120
          );
        });
        for (const el of scrollables) {
          el.scrollTop += Math.floor(el.clientHeight * 0.9);
        }
      });

      await randomDelay(2200, 3800);
    }
  } finally {
    if (ownContext) {
      await context.close();
    }
  }

  const matched = [];
  const skipped = [];
  for (const g of allJoined) {
    if (isRentalRelatedGroup(g.name)) {
      const loc = inferGroupLocation(g.name);
      matched.push({ ...g, ...loc });
    } else {
      skipped.push(g);
    }
  }

  console.log(
    `\n[FB Sync] 共偵測 ${allJoined.length} 個已加入社團，其中符合租屋／雙北房屋條件共 ${matched.length} 個（略過 ${skipped.length} 個非租屋社團）。`,
  );

  // 合併寫入 fb_groups.json（保留原有 41 個正式行政區結構與已填網址）
  const json = structuredClone(fbConf.rawJson);
  if (!Array.isArray(json.groups)) json.groups = [];

  const existingUrls = new Set();
  for (const entry of json.groups) {
    if (typeof entry.url === 'string' && entry.url.trim()) {
      existingUrls.add(entry.url.trim().replace(/\/+$/, ''));
    }
    if (Array.isArray(entry.urls)) {
      for (const u of entry.urls) {
        if (typeof u === 'string' && u.trim()) existingUrls.add(u.trim().replace(/\/+$/, ''));
      }
    }
  }

  let addedCount = 0;
  for (const g of matched) {
    const normUrl = g.url.replace(/\/+$/, '');
    if (existingUrls.has(normUrl)) continue;
    existingUrls.add(normUrl);
    addedCount += 1;

    if (g.district) {
      const targetEntry = json.groups.find((e) => e.district === g.district);
      if (targetEntry) {
        const hasUrl = typeof targetEntry.url === 'string' && targetEntry.url.trim().length > 0;
        if (!hasUrl && (!Array.isArray(targetEntry.urls) || targetEntry.urls.length === 0)) {
          targetEntry.url = g.url;
          targetEntry.name = g.name;
          targetEntry.enabled = true;
        } else {
          // 該區已有一筆網址 -> 轉為 urls 陣列支援同區多社團
          const nextUrls = new Set();
          if (hasUrl) nextUrls.add(targetEntry.url.trim());
          if (Array.isArray(targetEntry.urls)) {
            for (const u of targetEntry.urls) if (u) nextUrls.add(u.trim());
          }
          nextUrls.add(g.url);
          targetEntry.urls = [...nextUrls];
          delete targetEntry.url;
          targetEntry.enabled = true;
        }
        continue;
      }
    }

    // 跨區型社團（如大台北／雙北／全台北市／全新北市租屋社團）另列於清單末端
    json.groups.push({
      city: g.city,
      district: g.district || '',
      priority: 'general',
      name: g.name,
      url: g.url,
      enabled: true,
    });
  }

  json.lastSyncedAt = new Date().toISOString();
  fs.writeFileSync(fbConf.configPath, JSON.stringify(json, null, 2) + '\n', 'utf-8');

  if (matched.length > 0) {
    console.log('\n📋 已匯入／比對之租屋社團清單：');
    for (const g of matched) {
      console.log(`   - [${g.city}${g.district || '跨區'}] ${g.name} -> ${g.url}`);
    }
  }
  console.log(`\n✅ fb_groups.json 更新完成（本次新增 ${addedCount} 個社團網址）。`);

  return {
    totalJoined: allJoined.length,
    matchedCount: matched.length,
    addedCount,
    matched,
    skipped,
  };
}

/**
 * 解析 Facebook 中文／英文常見貼文時間字串 -> ISO Timestamp
 */
function parseFbTimestamp(rawText = '', now = new Date()) {
  const text = String(rawText || '').trim();
  if (!text) return now.toISOString();

  const fullZhDate = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (fullZhDate) {
    return new Date(Number(fullZhDate[1]), Number(fullZhDate[2]) - 1, Number(fullZhDate[3])).toISOString();
  }
  const monthDayZh = text.match(/(\d{1,2})月(\d{1,2})日/);
  if (monthDayZh) {
    const candidate = new Date(now.getFullYear(), Number(monthDayZh[1]) - 1, Number(monthDayZh[2]));
    if (candidate.getTime() > now.getTime() + 86400_000) {
      candidate.setFullYear(now.getFullYear() - 1);
    }
    return candidate.toISOString();
  }

  if (/just now/i.test(text)) return now.toISOString();
  if (/yesterday/i.test(text)) return new Date(now.getTime() - 86400_000).toISOString();
  const enMatch = text.match(/^(\d+)\s*([mhdw])$/i);
  if (enMatch) {
    const n = Number(enMatch[1]);
    const unit = enMatch[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3600_000 : unit === 'd' ? 86400_000 : 7 * 86400_000;
    return new Date(now.getTime() - n * mult).toISOString();
  }

  return parseRelativeTime(text, now);
}

/**
 * 嘗試展開目前可視範圍內折疊的「查看更多 / 顯示更多 / See more」貼文內容
 */
async function expandSeeMoreButtons(page) {
  const clicked = await page
    .evaluate(() => {
      let count = 0;
      const feedRoot = document.querySelector('[role="feed"]') || document;
      const candidates = Array.from(feedRoot.querySelectorAll('div[role="button"], span[role="button"]'));
      for (const el of candidates) {
        // 不點留言區的「查看更多」
        if (el.closest('[role="article"]')) continue;
        const txt = (el.textContent || '').trim();
        if (txt === '查看更多' || txt === '顯示更多' || txt === 'See more') {
          const rect = el.getBoundingClientRect();
          if (rect.top >= -200 && rect.bottom <= window.innerHeight + 300) {
            try {
              el.click();
              count += 1;
            } catch {
              // 忽略點擊失敗
            }
          }
        }
      }
      return count;
    })
    .catch(() => 0);

  if (clicked > 0) {
    await new Promise((r) => setTimeout(r, 700));
  }
}

/**
 * 從目前可視的 FB 社團 [role="feed"] > div 主貼文卡片擷取貼文內容、發布時間、貼文網址與封面圖
 * （Facebook 2025/2026 Comet DOM 將主貼文放在 [role="feed"] 的直接子 div，而 [role="article"] 多用於留言）
 */
async function extractGroupPosts(page, group) {
  return page.evaluate((groupInfo) => {
    const feedRoot = document.querySelector('[role="feed"]');
    const cards = feedRoot
      ? Array.from(feedRoot.children)
      : Array.from(document.querySelectorAll('[role="article"]'));

    const groupSlugMatch = (groupInfo.url || '').match(/\/groups\/([^/?#]+)/i);
    const groupSlug = groupSlugMatch ? groupSlugMatch[1] : '';

    const posts = [];
    const seenKeys = new Set();

    for (const card of cards) {
      // 略過排序列或空白虛擬化佔位容器
      const rawCardText = (card.innerText || '').trim();
      if (!rawCardText || rawCardText.length < 25) continue;

      // 1. 擷取主貼文內文（排除留言區 [role="article"] 內部文字）
      const msgEls = Array.from(
        card.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"]'),
      ).filter((el) => !el.closest('[role="article"]'));

      let bodyLines = msgEls
        .map((el) => (el.innerText || el.textContent || '').trim())
        .filter(Boolean);

      if (bodyLines.join('\n').length < 20) {
        const dirAutos = Array.from(card.querySelectorAll('div[dir="auto"]'))
          .filter((el) => !el.closest('[role="article"]'))
          .map((el) => (el.innerText || '').trim())
          .filter(
            (t) =>
              t.length >= 10 &&
              !/^(Facebook\s*)+$/i.test(t) &&
              !/^(讚|留言|分享|查看更多|顯示更多|撰寫留言|所有留言|最相關|最新動態|社團動態消息排序方式)/.test(t),
          );
        bodyLines = [...new Set(dirAutos)];
      }

      // 去除彼此包含的重複子區塊，保留最完整的段落
      const dedupLines = [];
      for (const line of bodyLines) {
        const cleaned = line.replace(/(?:…|\.\.\.)?\s*(?:查看更多|顯示更多|See more)\s*$/g, '').trim();
        if (cleaned.length < 10) continue;
        if (dedupLines.some((existing) => existing.includes(cleaned))) continue;
        dedupLines.push(cleaned);
      }

      const bodyText = dedupLines.join('\n').trim();
      if (!bodyText || bodyText.length < 20) continue;

      // 2. 擷取貼文網址與 postId（支援直接 permalink、留言連結反推主貼文、相簿 pcb/gm ID、商品刊登）
      const links = Array.from(card.querySelectorAll('a[href]'));
      let postId = '';
      let postUrl = '';
      let publishedText = '';

      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const directPost = href.match(/\/groups\/([^/?#]+)\/(?:posts|permalink)\/(\d+)/i);
        if (directPost) {
          postId = directPost[2];
          postUrl = `https://www.facebook.com/groups/${directPost[1]}/posts/${postId}/`;
          // 僅當非留言連結時取該連結的時間文字
          if (!/comment_id=/i.test(href)) {
            const label = (a.getAttribute('aria-label') || a.textContent || '').trim();
            if (label && label.length <= 35 && !/^Facebook$/i.test(label)) {
              publishedText = label;
            }
            break;
          }
        }
        const commerce = href.match(/\/commerce\/listing\/(\d+)/i);
        if (!postId && commerce) {
          postId = commerce[1];
          postUrl = `https://www.facebook.com/commerce/listing/${postId}/`;
        }
        const pcbMatch = href.match(/(?:pcb|gm)\.(\d{10,20})/i);
        if (!postId && pcbMatch && groupSlug) {
          postId = pcbMatch[1];
          postUrl = `https://www.facebook.com/groups/${groupSlug}/posts/${postId}/`;
        }
      }

      // 3. 嘗試找發布時間（排除留言內 [role="article"] 的時間）
      if (!publishedText) {
        for (const a of links) {
          if (a.closest('[role="article"]')) continue;
          const txt = (a.getAttribute('aria-label') || a.textContent || '').trim();
          if (
            /^(\d+\s*(?:分鐘|小時|天|週|周)|剛剛|昨天|昨日|\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|\d+[mhdw]|Just now|Yesterday)/i.test(
              txt,
            )
          ) {
            publishedText = txt;
            break;
          }
        }
      }

      // 4. 擷取第一張貼文照片（排除留言與頭貼小圖）
      let imageUrl = '';
      const imgs = Array.from(card.querySelectorAll('img[src*="scontent"]')).filter(
        (img) => !img.closest('[role="article"]'),
      );
      for (const img of imgs) {
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (w >= 180 || h >= 180) {
          imageUrl = img.src;
          break;
        }
      }

      const dedupKey = postId || bodyText.replace(/\s+/g, '').slice(0, 100);
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      posts.push({
        postId,
        url: postUrl || groupInfo.url,
        publishedText: publishedText || '近期發布',
        bodyText: bodyText.slice(0, 2000),
        imageUrl,
      });
    }

    return posts;
  }, group);
}

/**
 * 從雜亂 FB 貼文預先擷取基本數值，提供給 Gemini API 與降級規則引擎使用
 */
function buildRawFbItem(post, group) {
  const text = post.bodyText;
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 4) || `${group.district || group.city} FB 社團租屋`;

  const externalId =
    post.postId ||
    crypto.createHash('sha1').update(`${group.url}|${text.slice(0, 240)}`).digest('hex').slice(0, 14);

  let rent = 0;
  const rentMatch =
    text.match(/(?:租金|月租|房租|價格|價錢|價位|NT\$?|＄|\$)\s*[:：約]?\s*([\d,]{4,6})\b/i) ||
    text.match(/([\d,]{4,6})\s*(?:元\s*\/\s*月|元\/月|\/月|元起|元)/);
  if (rentMatch) {
    rent = Number(rentMatch[1].replace(/,/g, ''));
  } else {
    const wanMatch = text.match(/(?:租金|月租|房租)?\s*(\d+(?:\.\d+)?)\s*萬(?:元)?/);
    if (wanMatch) {
      const val = Math.round(Number(wanMatch[1]) * 10000);
      if (val >= 2000 && val <= 100000) rent = val;
    }
  }

  const pingMatch = text.match(/(\d+(?:\.\d+)?)\s*坪/);
  const ping = pingMatch ? Number(pingMatch[1]) : null;

  const floorMatch = text.match(/(頂樓加蓋|頂加|B\d(?:\/\d+F)?|\d+\s*[F樓]\s*\/\s*\d+\s*[F樓]?|\d+樓)/i);
  const floorText = floorMatch ? floorMatch[1].replace(/\s+/g, '') : '未標註';

  const roomMatch = text.match(/獨立套房|分租套房|整層住家|雅房|套房|1房1廳|2房|3房/);
  let roomType = '其他';
  if (roomMatch) {
    if (roomMatch[0] === '套房') roomType = '獨立套房';
    else if (/房/.test(roomMatch[0]) && !/雅房|套房/.test(roomMatch[0])) roomType = '整層住家';
    else roomType = roomMatch[0];
  }

  const updatedAt = parseFbTimestamp(post.publishedText);

  const item = {
    externalId,
    uniqueKey: `${PLATFORM}:${externalId}`,
    platform: PLATFORM,
    platformLabel: 'FB社團',
    url: post.url,
    title: firstLine.slice(0, 60),
    city: group.city === '雙北' ? '' : group.city,
    district: group.district,
    address: group.district ? `${group.city}${group.district}` : '',
    rent,
    roomType,
    ping,
    floorText,
    mrtText: '',
    tags: [],
    imageUrl: post.imageUrl || '',
    updatedAt,
    updatedText: post.publishedText || '近期發布',
    fetchedAt: new Date().toISOString(),
    rawText: `[社團：${group.name} / 預設區域：${group.city}${group.district}]\n${text}`,
    defaultCity: group.city === '雙北' ? '' : group.city,
    defaultDistrict: group.district,
  };

  item.hash = computeListingHash(item);
  return item;
}

/**
 * 執行本地端 FB 社團貼文抓取（使用本機 Chrome Persistent Context）
 * 預設每次抓取前皆會先共用同一個瀏覽器視窗掃描 /groups/joins/，自動匯入您新加入的租屋社團（可加 --no-sync 跳過）。
 */
export async function fetchFbLocal({
  sparseOnly = false,
  force = false,
  dryRun = false,
  syncBeforeScrape = true,
  rootDir = process.cwd(),
} = {}) {
  let fbConf = loadFbConfig(rootDir);

  console.log(`\n=== 啟動本地 FB 租屋社團抓取（自動同步新社團：${syncBeforeScrape ? '開啟' : '關閉'}）===`);
  console.log(`   Chrome User Data : ${fbConf.userDataDir}`);
  console.log(`   Profile Directory: ${fbConf.profileDirectory}`);
  console.log(
    `   滾動設定         : 每社團 ${fbConf.scrollSettings.minScrolls}~${fbConf.scrollSettings.maxScrolls} 次，每次隨機間隔 ${fbConf.scrollSettings.delayMinMs / 1000}~${fbConf.scrollSettings.delayMaxMs / 1000} 秒\n`,
  );

  const context = await openChromeProfileContext(fbConf);
  const seenMap = force ? {} : loadSeenMap(rootDir);
  const rawCollected = [];

  try {
    if (syncBeforeScrape || fbConf.groups.length === 0) {
      try {
        await syncJoinedFbGroups({ rootDir, existingContext: context });
        fbConf = loadFbConfig(rootDir);
      } catch (err) {
        console.warn(`⚠ [FB] 同步已加入社團失敗（沿用現有 fb_groups.json 繼續）：${err.message}`);
      }
    }

    const targetGroups = sparseOnly
      ? fbConf.groups.filter((g) => g.priority === 'sparse')
      : fbConf.groups;

    if (targetGroups.length === 0) {
      console.log('ℹ fb_groups.json 目前沒有符合條件的啟用社團網址，本次不執行貼文抓取。');
      return { fetchedRaw: 0, passedCount: 0, rejectedCount: 0, mergedCount: 0 };
    }

    console.log(`\n[FB] 準備開始抓取 ${targetGroups.length} 個社團最新貼文...`);
    const page = context.pages()[0] || (await context.newPage());
    page.setDefaultTimeout(config.scraper.navigationTimeoutMs);

    for (let i = 0; i < targetGroups.length; i++) {
      const group = targetGroups[i];
      if (i > 0) {
        const waitMs = await randomDelay(
          fbConf.scrollSettings.delayMinMs,
          fbConf.scrollSettings.delayMaxMs,
        );
        console.log(`[FB] 切換下一個社團前隨機等待 ${(waitMs / 1000).toFixed(1)} 秒...`);
      }

      const targetUrl = group.url.includes('?')
        ? group.url
        : `${group.url.replace(/\/?$/, '/')}?sorting_setting=CHRONOLOGICAL`;

      console.log(`[FB:${group.city}${group.district || '跨區'}] 開啟社團「${group.name}」：${targetUrl}`);
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      await randomDelay(3000, 4500);

      if (await isLoginOrCheckpointPage(page)) {
        console.warn(
          `⚠ [FB] 偵測到 Facebook 登入或安全驗證頁（${page.url()}），請先手動在該 Chrome Profile 登入後再執行。本次中止抓取。`,
        );
        break;
      }

      const { minScrolls, maxScrolls, delayMinMs, delayMaxMs } = fbConf.scrollSettings;
      const scrollTimes =
        Math.floor(Math.random() * (maxScrolls - minScrolls + 1)) + minScrolls;

      // Facebook 動態流有虛擬化回收機制，必須在「每次滾動後」立即展開並累計擷取可視貼文
      const groupPostsMap = new Map();
      const collectVisible = async () => {
        await expandSeeMoreButtons(page);
        const batch = await extractGroupPosts(page, group);
        for (const p of batch) {
          const k = p.postId || p.bodyText.replace(/\s+/g, '').slice(0, 100);
          const prev = groupPostsMap.get(k);
          if (!prev || p.bodyText.length > prev.bodyText.length || (!prev.postId && p.postId)) {
            groupPostsMap.set(k, p);
          }
        }
      };

      await collectVisible();
      for (let s = 1; s <= scrollTimes; s++) {
        await page.evaluate(() => {
          window.scrollBy({ top: Math.floor(window.innerHeight * 0.95), behavior: 'smooth' });
        });
        const waited = await randomDelay(delayMinMs, delayMaxMs);
        await collectVisible();
        console.log(
          `   ↳ 第 ${s}/${scrollTimes} 次向下滾動完成（等待 ${(waited / 1000).toFixed(1)}s，累計擷取 ${groupPostsMap.size} 則主貼文）`,
        );
      }

      const posts = [...groupPostsMap.values()];
      console.log(`   ↳ 本社團共擷取到 ${posts.length} 則主貼文`);

      let skippedSeen = 0;
      for (const post of posts) {
        const rawItem = buildRawFbItem(post, group);
        if (!isWithinWindow(rawItem.updatedAt, config.windowDays)) continue;

        if (!force && seenMap[rawItem.uniqueKey]) {
          skippedSeen += 1;
          continue;
        }
        seenMap[rawItem.uniqueKey] = { pending: true };
        rawCollected.push(rawItem);
      }

      if (skippedSeen > 0) {
        console.log(`   ↳ 略過 ${skippedSeen} 則已處理過的舊貼文（節省 Gemini Token）`);
      }
    }
  } finally {
    await context.close();
  }

  if (rawCollected.length === 0) {
    console.log('\n✅ 本次沒有新的 FB 社團貼文需要分析。');
    return { fetchedRaw: 0, passedCount: 0, rejectedCount: 0, mergedCount: 0 };
  }

  console.log(`\n[AI] 準備將 ${rawCollected.length} 則新 FB 貼文送交 Gemini API 過濾與結構化...`);
  const analyzedMap = await analyzeListingsBatch(rawCollected);

  const structuredPassed = [];
  const rawForSeen = [];
  let rejectedCount = 0;

  for (const raw of rawCollected) {
    const features = analyzedMap.get(raw.uniqueKey);
    const rent = Number(features?.rent || raw.rent || 0);
    const isValidRental =
      Boolean(features?.pass) &&
      !features?.isBrokerSpam &&
      rent >= config.filters.minRent &&
      rent <= config.filters.maxRent;

    if (!isValidRental) {
      rejectedCount += 1;
      rawForSeen.push({ ...raw, passed: false });
      console.log(
        `   ✕ 過濾貼文 [${features?.rejectReason || (rent <= 0 ? '無有效租金' : '求租/廣告/已出租')}]：${raw.title.slice(0, 36)}`,
      );
      continue;
    }

    const structured = normalizeListingLocation(
      buildStructuredListing(raw, features),
      { city: raw.defaultCity, district: raw.defaultDistrict },
    );
    structuredPassed.push(structured);
    rawForSeen.push({ ...raw, rent: structured.rent, passed: true });
  }

  console.log(
    `\n[FB] AI 過濾完成：保留真實出租物件 ${structuredPassed.length} 筆，剔除求租／廣告／已出租或超出預算 ${rejectedCount} 筆。`,
  );

  if (dryRun) {
    console.log('[FB] --dry-run 模式，不寫入 data/listings.json。');
    return {
      fetchedRaw: rawCollected.length,
      passedCount: structuredPassed.length,
      rejectedCount,
      mergedCount: 0,
    };
  }

  const { merged, listingsPath } = mergeAndSaveListings({
    structuredItems: structuredPassed,
    rawItemsForSeen: rawForSeen,
    mode: 'update',
    metaMode: 'MULTI_LIVE_WITH_FB',
    rootDir,
  });

  console.log(`✅ 已將 FB 合格物件去重合併寫入 ${listingsPath}（目前總計 ${merged.length} 筆有效房源）`);
  return {
    fetchedRaw: rawCollected.length,
    passedCount: structuredPassed.length,
    rejectedCount,
    mergedCount: merged.length,
  };
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const syncOnly = process.argv.includes('--sync-groups');
  const noSync = process.argv.includes('--no-sync');
  const sparseOnly = process.argv.includes('--sparse-only');
  const force = process.argv.includes('--force');
  const dryRun = process.argv.includes('--dry-run');

  const runner = syncOnly
    ? syncJoinedFbGroups()
    : fetchFbLocal({ sparseOnly, force, dryRun, syncBeforeScrape: !noSync });

  runner.catch((err) => {
    console.error('❌ [FB] 執行失敗：', err.message);
    process.exitCode = 1;
  });
}

export default fetchFbLocal;
