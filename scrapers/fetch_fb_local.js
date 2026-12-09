/**
 * 本地端 Facebook 租屋社團抓取腳本（複用本機已登入的 Chrome Profile Session）
 *
 * 特色：
 * - 不包含任何自動登入或自動加社團邏輯，僅讀取您已手動加入的社團貼文
 * - 使用 Playwright launchPersistentContext 並依規範拆分 User Data 目錄與 --profile-directory=Profile X
 * - 讀取根目錄 fb_groups.json（含雙北 41 區預設行政區對照），每個社團隨機間隔 3~6 秒向下滾動 4~5 次
 * - 呼叫專案現有 Gemini API（utils/ai_filter.js）過濾求租文、廣告文、已出租貼文，並轉為標準格式合併寫入 data/listings.json
 *
 * 使用前提醒：
 *   1. 請先關閉所有 Chrome 視窗（避免 Chrome 鎖定 User Data 目錄）
 *   2. 請確認 .env 已設定 GEMINI_API_KEY，並在 fb_groups.json 填入已加入的社團網址
 *
 * 使用方式：
 *   node scrapers/fetch_fb_local.js                     # 抓取 fb_groups.json 中所有已填網址的社團
 *   node scrapers/fetch_fb_local.js --sparse-only       # 僅抓取標記為 sparse 的 13 個稀缺區社團
 *   node scrapers/fetch_fb_local.js --force             # 忽略 seen.json 重新送 AI 分析
 *   node scrapers/fetch_fb_local.js --dry-run           # 僅擷取與分析，不寫入 listings.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../config.js';

// 輕量載入專案根目錄 .env（不強依賴 dotenv 套件，即使尚未完整安裝也能讀取 GEMINI_API_KEY）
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
import { normalizeListingLocation } from '../utils/location_normalizer.js';
import { mergeAndSaveListings } from '../utils/listings_store.js';

const PLATFORM = 'fb';
const DEFAULT_USER_DATA_DIR = 'C:\\Users\\judyj\\AppData\\Local\\Google\\Chrome\\User Data';
const DEFAULT_PROFILE_DIR = 'Profile 5';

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

  // 若使用者把完整路徑（含 Profile X）誤填到 userDataDir，自動安全拆分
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
    userDataDir,
    profileDirectory,
    scrollSettings,
    groups,
  };
}

/**
 * 解析 Facebook 中文／英文常見貼文時間字串 -> ISO Timestamp
 */
function parseFbTimestamp(rawText = '', now = new Date()) {
  const text = String(rawText || '').trim();
  if (!text) return now.toISOString();

  // 例：「2026年12月8日」或「12月8日 下午3:20」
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

  // 英文簡寫：5m, 2h, 3d, 1w, Just now, Yesterday
  if (/just now/i.test(text)) return now.toISOString();
  if (/yesterday/i.test(text)) return new Date(now.getTime() - 86400_000).toISOString();
  const enMatch = text.match(/^(\d+)\s*([mhdw])$/i);
  if (enMatch) {
    const n = Number(enMatch[1]);
    const unit = enMatch[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3600_000 : unit === 'd' ? 86400_000 : 7 * 86400_000;
    return new Date(now.getTime() - n * mult).toISOString();
  }

  // 補上中文簡短格式：「2小時」「3天」「15分鐘」
  return parseRelativeTime(text, now);
}

/**
 * 嘗試展開頁面中折疊的「查看更多 / See more」貼文內容
 */
async function expandSeeMoreButtons(page) {
  await page.evaluate(() => {
    const candidates = Array.from(document.querySelectorAll('div[role="button"], span[role="button"]'));
    for (const el of candidates) {
      const txt = (el.textContent || '').trim();
      if (txt === '查看更多' || txt === '顯示更多' || txt === 'See more') {
        try {
          el.click();
        } catch {
          // 忽略點擊失敗
        }
      }
    }
  }).catch(() => null);
}

/**
 * 從目前載入的 FB 社團 DOM 中擷取貼文內容、發布時間、貼文網址與封面圖
 */
async function extractGroupPosts(page, group) {
  return page.evaluate((groupInfo) => {
    const feedRoot = document.querySelector('[role="feed"]') || document;
    const articles = Array.from(feedRoot.querySelectorAll('[role="article"]'));
    const posts = [];
    const seenKeys = new Set();

    for (const article of articles) {
      // 排除留言區的巢狀 article（留言通常位於主要貼文 article 內部）
      if (article.parentElement && article.parentElement.closest('[role="article"]')) {
        continue;
      }

      // 擷取貼文網址與發布時間
      const links = Array.from(article.querySelectorAll('a[href]'));
      let postUrl = '';
      let publishedText = '';

      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const isPermalink =
          /\/groups\/[^/]+\/(?:posts|permalink)\/\d+/i.test(href) ||
          /multi_permalinks=\d+/i.test(href) ||
          /story_fbid=\d+/i.test(href) ||
          /\/permalink\.php\?/i.test(href);

        if (isPermalink) {
          try {
            const u = new URL(href, location.origin);
            // 移除追蹤參數，保留乾淨貼文網址
            u.searchParams.delete('__cft__[0]');
            u.searchParams.delete('__tn__');
            postUrl = u.toString();
          } catch {
            postUrl = href;
          }
          const label = (a.getAttribute('aria-label') || a.textContent || '').trim();
          if (label && label.length <= 40) {
            publishedText = label;
          }
          break;
        }
      }

      // 若未從 permalink 拿到時間，從短文字連結尋找時間格式
      if (!publishedText) {
        for (const a of links) {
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

      // 擷取貼文內文（優先取 FB 內文容器 [data-ad-preview="message"] / [data-ad-comet-preview="message"]）
      const messageEls = Array.from(
        article.querySelectorAll('[data-ad-preview="message"], [data-ad-comet-preview="message"]'),
      );
      let bodyText = messageEls
        .map((el) => (el.innerText || el.textContent || '').trim())
        .filter(Boolean)
        .join('\n')
        .trim();

      // 備援：取 div[dir="auto"] 並排除互動按鈕字樣
      if (bodyText.length < 25) {
        const dirAutos = Array.from(article.querySelectorAll('div[dir="auto"]'))
          .map((el) => (el.innerText || '').trim())
          .filter((t) => t.length >= 12 && !/^(讚|留言|分享|查看更多|顯示更多|撰寫留言|所有留言)/.test(t));
        bodyText = [...new Set(dirAutos)].join('\n').trim();
      }

      if (!bodyText || bodyText.length < 20) continue;

      // 擷取第一張貼文照片（排除頭貼小圖）
      let imageUrl = '';
      const imgs = Array.from(article.querySelectorAll('img[src*="scontent"]'));
      for (const img of imgs) {
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (w >= 180 || h >= 180) {
          imageUrl = img.src;
          break;
        }
      }

      const idMatch =
        postUrl.match(/\/(?:posts|permalink)\/(\d+)/i) ||
        postUrl.match(/multi_permalinks=(\d+)/i) ||
        postUrl.match(/story_fbid=(\d+)/i);
      const dedupKey = idMatch ? idMatch[1] : bodyText.slice(0, 120);
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);

      posts.push({
        postId: idMatch ? idMatch[1] : '',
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
  const firstLine = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 4) || `${group.district || group.city} FB 社團租屋`;

  const externalId =
    post.postId ||
    crypto.createHash('sha1').update(`${group.url}|${text.slice(0, 240)}`).digest('hex').slice(0, 14);

  // 嘗試從貼文初抓月租（支援「租金 12000」「$13,500」「1.2萬」「12k」）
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
    city: group.city,
    district: group.district,
    address: `${group.city}${group.district}`,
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
    defaultCity: group.city,
    defaultDistrict: group.district,
  };

  item.hash = computeListingHash(item);
  return item;
}

/**
 * 執行本地端 FB 社團貼文抓取（使用本機 Chrome Persistent Context）
 */
export async function fetchFbLocal({
  sparseOnly = false,
  force = false,
  dryRun = false,
  rootDir = process.cwd(),
} = {}) {
  const fbConf = loadFbConfig(rootDir);
  const targetGroups = sparseOnly
    ? fbConf.groups.filter((g) => g.priority === 'sparse')
    : fbConf.groups;

  if (targetGroups.length === 0) {
    console.log('ℹ fb_groups.json 尚未填入任何啟用中的社團網址，請先填入您已加入的 FB 社團 URL。');
    return { fetchedRaw: 0, passedCount: 0, rejectedCount: 0, mergedCount: 0 };
  }

  console.log(`\n=== 啟動本地 FB 租屋社團抓取（目標社團：${targetGroups.length} 個）===`);
  console.log(`   Chrome User Data : ${fbConf.userDataDir}`);
  console.log(`   Profile Directory: ${fbConf.profileDirectory}`);
  console.log(
    `   滾動設定         : 每社團 ${fbConf.scrollSettings.minScrolls}~${fbConf.scrollSettings.maxScrolls} 次，每次隨機間隔 ${fbConf.scrollSettings.delayMinMs / 1000}~${fbConf.scrollSettings.delayMaxMs / 1000} 秒\n`,
  );

  const { chromium } = await import('playwright');
  let context;
  try {
    context = await chromium.launchPersistentContext(fbConf.userDataDir, {
      channel: 'chrome',
      headless: false,
      args: [`--profile-directory=${fbConf.profileDirectory}`],
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      viewport: { width: 1366, height: 900 },
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/SingletonLock|user data directory is already in use|Target page, context or browser has been closed/i.test(msg)) {
      throw new Error(
        `無法開啟 Chrome Profile，請先「完全關閉所有 Chrome 視窗」（含背景常駐圖示）後再執行。\n原始錯誤：${msg}`,
      );
    }
    throw err;
  }

  const seenMap = force ? {} : loadSeenMap(rootDir);
  const rawCollected = [];

  try {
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

      console.log(`[FB:${group.city}${group.district}] 開啟社團「${group.name}」：${group.url}`);
      await page.goto(group.url, { waitUntil: 'domcontentloaded' });
      await randomDelay(2500, 4000);

      // 偵測是否未登入或遇到驗證畫面：直接提示並停止，不做任何自動登入或繞過
      const currentUrl = page.url();
      if (/\/login|\/checkpoint/i.test(currentUrl)) {
        console.warn(
          `⚠ [FB] 偵測到 Facebook 登入或安全驗證頁（${currentUrl}），請先手動在該 Chrome Profile 登入後再執行。本次中止抓取。`,
        );
        break;
      }

      const { minScrolls, maxScrolls, delayMinMs, delayMaxMs } = fbConf.scrollSettings;
      const scrollTimes =
        Math.floor(Math.random() * (maxScrolls - minScrolls + 1)) + minScrolls;

      for (let s = 1; s <= scrollTimes; s++) {
        await expandSeeMoreButtons(page);
        await page.evaluate(() => {
          window.scrollBy({ top: Math.floor(window.innerHeight * 0.9), behavior: 'smooth' });
        });
        const waited = await randomDelay(delayMinMs, delayMaxMs);
        console.log(`   ↳ 第 ${s}/${scrollTimes} 次向下滾動完成（等待 ${(waited / 1000).toFixed(1)}s）`);
      }

      await expandSeeMoreButtons(page);
      const posts = await extractGroupPosts(page, group);
      console.log(`   ↳ 頁面擷取到 ${posts.length} 則貼文`);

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
  const sparseOnly = process.argv.includes('--sparse-only');
  const force = process.argv.includes('--force');
  const dryRun = process.argv.includes('--dry-run');

  fetchFbLocal({ sparseOnly, force, dryRun }).catch((err) => {
    console.error('❌ [FB] 執行失敗：', err.message);
    process.exitCode = 1;
  });
}

export default fetchFbLocal;
