/**
 * 591 房屋交易網實機爬蟲模組（台北市 region=1 / 新北市 region=3）
 *
 * 特色：
 * - 不排除任何房型（獨立套房、分租套房、整層住家、雅房、其他皆保留）與樓層（頂加/地下室僅作特徵標註）
 * - 優先支援 Playwright（若已安裝 Chromium），並內建高速 591 SSR HTML 解析引擎解析每頁 30 筆真實卡片
 * - 每頁間隔 2~4 秒隨機延遲防封鎖，支援 180 天時間窗與 seen.json 增量停止
 *
 * 使用方式：
 *   node scrapers/fetch_591.js --init --pages=2    # 抓取台北/新北各最新前 2 頁並寫入 data/listings.json
 *   node scrapers/fetch_591.js --update --pages=2  # 日常增量更新
 */
import fs from 'node:fs';
import path from 'node:path';
import config, { REGION_CODES_591 } from '../config.js';
import {
  computeListingHash,
  isWithinWindow,
  launchStealthBrowser,
  loadSeenMap,
  parseRelativeTime,
  parseScraperMode,
  randomDelay,
} from './browser_helper.js';
import {
  buildStructuredListing,
  deduplicateCrossPlatform,
  extractListingFeatures,
} from '../utils/ai_filter.js';

const PLATFORM = '591';
const BASE_URL = 'https://rent.591.com.tw';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
];

function stripHtml(html = '') {
  return String(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNumber(raw, fallback = 0) {
  if (typeof raw === 'number' && !Number.isNaN(raw)) return raw;
  if (!raw) return fallback;
  const m = String(raw).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : fallback;
}

/**
 * 建立 591 列表頁 URL（支援指定單一 sectionId 或整縣市）
 */
function build591ListUrl(city, regionConf, pageNum, singleSectionId = null) {
  const params = new URLSearchParams({
    region: String(regionConf.regionId),
    price: `${config.filters.minRent}_${config.filters.maxRent}`,
    sort: 'posttime_desc',
    page: String(pageNum),
  });

  if (singleSectionId) {
    params.set('section', String(singleSectionId));
    return `${BASE_URL}/list?${params.toString()}`;
  }

  const targetDistricts = config.districts[city] || [];
  const allSectionCount = Object.keys(regionConf.sections || {}).length;
  if (targetDistricts.length > 0 && targetDistricts.length < allSectionCount) {
    const sectionIds = targetDistricts
      .map((d) => regionConf.sections[d])
      .filter(Boolean);
    if (sectionIds.length > 0) {
      params.set('section', sectionIds.join(','));
    }
  }

  return `${BASE_URL}/list?${params.toString()}`;
}

/**
 * 解析 591 SSR HTML 中的所有 `<div class="item" data-id="...">` 物件卡片
 */
export function parse591SsrHtml(html, city) {
  const chunks = html.split(/<div class="item" data-id="/);
  if (chunks.length <= 1) return [];

  const items = [];
  for (const rawChunk of chunks.slice(1)) {
    const idMatch = rawChunk.match(/^(\d+)/);
    if (!idMatch) continue;
    const externalId = idMatch[1];

    // 截取至下一卡片邊界避免誤抓
    const cardHtml = rawChunk.slice(0, 6500);

    // 圖片
    const imgMatch = cardHtml.match(/(?:data-src|src)="(https?:\/\/img\d*\.591\.com\.tw\/[^"]+)"/i);
    const imageUrl = imgMatch ? imgMatch[1] : '';

    // 標題與連結
    const linkMatch = cardHtml.match(
      /<a[^>]*class="[^"]*link[^"]*"[^>]*href="(https?:\/\/rent\.591\.com\.tw\/\d+[^"]*)"[^>]*title="([^"]*)"/i,
    );
    const titleFallback = cardHtml.match(/<div class="item-info-title"[^>]*>([\s\S]*?)<\/div>/i);
    const url = linkMatch ? linkMatch[1] : `${BASE_URL}/${externalId}`;
    const title = stripHtml(linkMatch ? linkMatch[2] : titleFallback ? titleFallback[1] : '');

    // 標籤列表 (<div class="item-info-tag">...<span class="tag">...</span>)
    const tagBlock = cardHtml.match(/<div class="item-info-tag"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
    const tags = [...tagBlock.matchAll(/<span class="tag"[^>]*>([\s\S]*?)<\/span>/gi)]
      .map((m) => stripHtml(m[1]))
      .filter(Boolean);

    // 房型 / 坪數 / 樓層（house-home 區塊）
    const homeRow =
      cardHtml.match(/<i class="[^"]*house-home[^"]*"[^>]*><\/i>([\s\S]*?)<\/div>\s*<div class="item-info-txt"/i)?.[1] ||
      '';
    const homeText = stripHtml(homeRow);
    const roomTypeMatch = homeText.match(/獨立套房|分租套房|整層住家|雅房|車位|店面|辦公/);
    const roomType = roomTypeMatch ? roomTypeMatch[0] : '其他';
    const pingMatch = homeText.match(/(\d+(?:\.\d+)?)\s*坪/);
    const ping = pingMatch ? Number(pingMatch[1]) : null;
    const floorMatch = homeText.match(/(頂樓加蓋|B\d\/\d+F|\d+F\/\d+F|整棟|地下室)/i);
    const floorText = floorMatch ? floorMatch[1] : '未標註';

    // 行政區與地址（house-place 區塊，並以封面圖 alt 屬性作為備援）
    const placeRow =
      cardHtml.match(/<i class="[^"]*house-place[^"]*"[^>]*><\/i>([\s\S]*?)<\/div>\s*(?:<div|<\/div>)/i)?.[1] ||
      '';
    const imgAlt = cardHtml.match(/<img[^>]*alt="([^"]+)"/i)?.[1] || '';
    const altPlaceMatch = imgAlt.match(/([\u4e00-\u9fa5]{2,3}區[-－][^\s]+)/);
    const placeText = stripHtml(placeRow) || (altPlaceMatch ? altPlaceMatch[1] : '');
    const distMatch = placeText.match(/([\u4e00-\u9fa5]{2,3}區)/);
    const district = distMatch ? distMatch[1].replace(/臺/g, '台') : '';
    const cleanRoad = placeText.replace(/^[\u4e00-\u9fa5]{2,3}區[-－\s]*/, '').trim();
    const address = placeText
      ? `${city}${district}${cleanRoad}`
      : `${city}${district}`;

    // 捷運資訊（house-metro 區塊）
    const metroRow =
      cardHtml.match(/<i class="[^"]*house-metro[^"]*"[^>]*><\/i>([\s\S]*?)<\/div>/i)?.[1] || '';
    const mrtText = stripHtml(metroRow);

    // 更新時間（role-name 區塊）
    const roleRow =
      cardHtml.match(/<div class="item-info-txt role-name[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] || '';
    const roleText = stripHtml(roleRow);
    const timeMatch = roleText.match(
      /(\d+\s*(?:分鐘|小時|天|週|個月)(?:內|前)?更新|\d+\s*(?:分鐘|小時|天|週|個月)前|剛剛|今天|昨天|\d{4}[-/]\d{1,2}[-/]\d{1,2})/,
    );
    const updatedText = timeMatch ? timeMatch[1] : '近期更新';
    const updatedAt = parseRelativeTime(updatedText.replace(/內更新|更新/g, '前'));

    // 租金與額外費用/管理費
    const priceBlock =
      cardHtml.match(/<div class="item-info-price"[^>]*>([\s\S]*?)<\/div>\s*(?:<!--|<\/div>)/i)?.[1] ||
      cardHtml;
    const priceMatch = priceBlock.match(/<strong[^>]*>([\s\S]*?)<\/strong>/i);
    const rent = parseNumber(stripHtml(priceMatch ? priceMatch[1] : ''), 0);

    const extraMatch = cardHtml.match(/<p class="extra-text"[^>]*>([\s\S]*?)<\/p>/i);
    const extraText = extraMatch ? stripHtml(extraMatch[1]).replace(/^[（(]|[)）]$/g, '') : '';

    let managementFee = null;
    let managementFeeNote = extraText || '未標註';
    if (/額外費用\s*([\d,]+)\s*元/.test(extraText)) {
      managementFee = parseNumber(extraText.match(/額外費用\s*([\d,]+)/)?.[1], null);
    } else if (/含管理費|免管理費/.test(`${extraText} ${title} ${tags.join(' ')}`)) {
      managementFee = 0;
      managementFeeNote = extraText || '含管理費/無';
    }

    const rawText = [title, roomType, floorText, placeText, mrtText, tags.join(' '), extraText, roleText]
      .filter(Boolean)
      .join(' | ');

    const item = {
      externalId,
      uniqueKey: `${PLATFORM}:${externalId}`,
      platform: PLATFORM,
      platformLabel: '591',
      url,
      title,
      city,
      district,
      address,
      rent,
      managementFee,
      managementFeeNote,
      roomType,
      ping,
      floorText,
      mrtText,
      tags,
      imageUrl,
      updatedAt,
      updatedText,
      fetchedAt: new Date().toISOString(),
      rawText,
    };

    item.hash = computeListingHash(item);
    items.push(item);
  }

  return items;
}

// 雙北租屋主力行政區（--by-district 模式下每區各抓完整頁數，避免單區房源過少）
const MAJOR_DISTRICTS = {
  台北市: [
    '中正區', '大同區', '中山區', '松山區', '大安區', '萬華區',
    '信義區', '士林區', '北投區', '內湖區', '南港區', '文山區',
  ],
  新北市: [
    '板橋區', '三重區', '中和區', '永和區', '新莊區', '新店區',
    '土城區', '蘆洲區', '樹林區', '汐止區', '三峽區', '淡水區',
    '五股區', '泰山區', '林口區', '鶯歌區',
  ],
};

/**
 * 執行 591 雙北抓取（支援整縣市分頁或 --by-district 逐區深抓）
 */
export async function fetch591({
  mode = 'update',
  maxPages,
  byDistrict = false,
  seenMap = loadSeenMap(),
} = {}) {
  const pageLimit =
    maxPages ||
    (byDistrict ? 1 : mode === 'init' ? config.scraper.initMaxPagesPerCity : config.scraper.updateMaxPagesPerCity);
  const stopThreshold = config.scraper.consecutiveSeenStopThreshold;

  let browserBundle = null;
  let page = null;
  try {
    await import('playwright');
    browserBundle = await launchStealthBrowser();
    page = await browserBundle.context.newPage();
    page.setDefaultTimeout(config.scraper.navigationTimeoutMs);
    console.log('[591] 使用 Playwright Chromium 引擎抓取...');
  } catch {
    console.log('[591] 未偵測到 Playwright Chromium，使用 Node 原生 SSR 引擎抓取...');
  }

  // 建立抓取任務清單（整縣市 OR 逐區深抓）
  const tasks = [];
  for (const city of config.cities) {
    const regionConf = REGION_CODES_591[city];
    if (!regionConf) continue;
    if (byDistrict) {
      const dists = (MAJOR_DISTRICTS[city] || config.districts[city] || []).filter((d) =>
        (config.districts[city] || []).includes(d),
      );
      for (const dist of dists) {
        const secId = regionConf.sections[dist];
        if (secId) tasks.push({ city, regionConf, label: `${city}${dist}`, sectionId: secId });
      }
    } else {
      tasks.push({ city, regionConf, label: city, sectionId: null });
    }
  }

  const collected = [];
  try {
    // 雙執行緒平行抓取（2 個溫和工作執行緒，各自維持 1.2~2.2 秒隨機延遲，兼顧速度與防封鎖）
    const concurrency = !page && byDistrict ? 2 : 1;
    let cursor = 0;

    async function worker() {
      while (cursor < tasks.length) {
        const myIdx = cursor++;
        const { city, regionConf, label, sectionId } = tasks[myIdx];

        if (myIdx >= concurrency) {
          await randomDelay(byDistrict ? 1000 : config.scraper.delayMinMs, byDistrict ? 1900 : config.scraper.delayMaxMs);
        }

        let consecutiveSeen = 0;
        console.log(`[591:${label}] 開始抓取 (mode=${mode}, maxPages=${pageLimit})`);

        for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
          if (pageNum > 1) {
            await randomDelay(byDistrict ? 900 : config.scraper.delayMinMs, byDistrict ? 1800 : config.scraper.delayMaxMs);
          }

          const url = build591ListUrl(city, regionConf, pageNum, sectionId);
          let html = '';

          if (page) {
            await page.goto(url, { waitUntil: 'domcontentloaded' });
            await page.waitForSelector('.item[data-id]', { timeout: 10000 }).catch(() => null);
            html = await page.content();
          } else {
            const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
            const res = await fetch(url, {
              headers: {
                'User-Agent': ua,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
                Cookie: `urlJumpIp=${regionConf.regionId}`,
              },
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
            html = await res.text();
          }

          const parsed = parse591SsrHtml(html, city);
          if (parsed.length === 0) break;

          let shouldStop = false;
          for (const item of parsed) {
            if (!isWithinWindow(item.updatedAt, config.windowDays)) {
              shouldStop = true;
              break;
            }
            if (item.rent > 0 && (item.rent < config.filters.minRent || item.rent > config.filters.maxRent)) {
              continue;
            }

            const prev = seenMap[item.uniqueKey];
            if (mode === 'update' && prev && prev.hash === item.hash && prev.rent === item.rent) {
              if (!byDistrict) {
                consecutiveSeen += 1;
                if (consecutiveSeen >= stopThreshold) {
                  shouldStop = true;
                  break;
                }
              }
              continue;
            }

            consecutiveSeen = 0;
            collected.push(item);
          }

          if (shouldStop || parsed.length < 25) break;
        }
        console.log(`[591:${label}] 完成（目前累計新抓 ${collected.length} 筆）`);
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    if (browserBundle?.browser) {
      await browserBundle.browser.close();
    }
  }

  return collected;
}

/**
 * 將抓取結果執行特徵提取，並與既有 180 天存量合併（避免每小時排程覆蓋掉先前抓過的物件）
 */
function saveOutputs(rawItems, mode, rootDir = process.cwd()) {
  const listingsPath = path.resolve(rootDir, config.paths.listingsFile);
  const docsListingsPath = path.resolve(rootDir, 'docs/data/listings.json');
  const seenPath = path.resolve(rootDir, config.paths.seenFile);

  let existingListings = [];
  let existingSeen = {};
  if (mode !== 'init') {
    try {
      if (fs.existsSync(listingsPath)) {
        existingListings = JSON.parse(fs.readFileSync(listingsPath, 'utf-8')).listings || [];
      }
      if (fs.existsSync(seenPath)) {
        existingSeen = JSON.parse(fs.readFileSync(seenPath, 'utf-8')).entries || {};
      }
    } catch {
      existingListings = [];
      existingSeen = {};
    }
  }

  const structured = rawItems.map((raw) => {
    const features = extractListingFeatures(raw);
    return buildStructuredListing(raw, features);
  });

  // 合併既有 180 天存量與本次新物件，並依 AI 評估分數高→低排序（每區優先保留高分前 150 筆，確保每主力區 ≥100 筆高分精選）
  const mergedAll = deduplicateCrossPlatform([...structured, ...existingListings]);
  const valid = mergedAll.filter(
    (item) =>
      isWithinWindow(item.updatedAt, config.windowDays) &&
      item.rent >= config.filters.minRent &&
      item.rent <= config.filters.maxRent,
  );

  // 全域先依 AI 分數高→低、同分依最新更新排序
  valid.sort((a, b) => {
    const scoreDiff = (b.aiScore || 0) - (a.aiScore || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  // 逐區高分優先保留（每區保留最高分前 150 筆，控制檔案精實同時確保每區超過 100 筆）
  const perDistrictLimit = 150;
  const distBuckets = new Map();
  const merged = [];
  for (const item of valid) {
    const key = `${item.city}:${item.district || '其他'}`;
    const cnt = distBuckets.get(key) || 0;
    if (cnt < perDistrictLimit) {
      distBuckets.set(key, cnt + 1);
      merged.push(item);
    }
  }

  const nowIso = new Date().toISOString();
  const seenEntries = { ...existingSeen };
  for (const raw of rawItems) {
    seenEntries[raw.uniqueKey] = {
      platform: raw.platform,
      externalId: raw.externalId,
      rent: raw.rent,
      hash: raw.hash,
      updatedAt: raw.updatedAt,
      lastSeenAt: nowIso,
      passed: true,
    };
  }

  const listingsPayload = {
    meta: {
      generatedAt: nowIso,
      mode: `591_LIVE_${mode.toUpperCase()}`,
      windowDays: config.windowDays,
      minRent: config.filters.minRent,
      maxRent: config.filters.maxRent,
      totalCount: merged.length,
    },
    listings: merged,
  };

  const seenPayload = {
    updatedAt: nowIso,
    mode,
    totalSeen: Object.keys(seenEntries).length,
    entries: seenEntries,
  };

  fs.mkdirSync(path.dirname(listingsPath), { recursive: true });
  fs.mkdirSync(path.dirname(docsListingsPath), { recursive: true });
  // docs/data/listings.json 採緊湊 JSON 格式加速 GitHub Pages 載入
  fs.writeFileSync(listingsPath, JSON.stringify(listingsPayload, null, 2), 'utf-8');
  fs.writeFileSync(docsListingsPath, JSON.stringify(listingsPayload), 'utf-8');
  fs.writeFileSync(seenPath, JSON.stringify(seenPayload, null, 2), 'utf-8');

  return { merged, listingsPath, seenPath };
}

// CLI 直接執行入口
const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const mode = parseScraperMode();
  const byDistrict = process.argv.includes('--by-district');
  const pagesArg = process.argv.find((a) => a.startsWith('--pages='));
  const maxPages = pagesArg ? Math.max(1, Number(pagesArg.split('=')[1]) || 1) : byDistrict ? 1 : 5;
  const seenMap = mode === 'init' ? {} : loadSeenMap();

  console.log(
    `\n=== 啟動 591 雙北實機抓取 (mode=${mode}, byDistrict=${byDistrict}, pages=${maxPages}, 預算 NT$${config.filters.minRent}~${config.filters.maxRent}) ===`,
  );
  fetch591({ mode, maxPages, byDistrict, seenMap })
    .then((items) => {
      if (items.length === 0) {
        if (mode === 'update') {
          console.log('✅ 本次增量檢查無新上架或價格異動物件，維持現有清單。');
          return;
        }
        console.warn('⚠ 本次未抓取到任何 591 物件，保留現有 data/listings.json。');
        process.exitCode = 1;
        return;
      }
      const { merged, listingsPath } = saveOutputs(items, mode);
      const tpCount = merged.filter((i) => i.city === '台北市').length;
      const ntpCount = merged.filter((i) => i.city === '新北市').length;
      const roomDist = merged.reduce((acc, i) => {
        acc[i.roomType] = (acc[i.roomType] || 0) + 1;
        return acc;
      }, {});
      console.log(
        `\n✅ 成功抓取並寫入 ${merged.length} 筆真實 591 物件（台北市 ${tpCount} 筆 / 新北市 ${ntpCount} 筆）`,
      );
      console.log(`   房型分佈：${JSON.stringify(roomDist)}`);
      console.log(`   檔案位置：${listingsPath}\n`);
    })
    .catch((err) => {
      console.error('❌ 591 抓取失敗：', err);
      process.exitCode = 1;
    });
}

export default fetch591;
