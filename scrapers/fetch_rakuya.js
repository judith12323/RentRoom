/**
 * 樂屋網 (Rakuya) Playwright 爬蟲腳本骨架
 *
 * 支援模式：
 *   node scrapers/fetch_rakuya.js --init    # 模式 A：全量建庫（近 180 天）
 *   node scrapers/fetch_rakuya.js --update  # 模式 B：日常增量（遇 seen.json 連續未異動即停）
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

const PLATFORM = 'rakuya';

const RAKUYA_CITY_CODES = {
  台北市: '0',
  新北市: '2',
};

function buildRakuyaUrl(cityCode, pageNum) {
  const params = new URLSearchParams({
    city: cityCode,
    price: `0~${config.filters.maxRent}`,
    sort: '21', // 依最新更新排序
    page: String(pageNum),
  });
  return `https://www.rakuya.com.tw/rent/rent_search?${params.toString()}`;
}

async function extractRakuyaPageItems(page, city) {
  await page.waitForSelector('section.obj-item, .block__info, .item-box', {
    timeout: 12000,
  }).catch(() => null);

  return page.evaluate((targetCity) => {
    const cards = Array.from(document.querySelectorAll('section.obj-item, .item-box, .list__item'));
    return cards
      .map((card) => {
        const linkEl = card.querySelector('a[href*="rent_item"], a[href*="ehid="]');
        if (!linkEl) return null;
        const href = linkEl.getAttribute('href') || '';
        const idMatch = href.match(/ehid=([A-Za-z0-9]+)/i) || href.match(/\/([A-Za-z0-9]+)$/);
        const externalId = idMatch ? idMatch[1] : '';
        const title = (card.querySelector('h2, h3, .obj-title')?.textContent || '').trim();
        const textBlob = (card.textContent || '').replace(/\s+/g, ' ').trim();
        const priceMatch = textBlob.match(/([\d,]{4,7})\s*元\/月/);

        return {
          externalId,
          url: href.startsWith('http') ? href : `https://www.rakuya.com.tw${href}`,
          title,
          city: targetCity,
          district: (textBlob.match(/[\u4e00-\u9fa5]{2,3}區/) || [''])[0],
          address: (card.querySelector('.obj-address, .address')?.textContent || '').trim(),
          rent: priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : 0,
          roomType: (textBlob.match(/獨立套房|分租套房|整層住家|雅房/) || [''])[0],
          ping: Number((textBlob.match(/(\d+(?:\.\d+)?)\s*坪/) || [])[1]) || null,
          floorText: (textBlob.match(/(\d+F\/\d+F|\d+\/\d+樓|頂加|B\d)/i) || [''])[0],
          mrtText: (textBlob.match(/捷運[\u4e00-\u9fa5A-Za-z0-9]+站[^\s，。]*/) || [''])[0],
          updatedText: (textBlob.match(/\d+\s*(?:分鐘|小時|天|週|個月)前|剛剛|昨天|\d{4}[-/]\d{1,2}[-/]\d{1,2}/) || ['今天'])[0],
          rawText: textBlob.slice(0, 400),
        };
      })
      .filter((item) => item && item.externalId);
  }, city);
}

export async function fetchRakuya({ mode = 'update', seenMap = loadSeenMap() } = {}) {
  const maxPages =
    mode === 'init' ? config.scraper.initMaxPagesPerCity : config.scraper.updateMaxPagesPerCity;
  const stopThreshold = config.scraper.consecutiveSeenStopThreshold;
  const results = [];

  const { browser, context } = await launchStealthBrowser();
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(config.scraper.navigationTimeoutMs);

    for (const city of config.cities) {
      const cityCode = RAKUYA_CITY_CODES[city];
      if (cityCode === undefined) continue;

      let consecutiveSeen = 0;
      console.log(`[樂屋網:${city}] 開始抓取 (mode=${mode}, maxPages=${maxPages})`);

      for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
        if (pageNum > 1) await randomDelay();

        await page.goto(buildRakuyaUrl(cityCode, pageNum), { waitUntil: 'domcontentloaded' });
        const rawItems = await extractRakuyaPageItems(page, city);

        if (rawItems.length === 0) {
          console.log(`[樂屋網:${city}] 第 ${pageNum} 頁無資料，結束此縣市抓取。`);
          break;
        }

        let shouldStop = false;
        for (const raw of rawItems) {
          const updatedAt = parseRelativeTime(raw.updatedText);
          if (!isWithinWindow(updatedAt, config.windowDays)) {
            console.log(`[樂屋網:${city}] 命中 180 天時間窗界線，停止翻頁。`);
            shouldStop = true;
            break;
          }

          const uniqueKey = `${PLATFORM}:${raw.externalId}`;
          const item = {
            ...raw,
            platform: PLATFORM,
            platformLabel: '樂屋網',
            uniqueKey,
            updatedAt,
            fetchedAt: new Date().toISOString(),
          };
          item.hash = computeListingHash(item);

          const prev = seenMap[uniqueKey];
          if (mode === 'update' && prev && prev.hash === item.hash && prev.rent === item.rent) {
            consecutiveSeen += 1;
            if (consecutiveSeen >= stopThreshold) {
              console.log(`[樂屋網:${city}] 連續遇到 ${stopThreshold} 筆未異動舊物件，增量模式提前停止。`);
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
    await browser.close();
  }

  return results;
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const mode = parseScraperMode();
  fetchRakuya({ mode })
    .then((items) => console.log(`[樂屋網] 完成，共取得 ${items.length} 筆待分析物件。`))
    .catch((err) => {
      console.error('[樂屋網] 執行錯誤：', err.message);
      process.exitCode = 1;
    });
}

export default fetchRakuya;
