/**
 * 租租通 (DD-ROOM) 實機爬蟲模組（抓取台北市 + 新北市全區，並自動合併進 data/listings.json）
 *
 * 透過租租通公開搜尋 API (https://api.dd-room.com/api/v1/search) 依縣市與租金區間分頁抓取，
 * 具備隨機延遲防封鎖、180 天時間窗與 seen.json 增量停止機制。
 *
 * 使用方式：
 *   node scrapers/fetch_ddroom.js --update --pages=5
 */
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import {
  computeListingHash,
  isWithinWindow,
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

const PLATFORM = 'ddroom';
const DDROOM_API = 'https://api.dd-room.com/api/v1/search';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
];

function mapSpaceType(spaceType = '', spaceName = '') {
  const s = `${spaceType} ${spaceName}`;
  if (/independent|獨立套房/.test(s)) return '獨立套房';
  if (/share_suite|分租套房/.test(s)) return '分租套房';
  if (/whole|整層/.test(s)) return '整層住家';
  if (/room|雅房/.test(s)) return '雅房';
  if (/suite|套房/.test(s)) return '獨立套房';
  return spaceName || '其他';
}

function mapDdroomItem(rec, fallbackCity, fallbackDistrict) {
  const id = String(rec.object_id || rec.id || '');
  if (!id) return null;

  const city = String(rec.address?.city || fallbackCity || '').replace(/臺/g, '台');
  const district = String(rec.address?.area || fallbackDistrict || '').replace(/臺/g, '台');
  const address = String(rec.address?.complete || `${city}${district}${rec.address?.road || ''}`).replace(/臺/g, '台');
  const themes = Array.isArray(rec.themes) ? rec.themes.filter(Boolean) : [];
  const roomType = mapSpaceType(rec.type_space, rec.type_space_name);

  const floorNum = rec.floor;
  const floorText =
    floorNum === undefined || floorNum === null || floorNum === ''
      ? '未標註'
      : Number(floorNum) < 0
      ? `B${Math.abs(Number(floorNum))}`
      : `${floorNum}F`;

  const updatedText = rec.published_date || rec.updated_at || '近期更新';
  const updatedAt = parseRelativeTime(updatedText);

  const hasBalcony = Boolean(rec.pattern?.balcony > 0 || themes.some((t) => t.includes('陽台')));
  const enrichedTags = [...themes];
  if (hasBalcony && !enrichedTags.includes('附陽台')) enrichedTags.push('附陽台');

  const isBroker = rec.role === 'broker';
  const roleLabel = isBroker ? '仲介刊登' : rec.role === 'landlord' ? '屋主自租' : '';

  const rawText = [
    rec.title,
    roomType,
    floorText,
    address,
    enrichedTags.join(' '),
    roleLabel,
  ]
    .filter(Boolean)
    .join(' | ');

  const item = {
    externalId: id,
    uniqueKey: `${PLATFORM}:${id}`,
    platform: PLATFORM,
    platformLabel: '租租通',
    url: `https://www.dd-room.com/object/${id}`,
    title: String(rec.title || '').trim(),
    city,
    district,
    address,
    rent: Number(rec.rent || 0),
    managementFee: null,
    managementFeeNote: enrichedTags.some((t) => /免仲介費/.test(t)) ? '免仲介費 / 管理費見原頁' : '未標註',
    roomType,
    ping: rec.ping ? Number(rec.ping) : null,
    floorText,
    mrtText: '',
    tags: enrichedTags,
    isBroker,
    roleLabel,
    imageUrl: rec.covers?.[0]?.image?.md || rec.covers?.[0]?.image?.sm || '',
    updatedAt,
    updatedText,
    fetchedAt: new Date().toISOString(),
    rawText,
  };

  item.hash = computeListingHash(item);
  return item;
}

export async function fetchDdroom({
  mode = 'update',
  maxPages,
  seenMap = loadSeenMap(),
} = {}) {
  const pageLimit =
    maxPages ||
    (mode === 'init' ? config.scraper.initMaxPagesPerCity : config.scraper.updateMaxPagesPerCity);
  const stopThreshold = config.scraper.consecutiveSeenStopThreshold;
  const collected = [];

  // 若目標行政區為全縣市（例如雙北全 41 區），直接以「縣市」為單位分頁抓取效率最高；若只選少數區才逐區抓
  const targets = [];
  for (const city of config.cities) {
    const dists = config.districts[city] || [];
    if (dists.length === 0 || dists.length >= 6) {
      targets.push({ city, district: '' });
    } else {
      for (const district of dists) targets.push({ city, district });
    }
  }

  for (let tIdx = 0; tIdx < targets.length; tIdx++) {
    const { city, district } = targets[tIdx];
    // 租租通 API 的台北市必須傳繁體「臺北市」
    const apiCity = city.replace(/^台/, '臺');
    let consecutiveSeen = 0;

    if (tIdx > 0) {
      const waited = await randomDelay();
      console.log(`[租租通] 切換區域前隨機延遲 ${waited}ms...`);
    }

    console.log(`[租租通:${city}${district}] 開始抓取 (mode=${mode}, maxPages=${pageLimit})`);

    for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
      if (pageNum > 1) {
        const waited = await randomDelay();
        console.log(`[租租通:${city}${district}] 隨機延遲 ${waited}ms 後抓取第 ${pageNum} 頁...`);
      }

      const params = new URLSearchParams({
        category: 'house',
        city: apiCity,
        min_rent: String(config.filters.minRent),
        max_rent: String(config.filters.maxRent),
        page: String(pageNum),
      });
      if (district) params.set('area', district);

      const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
      const res = await fetch(`${DDROOM_API}?${params.toString()}`, {
        headers: {
          'User-Agent': ua,
          Accept: 'application/json',
          Origin: 'https://www.dd-room.com',
          Referer: 'https://www.dd-room.com/search',
        },
      });

      if (!res.ok) {
        console.warn(`[租租通:${city}${district}] 第 ${pageNum} 頁回應 HTTP ${res.status}，略過。`);
        break;
      }

      const json = await res.json();
      const rows = json?.data?.search?.items || [];
      console.log(`[租租通:${city}${district}] 第 ${pageNum} 頁取得 ${rows.length} 筆`);
      if (rows.length === 0) break;

      let shouldStop = false;
      for (const row of rows) {
        const item = mapDdroomItem(row, city, district);
        if (!item) continue;
        if (!isWithinWindow(item.updatedAt, config.windowDays)) {
          shouldStop = true;
          break;
        }
        if (item.rent > 0 && (item.rent < config.filters.minRent || item.rent > config.filters.maxRent)) {
          continue;
        }

        const prev = seenMap[item.uniqueKey];
        if (mode === 'update' && prev && prev.hash === item.hash && prev.rent === item.rent) {
          consecutiveSeen += 1;
          if (consecutiveSeen >= stopThreshold) {
            console.log(`[租租通:${city}${district}] 連續遇到 ${stopThreshold} 筆未異動舊物件，提前停止。`);
            shouldStop = true;
            break;
          }
          continue;
        }

        consecutiveSeen = 0;
        collected.push(item);
      }

      // 若該頁不足 20 筆表示已無下一頁
      if (shouldStop || rows.length < 20) break;
    }
  }

  return collected;
}

function mergeAndSaveDdroom(rawItems, mode, rootDir = process.cwd()) {
  const listingsPath = path.resolve(rootDir, config.paths.listingsFile);
  const docsListingsPath = path.resolve(rootDir, 'docs/data/listings.json');
  const seenPath = path.resolve(rootDir, config.paths.seenFile);

  let existingListings = [];
  let existingSeen = {};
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

  const structured = rawItems.map((raw) => buildStructuredListing(raw, extractListingFeatures(raw)));
  const valid = deduplicateCrossPlatform([...existingListings, ...structured]).filter(
    (item) =>
      isWithinWindow(item.updatedAt, config.windowDays) &&
      item.rent >= config.filters.minRent &&
      item.rent <= config.filters.maxRent,
  );
  valid.sort((a, b) => {
    const scoreDiff = (b.aiScore || 0) - (a.aiScore || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  const distBuckets = new Map();
  const merged = [];
  for (const item of valid) {
    const key = `${item.city}:${item.district || '其他'}`;
    const cnt = distBuckets.get(key) || 0;
    if (cnt < 150) {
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
      mode: `MULTI_LIVE_${mode.toUpperCase()}`,
      windowDays: config.windowDays,
      minRent: config.filters.minRent,
      maxRent: config.filters.maxRent,
      totalCount: merged.length,
    },
    listings: merged,
  };

  fs.mkdirSync(path.dirname(listingsPath), { recursive: true });
  fs.mkdirSync(path.dirname(docsListingsPath), { recursive: true });
  fs.writeFileSync(listingsPath, JSON.stringify(listingsPayload, null, 2), 'utf-8');
  fs.writeFileSync(docsListingsPath, JSON.stringify(listingsPayload), 'utf-8');
  fs.writeFileSync(
    seenPath,
    JSON.stringify({ updatedAt: nowIso, mode, totalSeen: Object.keys(seenEntries).length, entries: seenEntries }, null, 2),
    'utf-8',
  );
  return merged;
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const mode = parseScraperMode();
  const pagesArg = process.argv.find((a) => a.startsWith('--pages='));
  const maxPages = pagesArg ? Math.max(1, Number(pagesArg.split('=')[1]) || 5) : 5;
  fetchDdroom({ mode, maxPages })
    .then((items) => {
      if (items.length === 0) {
        console.log('[租租通] 本次無新增物件，維持現有清單。');
        return;
      }
      const merged = mergeAndSaveDdroom(items, mode);
      const multi = merged.filter((m) => (m.sources || []).length > 1).length;
      console.log(`✅ [租租通] 取得 ${items.length} 筆，合併後總計 ${merged.length} 筆（跨平台同源 ${multi} 筆）。`);
    })
    .catch((err) => {
      console.error('[租租通] 執行錯誤：', err.message);
      process.exitCode = 1;
    });
}

export default fetchDdroom;
