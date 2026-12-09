/**
 * 好房網快租 (HouseFun Rent) 雙北租屋爬蟲模組
 *
 * 特色：
 * - 支援 Playwright Chromium 抓取，並內建 Node 原生 fetch HTML 解析備援
 * - 支援針對新北 13 個稀缺區（石碇、坪林、石門、八里、平溪、雙溪、貢寮、烏來、瑞芳、深坑、三芝、金山、萬里）逐區補抓
 * - 自動套用雙北 41 正式行政區正規化，並合併去重寫入 data/listings.json 與 docs/data/listings.json
 *
 * 使用方式：
 *   node scrapers/fetch_housefun.js --update --pages=3
 *   node scrapers/fetch_housefun.js --update --sparse-only --pages=2
 */
import path from 'node:path';
import config from '../config.js';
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
  extractListingFeatures,
} from '../utils/ai_filter.js';
import { normalizeLocation, SPARSE_DISTRICTS } from '../utils/location_normalizer.js';
import { mergeAndSaveListings } from '../utils/listings_store.js';

const PLATFORM = 'housefun';

const HOUSEFUN_CITY_CODES = {
  台北市: '0000',
  新北市: '0001',
};

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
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

function buildHousefunUrl(city, pageNum, district = '') {
  const regionSlug = district ? `${city}_${district}` : city;
  const params = new URLSearchParams({
    cid: HOUSEFUN_CITY_CODES[city] || '0000',
    rp: `${config.filters.minRent}-${config.filters.maxRent}`,
    od: '1', // 最新刊登/更新排序
    pg: String(pageNum),
  });
  return `https://rent.housefun.com.tw/region/${encodeURIComponent(regionSlug)}/?${params.toString()}`;
}

function parseHousefunHtml(html, targetCity, fallbackDistrict = '') {
  const items = [];
  const seenIds = new Set();
  const linkRe = /href="((?:https?:\/\/rent\.housefun\.com\.tw)?\/rent\/house\/(\d+)[^"]*)"/gi;

  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const href = m[1];
    const externalId = m[2];
    if (!externalId || seenIds.has(externalId)) continue;
    seenIds.add(externalId);

    const start = Math.max(0, m.index - 400);
    const snippet = html.slice(start, m.index + 3200);
    const textBlob = stripHtml(snippet);

    const titleMatch =
      snippet.match(/<(?:h2|h3)[^>]*>([\s\S]*?)<\/(?:h2|h3)>/i) ||
      snippet.match(/title="([^"]{4,80})"/i);
    const title = stripHtml(titleMatch ? titleMatch[1] : '') || `好房網 ${targetCity}${fallbackDistrict} 租屋`;

    const priceMatch = textBlob.match(/([\d,]{4,7})\s*(?:元\/月|元\s*\/\s*月|元)/);
    const rent = priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : 0;
    if (rent <= 0) continue;

    const pingMatch = textBlob.match(/(\d+(?:\.\d+)?)\s*坪/);
    const floorMatch = textBlob.match(/(\d+F\/\d+F|\d+\/\d+樓|頂樓加蓋|頂加|B\d)/i);
    const roomMatch = textBlob.match(/獨立套房|分租套房|整層住家|雅房/);
    const mrtMatch = textBlob.match(/捷運[\u4e00-\u9fa5A-Za-z0-9]+站[^\s，。]*/);
    const timeMatch = textBlob.match(/\d+\s*(?:分鐘|小時|天|週|個月)前|剛剛|昨天|\d{4}[-/]\d{1,2}[-/]\d{1,2}/);
    const imgMatch = snippet.match(/(?:data-src|src)="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);

    const normLoc = normalizeLocation({
      city: targetCity,
      address: textBlob.slice(0, 260),
      title,
      rawText: textBlob.slice(0, 400),
      fallbackCity: targetCity,
      fallbackDistrict,
    });

    items.push({
      externalId,
      url: href.startsWith('http') ? href : `https://rent.housefun.com.tw${href}`,
      title,
      city: normLoc.city || targetCity,
      district: normLoc.district || fallbackDistrict,
      address: normLoc.address || `${targetCity}${fallbackDistrict}`,
      rent,
      roomType: roomMatch ? roomMatch[0] : '其他',
      ping: pingMatch ? Number(pingMatch[1]) : null,
      floorText: floorMatch ? floorMatch[1] : '未標註',
      mrtText: mrtMatch ? mrtMatch[0] : '',
      imageUrl: imgMatch ? imgMatch[1] : '',
      updatedText: timeMatch ? timeMatch[0] : '今天',
      rawText: textBlob.slice(0, 450),
      defaultCity: targetCity,
      defaultDistrict: fallbackDistrict,
    });
  }

  return items;
}

async function extractHousefunPageItems(page, city, fallbackDistrict = '') {
  await page
    .waitForSelector('article.DataList, .DataList, a[href*="/rent/house/"]', {
      timeout: 10000,
    })
    .catch(() => null);

  const domItems = await page.evaluate((targetCity) => {
    const cards = Array.from(document.querySelectorAll('article.DataList, div.DataList, .m-list-item'));
    return cards
      .map((card) => {
        const linkEl = card.querySelector('a[href*="/rent/house/"]');
        if (!linkEl) return null;
        const href = linkEl.getAttribute('href') || '';
        const idMatch = href.match(/\/rent\/house\/(\d+)/);
        const externalId = idMatch ? idMatch[1] : '';
        const title = (card.querySelector('h2, h3, .DataList-title')?.textContent || '').trim();
        const textBlob = (card.textContent || '').replace(/\s+/g, ' ').trim();
        const priceMatch = textBlob.match(/([\d,]{4,7})\s*(?:元\/月|元)/);
        const imgEl = card.querySelector('img[src], img[data-src]');
        const imageUrl = imgEl?.getAttribute('src') || imgEl?.getAttribute('data-src') || '';

        return {
          externalId,
          url: href.startsWith('http') ? href : `https://rent.housefun.com.tw${href}`,
          title,
          city: targetCity,
          address: (card.querySelector('.address, .DataList-address')?.textContent || '').trim(),
          rent: priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : 0,
          roomType: (textBlob.match(/獨立套房|分租套房|整層住家|雅房/) || ['其他'])[0],
          ping: Number((textBlob.match(/(\d+(?:\.\d+)?)\s*坪/) || [])[1]) || null,
          floorText: (textBlob.match(/(\d+F\/\d+F|\d+\/\d+樓|頂樓加蓋|頂加|B\d)/i) || ['未標註'])[0],
          mrtText: (textBlob.match(/捷運[\u4e00-\u9fa5A-Za-z0-9]+站[^\s，。]*/) || [''])[0],
          imageUrl,
          updatedText: (textBlob.match(/\d+\s*(?:分鐘|小時|天|週|個月)前|剛剛|昨天|\d{4}[-/]\d{1,2}[-/]\d{1,2}/) || ['今天'])[0],
          rawText: textBlob.slice(0, 450),
        };
      })
      .filter((item) => item && item.externalId && item.rent > 0);
  }, city);

  if (domItems.length > 0) {
    return domItems.map((it) => {
      const normLoc = normalizeLocation({
        city: it.city,
        address: it.address,
        title: it.title,
        rawText: it.rawText,
        fallbackCity: city,
        fallbackDistrict,
      });
      return {
        ...it,
        city: normLoc.city || city,
        district: normLoc.district || fallbackDistrict,
        address: normLoc.address || it.address || `${city}${fallbackDistrict}`,
        defaultCity: city,
        defaultDistrict: fallbackDistrict,
      };
    });
  }

  const html = await page.content();
  return parseHousefunHtml(html, city, fallbackDistrict);
}

export async function fetchHousefun({
  mode = 'update',
  maxPages,
  sparseOnly = false,
  includeSparse = true,
  seenMap = loadSeenMap(),
} = {}) {
  const pageLimit =
    maxPages ||
    (mode === 'init' ? config.scraper.initMaxPagesPerCity : Math.min(3, config.scraper.updateMaxPagesPerCity));
  const stopThreshold = config.scraper.consecutiveSeenStopThreshold;
  const results = [];

  const tasks = [];
  if (sparseOnly || includeSparse) {
    for (const dist of SPARSE_DISTRICTS) {
      tasks.push({
        city: '新北市',
        district: dist,
        pages: Math.min(2, pageLimit),
        label: `新北市${dist}(稀缺區)`,
      });
    }
  }
  if (!sparseOnly) {
    for (const city of config.cities) {
      tasks.push({
        city,
        district: '',
        pages: pageLimit,
        label: city,
      });
    }
  }

  let browserBundle = null;
  let page = null;
  try {
    await import('playwright');
    browserBundle = await launchStealthBrowser();
    page = await browserBundle.context.newPage();
    page.setDefaultTimeout(config.scraper.navigationTimeoutMs);
    console.log('[好房網] 使用 Playwright Chromium 引擎抓取...');
  } catch {
    console.log('[好房網] 未偵測到 Playwright Chromium，使用 Node 原生 SSR 引擎抓取...');
  }

  try {
    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const task = tasks[tIdx];
      if (tIdx > 0) await randomDelay(1500, 3000);

      let consecutiveSeen = 0;
      console.log(`[好房網:${task.label}] 開始抓取 (mode=${mode}, maxPages=${task.pages})`);

      for (let pageNum = 1; pageNum <= task.pages; pageNum++) {
        if (pageNum > 1) await randomDelay();

        const url = buildHousefunUrl(task.city, pageNum, task.district);
        let rawItems = [];

        try {
          if (page) {
            await page.goto(url, { waitUntil: 'domcontentloaded' });
            rawItems = await extractHousefunPageItems(page, task.city, task.district);
          } else {
            const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
            const res = await fetch(url, {
              headers: {
                'User-Agent': ua,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
              },
            });
            if (!res.ok) {
              console.warn(`[好房網:${task.label}] 第 ${pageNum} 頁回應 HTTP ${res.status}，略過。`);
              break;
            }
            rawItems = parseHousefunHtml(await res.text(), task.city, task.district);
          }
        } catch (err) {
          console.warn(`[好房網:${task.label}] 第 ${pageNum} 頁抓取異常（已略過）：${err.message}`);
          break;
        }

        if (rawItems.length === 0) {
          console.log(`[好房網:${task.label}] 第 ${pageNum} 頁無資料，結束此區抓取。`);
          break;
        }

        let shouldStop = false;
        for (const raw of rawItems) {
          if (raw.rent < config.filters.minRent || raw.rent > config.filters.maxRent) continue;
          const updatedAt = parseRelativeTime(raw.updatedText);
          if (!isWithinWindow(updatedAt, config.windowDays)) {
            shouldStop = true;
            break;
          }

          const uniqueKey = `${PLATFORM}:${raw.externalId}`;
          const item = {
            ...raw,
            platform: PLATFORM,
            platformLabel: '好房網',
            uniqueKey,
            updatedAt,
            fetchedAt: new Date().toISOString(),
          };
          item.hash = computeListingHash(item);

          const prev = seenMap[uniqueKey];
          if (mode === 'update' && prev && prev.hash === item.hash && prev.rent === item.rent) {
            consecutiveSeen += 1;
            if (consecutiveSeen >= stopThreshold) {
              shouldStop = true;
              break;
            }
            continue;
          }

          consecutiveSeen = 0;
          results.push(item);
        }

        if (shouldStop) break;
      }
    }
  } finally {
    if (browserBundle?.browser) {
      await browserBundle.browser.close();
    }
  }

  return results;
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const mode = parseScraperMode();
  const sparseOnly = process.argv.includes('--sparse-only');
  const pagesArg = process.argv.find((a) => a.startsWith('--pages='));
  const maxPages = pagesArg ? Math.max(1, Number(pagesArg.split('=')[1]) || 2) : 2;

  fetchHousefun({ mode, maxPages, sparseOnly })
    .then((items) => {
      if (items.length === 0) {
        console.log('[好房網] 本次無新增物件，維持現有清單。');
        return;
      }
      const structured = items.map((raw) => buildStructuredListing(raw, extractListingFeatures(raw)));
      const { merged } = mergeAndSaveListings({
        structuredItems: structured,
        rawItemsForSeen: items,
        mode,
        metaMode: `MULTI_LIVE_${mode.toUpperCase()}`,
      });
      console.log(`✅ [好房網] 取得 ${items.length} 筆，合併後總計 ${merged.length} 筆。`);
    })
    .catch((err) => {
      console.error('[好房網] 執行錯誤：', err.message);
      process.exitCode = 1;
    });
}

export default fetchHousefun;
