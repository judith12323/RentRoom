/**
 * Gemini AI 結構化整理、仲介洗版去重、跨平台同源合併與評分模組
 *
 * - 支援直接透過 Node 原生 fetch 呼叫 Gemini REST API（JSON Mode），免額外套件即可運作
 * - 特別強化 FB 社團雜亂貼文的結構化萃取（租金、行政區、地址、坪數、樓層、聯絡方式、加分標籤）
 * - 支援仲介重複洗版折疊（collapseBrokerSpam）與跨平台同源合併（591 + 租租通 + FB社團）
 * - 未設定 GEMINI_API_KEY 時自動降級為內建規則引擎，確保流程穩定執行
 */
import crypto from 'node:crypto';
import config from '../config.js';
import { normalizeLocation } from './location_normalizer.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const MRT_STATION_LINES = {
  // 紅線（淡水信義線 — 北投／淡水主力通勤線）
  淡水: ['紅線'], 紅樹林: ['紅線'], 竹圍: ['紅線'], 關渡: ['紅線'], 忠義: ['紅線'],
  復興崗: ['紅線'], 北投: ['紅線'], 新北投: ['紅線'], 奇岩: ['紅線'], 唭哩岸: ['紅線'],
  石牌: ['紅線'], 明德: ['紅線'], 芝山: ['紅線'], 士林: ['紅線'], 劍潭: ['紅線'],
  圓山: ['紅線'], 民權西路: ['紅線', '橘線'], 雙連: ['紅線'], 中山: ['紅線', '綠線'],
  台北車站: ['紅線', '藍線'], 台大醫院: ['紅線'], 中正紀念堂: ['紅線', '綠線'],
  東門: ['紅線', '橘線'], 大安森林公園: ['紅線'], 大安: ['紅線', '棕線'],
  信義安和: ['紅線'], 台北101: ['紅線'], 世貿: ['紅線'], 象山: ['紅線'],
  // 綠線 / 藍線 / 橘線 / 棕線（保留全雙北支援）
  松山: ['綠線'], 南京三民: ['綠線'], 台北小巨蛋: ['綠線'], 南京復興: ['綠線', '棕線'],
  松江南京: ['綠線', '橘線'], 北門: ['綠線'], 西門: ['綠線', '藍線'], 小南門: ['綠線'],
  古亭: ['綠線', '橘線'], 台電大樓: ['綠線'], 公館: ['綠線'], 萬隆: ['綠線'],
  景美: ['綠線'], 大坪林: ['綠線'], 七張: ['綠線'], 新店區公所: ['綠線'], 新店: ['綠線'],
  頂埔: ['藍線'], 永寧: ['藍線'], 土城: ['藍線'], 海山: ['藍線'], 亞東醫院: ['藍線'],
  府中: ['藍線'], 板橋: ['藍線'], 新埔: ['藍線'], 江子翠: ['藍線'], 龍山寺: ['藍線'],
  善導寺: ['藍線'], 忠孝新生: ['藍線', '橘線'], 忠孝復興: ['藍線', '棕線'],
  忠孝敦化: ['藍線'], 國父紀念館: ['藍線'], 市政府: ['藍線'], 永春: ['藍線'],
  後山埤: ['藍線'], 昆陽: ['藍線'], 南港: ['藍線'], 南港展覽館: ['藍線', '棕線'],
  南勢角: ['橘線'], 景安: ['橘線'], 永安市場: ['橘線'], 頂溪: ['橘線'],
  行天宮: ['橘線'], 中山國小: ['橘線'], 大橋頭: ['橘線'], 台北橋: ['橘線'],
  菜寮: ['橘線'], 三重: ['橘線'], 先嗇宮: ['橘線'], 頭前庄: ['橘線'], 新莊: ['橘線'],
  輔大: ['橘線'], 丹鳳: ['橘線'], 迴龍: ['橘線'], 徐匯中學: ['橘線'], 蘆洲: ['橘線'],
  動物園: ['棕線'], 萬芳醫院: ['棕線'], 六張犁: ['棕線'], 科技大樓: ['棕線'],
  中山國中: ['棕線'], 大直: ['棕線'], 劍南路: ['棕線'], 西湖: ['棕線'],
  港墘: ['棕線'], 文德: ['棕線'], 內湖: ['棕線'], 東湖: ['棕線'],
};

export function extractMrtInfo(text = '') {
  const normalized = String(text || '').replace(/臺/g, '台');
  let station = '';
  let lines = [];

  for (const [st, stLines] of Object.entries(MRT_STATION_LINES)) {
    if (normalized.includes(st)) {
      station = st;
      lines = [...stLines];
      break;
    }
  }

  if (!station) {
    const m = normalized.match(/(?:捷運|距)([\u4e00-\u9fa5A-Za-z0-9]{2,6})站/);
    if (m) station = m[1];
  }

  let walkMinutes = null;
  const minMatch = normalized.match(/(?:步行|走路|距|約)\s*(?:約)?\s*(\d{1,2})\s*分鐘/);
  if (minMatch) {
    walkMinutes = Number(minMatch[1]);
  } else {
    const meterMatch = normalized.match(/(\d{2,4})\s*(?:公尺|米|m)\b/i);
    if (meterMatch) {
      walkMinutes = Math.max(1, Math.round(Number(meterMatch[1]) / 80));
    }
  }

  const maxWalk = config.bonusCriteria?.近捷運?.maxWalkMinutes ?? 10;
  const isNearMrt = Boolean(
    station && (walkMinutes === null ? /近捷運|捷運旁|站/.test(normalized) : walkMinutes <= maxWalk),
  );

  return { station, lines, walkMinutes, isNearMrt };
}

/**
 * 透明計分公式：底分 40 + 6 大加分條件（最高 50）+ CP 值與屋況加權（最高 10）= 滿分 100
 */
export function calculateRuleScore(item, bonusTags = []) {
  let score = config.scoring?.baseScore ?? 40;

  const tagSet = new Set(bonusTags);
  for (const [key, rule] of Object.entries(config.bonusCriteria)) {
    if (tagSet.has(key) || tagSet.has(rule.label)) {
      score += rule.weight;
    }
  }

  const maxCp = config.scoring?.cpMaxBonus ?? 10;
  let cpBonus = 0;
  if (item.rent > 0 && item.rent <= config.filters.maxRent) {
    const savingRatio = (config.filters.maxRent - item.rent) / config.filters.maxRent;
    cpBonus += Math.round(savingRatio * 6);
  }
  if (item.roomType === '整層住家' || (item.ping && item.ping >= 10)) cpBonus += 2;
  if (item.priceChanged && item.previousRent && item.rent < item.previousRent) cpBonus += 2;
  score += Math.min(maxCp, cpBonus);

  return Math.min(config.scoring?.maxScore ?? 100, Math.max(0, score));
}

/**
 * 規則引擎：特徵提取與彈性過濾（尊重 config.filters 設定，若排除清單為空則全部保留）
 */
export function extractListingFeatures(item) {
  const fullText = [
    item.title,
    item.roomType,
    item.floorText,
    item.address,
    item.mrtText,
    Array.isArray(item.tags) ? item.tags.join(' ') : '',
    item.rawText,
  ]
    .filter(Boolean)
    .join(' ');

  // 針對 FB 社團貼文做規則層預篩：剔除求租文、已出租文、純廣告文
  let pass = true;
  let rejectReason = '';
  let postType = 'rental_offer';

  if (item.platform === 'fb') {
    const fbBody = `${item.title || ''} ${item.rawText || ''}`;
    if (/(?:已出租|已租出|已成交|租出去了|已收訂|已下架|感謝社團.*已租|此房已租)/.test(fbBody)) {
      pass = false;
      postType = 'rented_out';
      rejectReason = '已出租/已成交貼文';
    } else if (
      /(?:^|\n|\s)(?:【?求租】?|【?徵租】?|【?徵房】?|想找房|想租|誠徵.*(?:套房|雅房|整層|兩房|三房)|預算.*(?:求租|找房|徵)|尋租)/.test(
        fbBody,
      ) &&
      !/(?:出租|招租|屋主自租|代租|可入住)/.test(fbBody)
    ) {
      pass = false;
      postType = 'seeking';
      rejectReason = '求租/找房貼文';
    } else if (
      /(?:搬家公司|冷氣清洗|貸款|二胎|借錢|急徵員工|徵才|高薪兼職|代購|團購|課程招生|出售二手|免費估價)/.test(fbBody) &&
      !/(?:月租|租金|押金|看房|獨立套房|整層住家)/.test(fbBody)
    ) {
      pass = false;
      postType = 'ad_or_irrelevant';
      rejectReason = '非租屋廣告文';
    }
  }

  // 尊重 config.filters.excludedKeywords / excludedRoomTypes（若使用者日後想加回硬性排除）
  if (pass && Array.isArray(config.filters.excludedRoomTypes) && config.filters.excludedRoomTypes.includes(item.roomType)) {
    pass = false;
    rejectReason = `排除房型：${item.roomType}`;
  }
  if (pass && Array.isArray(config.filters.excludedKeywords) && config.filters.excludedKeywords.length > 0) {
    const sanitized = fullText.replace(/非頂加|非頂樓加蓋|有對外窗|非凶宅|不限男女|男女皆可/g, '');
    for (const kw of config.filters.excludedKeywords) {
      if (sanitized.includes(kw)) {
        pass = false;
        rejectReason = `命中排除條件：${kw}`;
        break;
      }
    }
  }

  const bonusTags = [];
  for (const [key, rule] of Object.entries(config.bonusCriteria)) {
    if (key === '近捷運') continue;
    if (Array.isArray(rule.keywords) && rule.keywords.some((kw) => fullText.includes(kw))) {
      bonusTags.push(rule.label);
    }
  }

  const mrt = extractMrtInfo(`${item.mrtText || ''} ${fullText}`);
  if (mrt.isNearMrt) bonusTags.push('近捷運');

  // 特徵註記（僅標示、不主動排除）
  const featureNotes = [];
  if (/頂樓加蓋|頂加/.test(fullText) && !/非頂加|非頂樓加蓋/.test(fullText)) featureNotes.push('頂樓加蓋');
  if (/\bB[1-3]\b|地下室|地下[一二三123]樓/i.test(`${item.floorText || ''} ${item.title || ''}`)) featureNotes.push('地下室');
  if (/無對外窗|無窗|暗房/.test(fullText) && !/有對外窗/.test(fullText)) featureNotes.push('無對外窗');
  if (/木板隔間/.test(fullText)) featureNotes.push('木板隔間');

  let identityNote = '未特別限制';
  if (/限女|僅限女性|限女性|限女生/.test(fullText) && !/不限男女|男女皆可/.test(fullText)) {
    identityNote = '限女性';
  } else if (/限男|僅限男性/.test(fullText) && !/不限男女|男女皆可/.test(fullText)) {
    identityNote = '限男性';
  } else if (/限學生|僅限學生/.test(fullText)) {
    identityNote = '限學生';
  } else if (/男女皆可|男女不拘|不限男女|不限性別/.test(fullText)) {
    identityNote = '男女皆可';
  } else if (/上班族|正職/.test(fullText)) {
    identityNote = '偏好上班族';
  }

  const contactMatch = fullText.match(/(?:LINE|line|賴|電話|手機|聯絡|☎)[^\n，。|]{2,26}|09\d{2}[-\s]?\d{3}[-\s]?\d{3}/i);
  const contactInfo = item.contactInfo || (contactMatch ? contactMatch[0].trim() : '');
  const isBroker = Boolean(item.isBroker || /仲介|房屋|不動產|經紀|代管|服務費/.test(fullText));

  const uniqueBonus = [...new Set(bonusTags)];
  const aiScore = pass ? calculateRuleScore(item, uniqueBonus) : 0;

  const summaryParts = [];
  if (uniqueBonus.length > 0) summaryParts.push(`符合：${uniqueBonus.join('、')}`);
  if (mrt.station) {
    const lineStr = mrt.lines.length ? `(${mrt.lines.join('/')})` : '';
    const minStr = mrt.walkMinutes ? `步行約${mrt.walkMinutes}分` : '近站';
    summaryParts.push(`捷運${mrt.station}站${lineStr}${minStr}`);
  }
  if (featureNotes.length > 0) summaryParts.push(`特徵註記：${featureNotes.join('、')}`);
  if (contactInfo) summaryParts.push(`聯絡：${contactInfo}`);

  const normLoc = normalizeLocation({
    city: item.city,
    district: item.district,
    address: item.address,
    title: item.title,
    mrtStation: mrt.station,
    rawText: fullText,
    fallbackCity: item.defaultCity || '',
    fallbackDistrict: item.defaultDistrict || '',
  });

  return {
    pass,
    postType,
    rejectReason,
    title: item.title,
    city: normLoc.city || item.city,
    district: normLoc.district || item.district,
    address: normLoc.address || item.address,
    rent: item.rent,
    ping: item.ping,
    floorText: item.floorText,
    roomType: item.roomType,
    contactInfo,
    isBroker,
    isBrokerSpam: postType === 'ad_or_irrelevant',
    bonusTags: uniqueBonus,
    featureNotes,
    mrtStation: mrt.station || '',
    mrtLines: mrt.lines || [],
    mrtWalkMinutes: mrt.walkMinutes,
    identityNote,
    aiScore,
    aiSummary:
      summaryParts.join('；') ||
      `${normLoc.district || normLoc.city || item.district || item.city}${item.roomType || '物件'}，月租 $${Number(item.rent || 0).toLocaleString('zh-TW')}。`,
  };
}

/**
 * 呼叫 Gemini REST API 進行批次結構化整理、FB 貼文萃取與仲介洗版判定
 */
async function callGeminiBatch(batch) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') return null;

  const model = config.ai.model || 'gemini-2.5-flash';
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const excludedNote =
    config.filters.excludedKeywords?.length > 0
      ? `若命中以下排除關鍵字則 pass=false：${config.filters.excludedKeywords.join('、')}`
      : '目前不主動排除任何房型、樓層或身分限制（pass 預設為 true，僅需針對純無關廣告/求租文/仲介重複洗版設 isBrokerSpam=true）。';

  const payload = batch.map((item) => ({
    key: item.uniqueKey,
    platform: item.platformLabel,
    title: item.title,
    city: item.city,
    district: item.district,
    address: item.address,
    rent: item.rent,
    roomType: item.roomType,
    ping: item.ping,
    floorText: item.floorText,
    rawText: item.rawText,
  }));

  const prompt = `你是台灣雙北租屋資訊結構化專家。請將以下這批來自 591、樂屋網、租租通、好房網或 FB 租屋社團的原始資料整理成標準 JSON Array。

【規則】
1. ${excludedNote}
2. 嚴格過濾非有效出租貼文：
   - 若為「求租文 / 徵房文 / 找房文」（房客發問找房子）：設 postType="seeking", pass=false, rejectReason="求租文"。
   - 若為「已出租 / 已成交 / 租出去了 / 已收訂」：設 postType="rented_out", pass=false, rejectReason="已出租"。
   - 若為「純廣告文 / 搬家清潔貸款買賣 / 與租屋無關 / 仲介純招生洗版廣告」：設 postType="ad_or_irrelevant", isBrokerSpam=true, pass=false, rejectReason="廣告文"。
   - 僅當為真實招租中的出租物件時，設 postType="rental_offer", pass=true。
3. 若為 FB 社團雜亂貼文，請從 rawText 精準萃取出：乾淨標題(title)、縣市(city：台北市或新北市)、正式行政區(district：必須是雙北 41 個正式行政區之一，嚴禁填社區名或特區名，若貼文未提則沿用輸入的預設區域)、路段地址(address)、月租整數(rent)、坪數(ping)、樓層(floorText)、房型(roomType)、聯絡方式(contactInfo，如 LINE/電話)。
4. bonusTags 僅能從以下 6 個字串挑選：["可租補", "台水台電", "近捷運", "附陽台", "獨立洗衣機", "可開伙"]。
5. featureNotes 僅標註不排除：["頂樓加蓋", "地下室", "無對外窗", "木板隔間"]。
6. aiScore（0~100 整數）：基礎 40 分 + 可租補10 + 台水台電10 + 近捷運10 + 附陽台7 + 獨立洗衣機7 + 可開伙6 + CP值屋況 0~10 分。

回傳 JSON Array，每筆格式：
{
  "key": "輸入的 key",
  "postType": "rental_offer",
  "pass": true,
  "rejectReason": "",
  "isBrokerSpam": false,
  "title": "精簡標題",
  "city": "台北市或新北市",
  "district": "雙北41個正式行政區之一，如 深坑區 / 瑞芳區 / 大安區",
  "address": "完整路段地址",
  "rent": 12000,
  "ping": 8.5,
  "floorText": "3F/5F",
  "roomType": "獨立套房/分租套房/整層住家/雅房/其他",
  "contactInfo": "LINE 或電話（無則空字串）",
  "bonusTags": [],
  "featureNotes": [],
  "mrtStation": "最近捷運站名（不含站字）",
  "mrtLines": ["紅線"],
  "mrtWalkMinutes": 6,
  "identityNote": "男女皆可/限女性/限學生/未特別限制",
  "aiScore": 75,
  "aiSummary": "30字內重點評語"
}

輸入資料：
${JSON.stringify(payload)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: config.ai.temperature ?? 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) return null;
  return JSON.parse(text);
}

/**
 * 批次分析（有 GEMINI_API_KEY 時走 Gemini API，未設定或異常時自動降級規則引擎）
 */
export async function analyzeListingsBatch(rawItems = [], { logger = console } = {}) {
  const resultMap = new Map();
  if (rawItems.length === 0) return resultMap;

  const hasApiKey =
    Boolean(process.env.GEMINI_API_KEY) &&
    process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here';

  // 先用規則引擎算好基準結果
  const baseResults = new Map();
  for (const item of rawItems) {
    baseResults.set(item.uniqueKey, extractListingFeatures(item));
  }

  if (!hasApiKey) {
    logger.log(`[AI] 未設定 GEMINI_API_KEY，使用內建規則引擎完成 ${rawItems.length} 筆結構化解析與評分。`);
    return baseResults;
  }

  const batchSize = config.ai.batchSize || 8;
  const allowedBonus = new Set(Object.keys(config.bonusCriteria));

  for (let i = 0; i < rawItems.length; i += batchSize) {
    const batch = rawItems.slice(i, i + batchSize);
    try {
      const parsed = await callGeminiBatch(batch);
      const list = Array.isArray(parsed) ? parsed : parsed?.items || [];
      const byKey = new Map(list.map((r) => [r.key, r]));

      for (const item of batch) {
        const base = baseResults.get(item.uniqueKey);
        const ai = byKey.get(item.uniqueKey);
        if (!ai) {
          resultMap.set(item.uniqueKey, base);
          continue;
        }
        const mergedBonus = [
          ...new Set([
            ...base.bonusTags,
            ...(Array.isArray(ai.bonusTags) ? ai.bonusTags.filter((t) => allowedBonus.has(t)) : []),
          ]),
        ];
        const postType = ai.postType || base.postType || 'rental_offer';
        const isOffer = postType === 'rental_offer';
        const normLoc = normalizeLocation({
          city: ai.city || base.city,
          district: ai.district || base.district,
          address: ai.address || base.address,
          title: ai.title || base.title,
          mrtStation: ai.mrtStation || base.mrtStation,
          rawText: item.rawText,
          fallbackCity: item.defaultCity || item.city,
          fallbackDistrict: item.defaultDistrict || item.district,
        });
        resultMap.set(item.uniqueKey, {
          ...base,
          postType,
          pass: ai.pass !== false && !ai.isBrokerSpam && isOffer,
          rejectReason: ai.rejectReason || (!isOffer ? postType : base.rejectReason),
          isBrokerSpam: Boolean(ai.isBrokerSpam || postType === 'ad_or_irrelevant'),
          title: ai.title || base.title,
          city: normLoc.city || ai.city || base.city,
          district: normLoc.district || ai.district || base.district,
          address: normLoc.address || ai.address || base.address,
          rent: typeof ai.rent === 'number' && ai.rent > 0 ? ai.rent : base.rent,
          ping: typeof ai.ping === 'number' && ai.ping > 0 ? ai.ping : base.ping,
          floorText: ai.floorText || base.floorText,
          roomType: ai.roomType || base.roomType,
          contactInfo: ai.contactInfo || base.contactInfo,
          bonusTags: mergedBonus,
          featureNotes: [...new Set([...base.featureNotes, ...(Array.isArray(ai.featureNotes) ? ai.featureNotes : [])])],
          mrtStation: ai.mrtStation || base.mrtStation,
          mrtLines: Array.isArray(ai.mrtLines) && ai.mrtLines.length > 0 ? ai.mrtLines : base.mrtLines,
          mrtWalkMinutes: typeof ai.mrtWalkMinutes === 'number' ? ai.mrtWalkMinutes : base.mrtWalkMinutes,
          identityNote: ai.identityNote || base.identityNote,
          aiScore: typeof ai.aiScore === 'number' ? Math.min(100, Math.max(0, Math.round(ai.aiScore))) : base.aiScore,
          aiSummary: ai.aiSummary || base.aiSummary,
        });
      }
      logger.log(`[AI] Gemini API 完成批次 ${Math.floor(i / batchSize) + 1} (${batch.length} 筆)`);
    } catch (err) {
      logger.warn(`[AI] Gemini 批次分析失敗，改用規則引擎：${err.message}`);
      for (const item of batch) {
        resultMap.set(item.uniqueKey, baseResults.get(item.uniqueKey));
      }
    }
  }

  return resultMap;
}

export function buildStructuredListing(raw, features = extractListingFeatures(raw)) {
  const normLoc = normalizeLocation({
    city: features.city || raw.city,
    district: features.district || raw.district,
    address: features.address || raw.address,
    title: features.title || raw.title,
    mrtStation: features.mrtStation,
    rawText: raw.rawText || '',
    fallbackCity: raw.defaultCity || raw.city,
    fallbackDistrict: raw.defaultDistrict || raw.district,
  });

  const city = normLoc.city || features.city || raw.city || '';
  const district = normLoc.district || features.district || raw.district || '';
  const address = normLoc.address || features.address || raw.address || `${city}${district}`;

  const seed = `${city}|${district}|${address || raw.title}|${raw.externalId}`;
  const id = `rr_${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 10)}`;

  return {
    id,
    title: features.title || raw.title || '未命名物件',
    city,
    district,
    address,
    rent: Number(features.rent || raw.rent || 0),
    previousRent: raw.previousRent || null,
    priceChanged: Boolean(raw.priceChanged),
    managementFee: raw.managementFee ?? null,
    managementFeeNote: raw.managementFeeNote || '未標註',
    roomType: features.roomType || raw.roomType || '其他',
    ping: features.ping ?? raw.ping ?? null,
    floorText: features.floorText || raw.floorText || '未標註',
    mrtStation: features.mrtStation || '',
    mrtLines: features.mrtLines || [],
    mrtWalkMinutes: features.mrtWalkMinutes ?? null,
    bonusTags: features.bonusTags || [],
    featureNotes: features.featureNotes || [],
    contactInfo: features.contactInfo || raw.contactInfo || '',
    isBroker: Boolean(features.isBroker || raw.isBroker),
    identityNote: features.identityNote || '未特別限制',
    aiScore: features.aiScore ?? 40,
    aiSummary: features.aiSummary || '',
    imageUrl: raw.imageUrl || '',
    updatedAt: raw.updatedAt || new Date().toISOString(),
    updatedText: raw.updatedText || '近期更新',
    status: 'active',
    sources: [
      {
        platform: raw.platform || '591',
        platformLabel: raw.platformLabel || '591',
        externalId: String(raw.externalId || ''),
        url: raw.url || '',
        rent: Number(features.rent || raw.rent || 0),
        updatedAt: raw.updatedAt || new Date().toISOString(),
      },
    ],
  };
}

function normalizeAddr(s = '') {
  return String(s)
    .replace(/臺/g, '台')
    .replace(/\s+/g, '')
    .replace(/一段/g, '1段')
    .replace(/二段/g, '2段')
    .replace(/三段/g, '3段')
    .replace(/四段/g, '4段')
    .replace(/（.*?）|\(.*?\)/g, '');
}

/**
 * 跨平台同源合併 + 仲介重複洗版折疊
 */
export function deduplicateCrossPlatform(listings = []) {
  const merged = [];
  let brokerSpamCollapsed = 0;

  for (const item of listings) {
    const incomingSrc = item.sources?.[0];

    // 1. 同平台同 ID 直接更新合併
    let existing = merged.find((m) =>
      (m.sources || []).some(
        (s) =>
          incomingSrc &&
          s.platform === incomingSrc.platform &&
          s.externalId === incomingSrc.externalId,
      ),
    );

    // 1b. 同為 FB 社團跨社團重複貼文折疊（同區 + 同租金 + 同標題視為同一物件，合併多個社團連結）
    if (!existing && incomingSrc?.platform === 'fb') {
      const cleanTitle = (item.title || '').replace(/\s+/g, '');
      if (cleanTitle.length >= 8) {
        existing = merged.find(
          (m) =>
            (m.sources || []).some((s) => s.platform === 'fb') &&
            m.district === item.district &&
            m.rent === item.rent &&
            (m.title || '').replace(/\s+/g, '') === cleanTitle,
        );
      }
    }

    // 2. 跨平台同源比對（不同平台：例如 591 + 租租通 + FB社團）
    if (!existing && incomingSrc) {
      existing = merged.find((m) => {
        const hasSamePlatform = (m.sources || []).some((s) => s.platform === incomingSrc.platform);
        if (hasSamePlatform) return false;
        if (m.city !== item.city || m.district !== item.district) return false;
        if (Math.abs((m.rent || 0) - (item.rent || 0)) > config.deduplication.maxRentDiff) return false;
        if (m.ping && item.ping && Math.abs(m.ping - item.ping) > config.deduplication.maxPingDiff) return false;
        const a1 = normalizeAddr(m.address);
        const a2 = normalizeAddr(item.address);
        return a1.length >= 7 && (a1 === a2 || a1.includes(a2) || a2.includes(a1));
      });
    }

    // 3. 仲介重複洗版折疊（同平台同地址 + 同租金 + 同坪數 + 同標題或同仲介聯絡方式）
    if (!existing && config.deduplication.collapseBrokerSpam && item.isBroker) {
      const spamDup = merged.find((m) => {
        if (!m.isBroker) return false;
        if (m.district !== item.district || m.rent !== item.rent) return false;
        if (m.ping && item.ping && Math.abs(m.ping - item.ping) > 0.3) return false;
        const sameAddr = normalizeAddr(m.address).length >= 7 && normalizeAddr(m.address) === normalizeAddr(item.address);
        const sameTitle = m.title.replace(/\s+/g, '') === item.title.replace(/\s+/g, '');
        return sameAddr && (sameTitle || (m.floorText === item.floorText && m.roomType === item.roomType));
      });
      if (spamDup) {
        brokerSpamCollapsed += 1;
        continue;
      }
    }

    if (existing) {
      const srcMap = new Map(
        [...(existing.sources || []), ...(item.sources || [])].map((s) => [
          `${s.platform}:${s.externalId}`,
          s,
        ]),
      );
      existing.sources = [...srcMap.values()].sort((a, b) => a.rent - b.rent);
      existing.bonusTags = [...new Set([...(existing.bonusTags || []), ...(item.bonusTags || [])])];
      existing.featureNotes = [...new Set([...(existing.featureNotes || []), ...(item.featureNotes || [])])];
      existing.rent = Math.min(existing.rent, item.rent);
      existing.aiScore = Math.max(existing.aiScore || 0, item.aiScore || 0);
      if (!existing.contactInfo && item.contactInfo) existing.contactInfo = item.contactInfo;
      if (!existing.mrtStation && item.mrtStation) {
        existing.mrtStation = item.mrtStation;
        existing.mrtLines = item.mrtLines;
        existing.mrtWalkMinutes = item.mrtWalkMinutes;
      }
    } else {
      merged.push({ ...item, sources: [...(item.sources || [])] });
    }
  }

  if (brokerSpamCollapsed > 0) {
    console.log(`[去重] 已折疊 ${brokerSpamCollapsed} 筆仲介重複洗版物件`);
  }
  return merged;
}
