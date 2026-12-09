/**
 * 雙北 41 個正式行政區正規化與地址清理模組
 *
 * - 確保所有物件的 city / district 嚴格對應 config.js 定義的雙北 41 個正式行政區
 * - 修正 591 等平台因社區名稱含「區」字（如「興隆社區」「宅中央區」「金龍特區」「期大樓區」）導致的誤抓
 * - 可直接以 CLI 執行清理現有 data/listings.json 與 docs/data/listings.json：
 *     node utils/location_normalizer.js
 */
import fs from 'node:fs';
import path from 'node:path';
import config, { GEOGRAPHY } from '../config.js';

export const OFFICIAL_DISTRICTS = [
  ...GEOGRAPHY['台北市'],
  ...GEOGRAPHY['新北市'],
];

export const OFFICIAL_DISTRICT_SET = new Set(OFFICIAL_DISTRICTS);

export const DISTRICT_TO_CITY = {};
for (const [city, dists] of Object.entries(GEOGRAPHY)) {
  for (const d of dists) {
    DISTRICT_TO_CITY[d] = city;
  }
}

// 2 字區名對照（例：「文山」->「文山區」），供 FB 社團簡寫貼文輔助比對
const STEM_TO_DISTRICT = {};
for (const d of OFFICIAL_DISTRICTS) {
  STEM_TO_DISTRICT[d.replace(/區$/, '')] = d;
}

// 新北外圍 13 個房源較少行政區清單（供爬蟲優先補抓與 FB 社團對照）
export const SPARSE_DISTRICTS = [
  '石碇區', '坪林區', '石門區', '八里區', '平溪區', '雙溪區', '貢寮區', '烏來區',
  '瑞芳區', '深坑區', '三芝區', '金山區', '萬里區',
];

// 常見社區 / 商圈 / 地標對應正式行政區（優先修正非正式「OO社區」「OO特區」「OO大樓區」）
const LANDMARK_TO_DISTRICT = {
  // 台北市
  興隆社區: '文山區',
  木柵: '文山區',
  景美: '文山區',
  萬芳: '文山區',
  政大: '文山區',
  民生社區: '松山區',
  成功國宅: '大安區',
  宅中央區: '大安區',
  師大: '大安區',
  東區: '大安區',
  公館: '中正區',
  西門町: '萬華區',
  西門: '萬華區',
  龍山寺: '萬華區',
  天母: '士林區',
  社子: '士林區',
  陽明山: '士林區',
  石牌: '北投區',
  關渡: '北投區',
  明德: '北投區',
  內科: '內湖區',
  東湖: '內湖區',
  西湖: '內湖區',
  大直: '中山區',
  南軟: '南港區',
  柏悅特區: '南港區',
  信義計畫區: '信義區',
  // 新北市
  新板特區: '板橋區',
  江子翠: '板橋區',
  新埔: '板橋區',
  府中: '板橋區',
  亞東: '板橋區',
  林肯大郡: '汐止區',
  金龍特區: '汐止區',
  青春嶺: '汐止區',
  嶺大樓區: '汐止區',
  伯爵特區: '土城區',
  海山: '土城區',
  伴吾: '新店區',
  墅公寓區: '新店區',
  黎明清境: '新店區',
  境公寓區: '新店區',
  達觀鎮: '新店區',
  巷社區: '新店區',
  台北小城: '新店區',
  城僑愛區: '新店區',
  安坑: '新店區',
  碧潭: '新店區',
  大坪林: '新店區',
  台北灣: '淡水區',
  區大樓區: '淡水區',
  海景天下: '淡水區',
  期大樓區: '淡水區',
  聖塔露琪亞: '淡水區',
  亞夢幻區: '淡水區',
  淡海新市鎮: '淡水區',
  淡海: '淡水區',
  淡江: '淡水區',
  紅樹林: '淡水區',
  竹圍: '淡水區',
  台北大學城: '三峽區',
  城富貴區: '三峽區',
  北大特區: '三峽區',
  璀璨之都: '五股區',
  米蘭特區: '五股區',
  漢堡堡: '五股區',
  堡創意區: '五股區',
  洲子洋: '五股區',
  三發嵐海: '林口區',
  海大樓區: '林口區',
  林口A9: '林口區',
  碧瑤君悅: '樹林區',
  悅領袖區: '樹林區',
  新莊副都心: '新莊區',
  副都心: '新莊區',
  輔大: '新莊區',
  景安: '中和區',
  南勢角: '中和區',
  頂溪: '永和區',
  九份: '瑞芳區',
  金瓜石: '瑞芳區',
  福隆: '貢寮區',
  十分: '平溪區',
  老梅: '石門區',
  白沙灣: '石門區',
  野柳: '萬里區',
  翡翠灣: '萬里區',
  八里左岸: '八里區',
  烏來老街: '烏來區',
  深坑老街: '深坑區',
};

// 捷運站對應正式行政區（備援用）
const MRT_STATION_TO_DISTRICT = {
  淡水: '淡水區', 紅樹林: '淡水區', 竹圍: '淡水區',
  關渡: '北投區', 忠義: '北投區', 復興崗: '北投區', 北投: '北投區', 新北投: '北投區',
  奇岩: '北投區', 唭哩岸: '北投區', 石牌: '北投區', 明德: '北投區',
  芝山: '士林區', 士林: '士林區', 劍潭: '士林區',
  圓山: '大同區', 民權西路: '大同區', 雙連: '中山區', 中山: '中山區',
  台北車站: '中正區', 台大醫院: '中正區', 中正紀念堂: '中正區', 東門: '中正區',
  大安森林公園: '大安區', 大安: '大安區', 信義安和: '大安區',
  台北101: '信義區', 世貿: '信義區', 象山: '信義區', 市政府: '信義區', 永春: '信義區',
  松山: '松山區', 南京三民: '松山區', 台北小巨蛋: '松山區', 南京復興: '松山區',
  松江南京: '中山區', 行天宮: '中山區', 中山國小: '中山區', 大直: '中山區', 劍南路: '中山區',
  北門: '大同區', 大橋頭: '大同區',
  西門: '萬華區', 龍山寺: '萬華區',
  小南門: '中正區', 古亭: '中正區', 台電大樓: '中正區', 公館: '中正區', 善導寺: '中正區', 忠孝新生: '中正區',
  萬隆: '文山區', 景美: '文山區', 動物園: '文山區', 萬芳醫院: '文山區',
  大坪林: '新店區', 七張: '新店區', 新店區公所: '新店區', 新店: '新店區',
  頂埔: '土城區', 永寧: '土城區', 土城: '土城區', 海山: '土城區',
  亞東醫院: '板橋區', 府中: '板橋區', 板橋: '板橋區', 新埔: '板橋區', 江子翠: '板橋區',
  忠孝復興: '大安區', 忠孝敦化: '大安區', 國父紀念館: '大安區', 六張犁: '大安區', 科技大樓: '大安區',
  後山埤: '南港區', 昆陽: '南港區', 南港: '南港區', 南港展覽館: '南港區',
  南勢角: '中和區', 景安: '中和區', 永安市場: '中和區', 頂溪: '永和區',
  台北橋: '三重區', 菜寮: '三重區', 三重: '三重區', 先嗇宮: '三重區',
  頭前庄: '新莊區', 新莊: '新莊區', 輔大: '新莊區', 丹鳳: '新莊區', 迴龍: '新莊區',
  徐匯中學: '蘆洲區', 蘆洲: '蘆洲區',
  中山國中: '松山區',
  西湖: '內湖區', 港墘: '內湖區', 文德: '內湖區', 內湖: '內湖區', 東湖: '內湖區',
};

/**
 * 從任意文字中找出第一個命中的「雙北 41 個正式行政區」
 */
export function findOfficialDistrictInText(text = '') {
  const s = String(text || '').replace(/臺/g, '台');
  if (!s) return '';

  // 1. 優先精準比對完整正式區名（如「文山區」「大安區」「汐止區」）
  for (const dist of OFFICIAL_DISTRICTS) {
    if (s.includes(dist)) return dist;
  }

  // 2. 比對「台北市/新北市 + 兩字區名」（如「新北淡水」「台北北投」）
  for (const [stem, dist] of Object.entries(STEM_TO_DISTRICT)) {
    if (new RegExp(`(?:台北市?|新北市?)${stem}`).test(s)) {
      return dist;
    }
  }

  // 3. 比對常見社區 / 地標別名（如「民生社區」「興隆社區」「金龍特區」「北大特區」）
  for (const [alias, dist] of Object.entries(LANDMARK_TO_DISTRICT)) {
    if (s.includes(alias)) return dist;
  }

  // 4. 比對兩字區名（避開常見誤判如「中正路」「中山路」「大同路」「松山機場」等純路名，僅在非路名情境比對）
  for (const [stem, dist] of Object.entries(STEM_TO_DISTRICT)) {
    const re = new RegExp(`(?<![\\u4e00-\\u9fa5])${stem}(?!路|街|大道|巷|弄|橋|站|公園|高中|國中|國小|大學|醫院)`);
    if (re.test(s)) return dist;
  }

  return '';
}

/**
 * 清理因誤抓非正式區名而產生重複前綴的地址字串
 * 例：「台北市宅中央區成功國宅中央區西區 大安區-復興南路二段151巷」
 *   ->「台北市大安區復興南路二段151巷（成功國宅中央區西區）」
 */
export function cleanAddressString(rawAddress = '', officialCity = '', officialDistrict = '', oldDistrict = '') {
  let addr = String(rawAddress || '').replace(/臺/g, '台').trim();
  if (!addr) {
    return `${officialCity}${officialDistrict}`;
  }

  // 若舊 district 是非正式區名且被黏在「城市 + 舊區名」開頭，先將重複的錯誤前綴剝離
  if (oldDistrict && !OFFICIAL_DISTRICT_SET.has(oldDistrict)) {
    const escapedCity = (officialCity || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedOld = oldDistrict.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    addr = addr.replace(new RegExp(`^(?:${escapedCity}|台北市|新北市)?${escapedOld}\\s*`), '').trim();
  }

  // 若地址中包含「社區名稱 正式區名-路段」，整理成「城市+正式區名+路段（社區名稱）」
  if (officialDistrict) {
    const escDist = officialDistrict.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const splitMatch = addr.match(new RegExp(`^(?:台北市|新北市)?(.*?)\\s*${escDist}[-－\\s]+(.+)$`));
    if (splitMatch) {
      const prefix = splitMatch[1].trim();
      const road = splitMatch[2].trim();
      const base = `${officialCity}${officialDistrict}${road}`;
      if (prefix && prefix !== officialDistrict && !road.includes(prefix)) {
        return `${base}（${prefix}）`;
      }
      return base;
    }

    // 單純「正式區名-路段」格式
    addr = addr.replace(new RegExp(`${escDist}[-－]+`), officialDistrict);
  }

  // 確保開頭沒有重複的城市與區名
  if (officialCity && officialDistrict) {
    const prefix = `${officialCity}${officialDistrict}`;
    if (!addr.startsWith(officialCity) && addr.startsWith(officialDistrict)) {
      addr = `${officialCity}${addr}`;
    } else if (!addr.startsWith(officialCity) && !addr.includes(officialDistrict)) {
      addr = `${prefix}${addr}`;
    }
  }

  return addr.replace(/\s+/g, ' ').trim();
}

/**
 * 綜合欄位正規化物件的 city / district / address
 */
export function normalizeLocation({
  city = '',
  district = '',
  address = '',
  title = '',
  mrtStation = '',
  rawText = '',
  fallbackCity = '',
  fallbackDistrict = '',
} = {}) {
  const cleanCityInput = String(city || '').replace(/臺/g, '台').trim();
  const cleanDistInput = String(district || '').replace(/臺/g, '台').trim();
  const cleanAddrInput = String(address || '').replace(/臺/g, '台').trim();

  let officialDistrict = '';

  // 1. 原本的 district 已是正式 41 區之一
  if (OFFICIAL_DISTRICT_SET.has(cleanDistInput)) {
    officialDistrict = cleanDistInput;
  }

  // 2. 從 address 精準尋找正式區名（最可靠，因 591 地址本身含真實「OO區-路名」）
  if (!officialDistrict && cleanAddrInput) {
    officialDistrict = findOfficialDistrictInText(cleanAddrInput);
  }

  // 3. 從原本的非正式 district 別名對照（例：「民生社區」「金龍特區」）
  if (!officialDistrict && cleanDistInput) {
    officialDistrict = findOfficialDistrictInText(cleanDistInput);
  }

  // 4. 從 title / rawText 尋找
  if (!officialDistrict && title) {
    officialDistrict = findOfficialDistrictInText(title);
  }
  if (!officialDistrict && rawText) {
    officialDistrict = findOfficialDistrictInText(rawText);
  }

  // 5. 從捷運站名反推行政區
  if (!officialDistrict && mrtStation) {
    const st = String(mrtStation).replace(/站$/, '').trim();
    if (MRT_STATION_TO_DISTRICT[st]) {
      officialDistrict = MRT_STATION_TO_DISTRICT[st];
    }
  }

  // 6. 使用預設行政區（例如 FB 社團設定檔指定的預設行政區）
  if (!officialDistrict && fallbackDistrict) {
    const fbDist = String(fallbackDistrict).replace(/臺/g, '台').trim();
    if (OFFICIAL_DISTRICT_SET.has(fbDist)) {
      officialDistrict = fbDist;
    } else {
      officialDistrict = findOfficialDistrictInText(fbDist);
    }
  }

  // 依正式行政區決定正確縣市
  let officialCity = '';
  if (officialDistrict && DISTRICT_TO_CITY[officialDistrict]) {
    officialCity = DISTRICT_TO_CITY[officialDistrict];
  } else if (cleanCityInput === '台北市' || cleanCityInput === '新北市') {
    officialCity = cleanCityInput;
  } else if (fallbackCity === '台北市' || fallbackCity === '新北市') {
    officialCity = fallbackCity;
  } else {
    officialCity = cleanCityInput || '';
  }

  const normalizedAddress = cleanAddressString(
    cleanAddrInput,
    officialCity,
    officialDistrict,
    cleanDistInput,
  );

  const changed =
    officialCity !== cleanCityInput ||
    officialDistrict !== cleanDistInput ||
    normalizedAddress !== cleanAddrInput;

  return {
    city: officialCity,
    district: officialDistrict,
    address: normalizedAddress,
    changed,
  };
}

/**
 * 對單筆結構化物件套用位置正規化
 */
export function normalizeListingLocation(listing, fallback = {}) {
  const norm = normalizeLocation({
    city: listing.city,
    district: listing.district,
    address: listing.address,
    title: listing.title,
    mrtStation: listing.mrtStation,
    rawText: listing.rawText || listing.aiSummary || '',
    fallbackCity: fallback.city || '',
    fallbackDistrict: fallback.district || '',
  });

  return {
    ...listing,
    city: norm.city || listing.city,
    district: norm.district || listing.district,
    address: norm.address || listing.address,
  };
}

/**
 * 批次清理並覆寫 data/listings.json 與 docs/data/listings.json
 */
export function normalizeListingsFiles(rootDir = process.cwd()) {
  const listingsPath = path.resolve(rootDir, config.paths.listingsFile);
  const docsListingsPath = path.resolve(rootDir, 'docs/data/listings.json');

  if (!fs.existsSync(listingsPath)) {
    throw new Error(`找不到檔案：${listingsPath}`);
  }

  const payload = JSON.parse(fs.readFileSync(listingsPath, 'utf-8'));
  const listings = Array.isArray(payload.listings) ? payload.listings : [];

  let fixedDistricts = 0;
  let remainingInvalid = 0;
  const fixedSamples = [];

  const cleaned = listings.map((item) => {
    const wasValid = OFFICIAL_DISTRICT_SET.has(item.district);
    const next = normalizeListingLocation(item);
    const isNowValid = OFFICIAL_DISTRICT_SET.has(next.district);

    if (!wasValid && isNowValid) {
      fixedDistricts += 1;
      if (fixedSamples.length < 15) {
        fixedSamples.push(`${item.district || '(空)'} -> ${next.city}${next.district}`);
      }
    } else if (!isNowValid) {
      remainingInvalid += 1;
    }

    return next;
  });

  const nextPayload = {
    ...payload,
    meta: {
      ...(payload.meta || {}),
      totalCount: cleaned.length,
      normalizedAt: new Date().toISOString(),
    },
    listings: cleaned,
  };

  fs.mkdirSync(path.dirname(listingsPath), { recursive: true });
  fs.mkdirSync(path.dirname(docsListingsPath), { recursive: true });
  fs.writeFileSync(listingsPath, JSON.stringify(nextPayload, null, 2), 'utf-8');
  fs.writeFileSync(docsListingsPath, JSON.stringify(nextPayload), 'utf-8');

  return {
    total: cleaned.length,
    fixedDistricts,
    remainingInvalid,
    fixedSamples,
  };
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  const stats = normalizeListingsFiles();
  console.log(`✅ 行政區正規化完成：共 ${stats.total} 筆，修正 ${stats.fixedDistricts} 筆非正式區名，剩餘未對應 ${stats.remainingInvalid} 筆。`);
  if (stats.fixedSamples.length > 0) {
    console.log('   修正範例：');
    for (const s of stats.fixedSamples) console.log(`   - ${s}`);
  }
}
