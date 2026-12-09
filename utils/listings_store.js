/**
 * 共用房源資料庫讀寫、行政區正規化與合併去重模組
 * 供 591 / 租租通 / 樂屋網 / 好房網 / 本地 FB 社團爬蟲統一呼叫，確保資料格式與雙檔同步一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import { isWithinWindow } from '../scrapers/browser_helper.js';
import { deduplicateCrossPlatform } from './ai_filter.js';
import { normalizeListingLocation } from './location_normalizer.js';

export function readExistingData(rootDir = process.cwd()) {
  const listingsPath = path.resolve(rootDir, config.paths.listingsFile);
  const seenPath = path.resolve(rootDir, config.paths.seenFile);

  let existingListings = [];
  let existingSeen = {};

  try {
    if (fs.existsSync(listingsPath)) {
      existingListings = JSON.parse(fs.readFileSync(listingsPath, 'utf-8')).listings || [];
    }
  } catch {
    existingListings = [];
  }

  try {
    if (fs.existsSync(seenPath)) {
      existingSeen = JSON.parse(fs.readFileSync(seenPath, 'utf-8')).entries || {};
    }
  } catch {
    existingSeen = {};
  }

  return { existingListings, existingSeen, listingsPath, seenPath };
}

/**
 * 合併新物件與既有 180 天存量，正規化行政區、跨平台去重，並同步寫入：
 *   - data/listings.json（格式化）
 *   - docs/data/listings.json（緊湊版供 GitHub Pages 載入）
 *   - data/seen.json
 */
export function mergeAndSaveListings({
  structuredItems = [],
  rawItemsForSeen = [],
  mode = 'update',
  metaMode = 'MULTI_LIVE_UPDATE',
  replaceExisting = false,
  perDistrictLimit = 150,
  rootDir = process.cwd(),
} = {}) {
  const { existingListings, existingSeen, listingsPath, seenPath } = readExistingData(rootDir);
  const docsListingsPath = path.resolve(rootDir, 'docs/data/listings.json');

  const baseListings = replaceExisting ? [] : existingListings;
  const combined = [...structuredItems, ...baseListings].map((item) => normalizeListingLocation(item));

  const deduped = deduplicateCrossPlatform(combined);
  const valid = deduped.filter(
    (item) =>
      isWithinWindow(item.updatedAt, config.windowDays) &&
      item.rent >= config.filters.minRent &&
      item.rent <= config.filters.maxRent,
  );

  // 全域依 AI 評分高→低、同分依最新更新排序
  valid.sort((a, b) => {
    const scoreDiff = (b.aiScore || 0) - (a.aiScore || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime();
  });

  // 逐區保留高分前 N 筆，同時完整保留外圍稀缺區物件
  const distBuckets = new Map();
  const merged = [];
  for (const item of valid) {
    const key = `${item.city || '雙北'}:${item.district || '其他'}`;
    const cnt = distBuckets.get(key) || 0;
    if (cnt < perDistrictLimit) {
      distBuckets.set(key, cnt + 1);
      merged.push(item);
    }
  }

  const nowIso = new Date().toISOString();
  const seenEntries = replaceExisting ? {} : { ...existingSeen };
  for (const raw of rawItemsForSeen) {
    if (!raw?.uniqueKey) continue;
    seenEntries[raw.uniqueKey] = {
      platform: raw.platform,
      externalId: raw.externalId,
      rent: raw.rent || 0,
      hash: raw.hash || '',
      updatedAt: raw.updatedAt || nowIso,
      lastSeenAt: nowIso,
      passed: raw.passed !== false,
    };
  }

  const listingsPayload = {
    meta: {
      generatedAt: nowIso,
      mode: metaMode,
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
  fs.writeFileSync(listingsPath, JSON.stringify(listingsPayload, null, 2), 'utf-8');
  fs.writeFileSync(docsListingsPath, JSON.stringify(listingsPayload), 'utf-8');
  fs.writeFileSync(seenPath, JSON.stringify(seenPayload, null, 2), 'utf-8');

  return { merged, listingsPath, docsListingsPath, seenPath };
}
