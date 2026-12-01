/**
 * RENT_RADAR // 雙北多平台租屋監控系統設定檔
 * 所有地理範圍、時間窗、預算、計分權重與爬蟲參數皆可隨時於此修改。
 */

export const GEOGRAPHY = {
  台北市: [
    '中正區', '大同區', '中山區', '松山區', '大安區', '萬華區',
    '信義區', '士林區', '北投區', '內湖區', '南港區', '文山區',
  ],
  新北市: [
    '板橋區', '三重區', '中和區', '永和區', '新莊區', '新店區',
    '土城區', '蘆洲區', '樹林區', '汐止區', '鶯歌區', '三峽區',
    '淡水區', '瑞芳區', '五股區', '泰山區', '林口區', '深坑區',
    '石碇區', '坪林區', '三芝區', '石門區', '八里區', '平溪區',
    '雙溪區', '貢寮區', '金山區', '萬里區', '烏來區',
  ],
};

// 591 縣市與行政區代碼對照（region=1 台北市, region=3 新北市）
export const REGION_CODES_591 = {
  台北市: {
    regionId: 1,
    sections: {
      中正區: 1, 大同區: 2, 中山區: 3, 松山區: 4, 大安區: 5, 萬華區: 6,
      信義區: 7, 士林區: 8, 北投區: 9, 內湖區: 10, 南港區: 11, 文山區: 12,
    },
  },
  新北市: {
    regionId: 3,
    sections: {
      萬里區: 20, 金山區: 21, 板橋區: 26, 汐止區: 27, 深坑區: 28, 石碇區: 29,
      瑞芳區: 30, 平溪區: 31, 雙溪區: 32, 貢寮區: 33, 新店區: 34, 坪林區: 35,
      烏來區: 36, 永和區: 37, 中和區: 38, 土城區: 39, 三峽區: 40, 樹林區: 41,
      鶯歌區: 42, 三重區: 43, 新莊區: 44, 泰山區: 45, 林口區: 46, 蘆洲區: 47,
      五股區: 48, 八里區: 49, 淡水區: 50, 三芝區: 51, 石門區: 52,
    },
  },
};

const config = {
  // === 1. 地理範圍（預設雙北全區 41 區，可自行縮減陣列）===
  cities: ['台北市', '新北市'],
  districts: {
    台北市: [...GEOGRAPHY['台北市']],
    新北市: [...GEOGRAPHY['新北市']],
  },

  // === 2. 時間窗與雙模式抓取策略 ===
  windowDays: 180, // 有效物件時間窗：180 天（半年內）
  scraper: {
    headless: process.env.HEADLESS !== 'false',
    delayMinMs: 2000, // 每頁間隔下限（2 秒）
    delayMaxMs: 4000, // 每頁間隔上限（4 秒）
    navigationTimeoutMs: 30000,
    initMaxPagesPerCity: 30, // 模式 A (--init) 每縣市最大翻頁上限
    updateMaxPagesPerCity: 8, // 模式 B (--update) 每縣市最大翻頁上限
    consecutiveSeenStopThreshold: 5, // 日常增量連續遇到 N 筆未異動舊物件即停止翻頁
    enabledPlatforms: ['591', 'rakuya', 'ddroom', 'housefun'],
  },

  // === 3. 預算與房型設定（不主動排除任何房型、樓層或身分，僅供 AI / 規則提取特徵標籤）===
  filters: {
    maxRent: 15000, // 月租上限（含管理費；若管理費另計且租金 <= maxRent 則保留並標註）
    minRent: 1000,  // 月租下限（可從 1,000 元起篩選）
    includeManagementFeeInLimit: false,
    allowedRoomTypes: ['獨立套房', '分租套房', '整層住家', '雅房', '其他'],
    excludedRoomTypes: [],
    excludedKeywords: [],
    excludeGenderRestricted: false,
    excludeStudentOnly: false,
  },

  // === 4. 計分系統與加分條件權重（底分 40 + 加分最高 50 + CP值/屋況最高 10 = 滿分 100）===
  scoring: {
    baseScore: 40,
    cpMaxBonus: 10,
    maxScore: 100,
  },
  bonusCriteria: {
    可租補: {
      label: '可租補',
      weight: 10,
      keywords: ['可租補', '租屋補助', '租金補貼', '社會住宅', '社宅', '可入籍', '可報稅'],
    },
    台水台電: {
      label: '台水台電',
      weight: 10,
      keywords: ['台水台電', '台/水電', '台水電', '台電計費', '台水計費', '依台電', '照台電', '水電依帳單', '台電'],
    },
    近捷運: {
      label: '近捷運',
      weight: 10,
      maxWalkMinutes: 10,
      mrtLines: ['紅線', '綠線', '藍線', '橘線', '棕線'],
    },
    附陽台: {
      label: '附陽台',
      weight: 7,
      keywords: ['陽台', '獨立陽台', '專屬陽台'],
    },
    獨立洗衣機: {
      label: '獨立洗衣機',
      weight: 7,
      keywords: ['獨立洗衣機', '獨洗', '專屬洗衣機', '個人洗衣機'],
    },
    可開伙: {
      label: '可開伙',
      weight: 6,
      keywords: ['可開伙', '開伙', '流理台', '廚房', '電磁爐', '可炊'],
    },
  },

  // === 5. 跨平台同源合併門檻 ===
  deduplication: {
    maxRentDiff: 1000,
    maxPingDiff: 1.5,
    addressSimilarityThreshold: 0.65,
  },

  // === 6. Gemini AI 設定 ===
  ai: {
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    batchSize: 8,
    temperature: 0.1,
  },

  // === 7. 資料路徑 ===
  paths: {
    seenFile: 'data/seen.json',
    listingsFile: 'data/listings.json',
    favoritesBackupFile: 'data/favorites.json',
  },
};

export default config;
