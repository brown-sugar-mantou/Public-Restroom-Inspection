// 公廁名冊來源：共用試算表（唯讀，本程式只讀取、不會寫入）
const SHEET_ID = '1yajz3B7LUmPCE59mFoxSQb-RLL2IZ-B-A9SDuTMAh4o';
const TOILET_SHEET_NAME = '115年列管公廁';
const TOILET_SHEET_GID = 505089128; // 分頁改名時，改用 gid 找回
const TOILET_CACHE_META_KEY = 'TOILET_MASTER_META_V3';

/**
 * 處理 GET 請求：
 * - 若帶有 ?action=init，回傳公廁名冊 JSON（供 GitHub Pages 前端呼叫）
 * - 若無參數，回傳原本的 HtmlService 頁面（相容舊版 GAS 網址直接開啟）
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = params.action;
  const page = params.page;

  if (action === 'init' || action === 'toilets') {
    return createJsonResponse({
      success: true,
      toilets: getToiletList(params.force === '1')
    });
  }

  if (action === 'typecheck') return createJsonResponse(getToiletTypeDiagnostics());

  if (page === 'manifest') return getManifest();
  if (page === 'sw') return getServiceWorker();

  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('公廁巡檢')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * 處理 POST 請求（供 GitHub Pages 透過 fetch 跨域上傳照片與請求資料）
 * 使用 text/plain 接收 JSON 字串，避開 iOS Safari CORS preflight (OPTIONS) 阻擋問題
 */
function doPost(e) {
  try {
    const rawData = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(rawData);
    const action = body.action || 'uploadDataBatch';

    if (action === 'uploadDataBatch') {
      const result = uploadDataBatch(body.payload || body);
      return createJsonResponse(result);
    }

    if (action === 'init') {
      return createJsonResponse({
        success: true,
        toilets: getToiletList(Boolean(body.payload && body.payload.force))
      });
    }

    return createJsonResponse({ success: false, message: '未知的 action: ' + action });
  } catch (err) {
    console.error('doPost Error:', err);
    return createJsonResponse({
      success: false,
      message: 'POST 解析或執行錯誤：' + (err && err.message ? err.message : String(err))
    });
  }
}

function createJsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getManifest() {
  const manifest = {
    name: "公廁巡檢工具",
    short_name: "公廁巡檢",
    start_url: ScriptApp.getService().getUrl(),
    display: "standalone",
    background_color: "#FFFFFF",
    theme_color: "#FFFFFF",
    description: "南投縣公廁巡檢拍照上傳工具",
    icons: [
      { src: "https://img.icons8.com/clouds/100/000000/toilet.png", sizes: "100x100", type: "image/png" },
      { src: "https://img.icons8.com/clouds/192/000000/toilet.png", sizes: "192x192", type: "image/png" },
      { src: "https://img.icons8.com/clouds/512/000000/toilet.png", sizes: "512x512", type: "image/png" }
    ]
  };
  return ContentService.createTextOutput(JSON.stringify(manifest)).setMimeType(ContentService.MimeType.JSON);
}

function getServiceWorker() {
  const swCode = `
    const CACHE_NAME = 'toilet-inspect-clear-v99';
    self.addEventListener('install', e => { self.skipWaiting(); });
    self.addEventListener('activate', e => {
      e.waitUntil(
        caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k))))
          .then(() => self.clients.claim())
      );
    });
  `;
  return ContentService.createTextOutput(swCode).setMimeType(ContentService.MimeType.JAVASCRIPT);
}

/**
 * 依第一列標題找出各欄位位置；標題認不出來時退回 A~E 欄固定順序
 * （類型、鄉鎮、編號、名稱、單位）。
 */
function detectToiletColumns(headerRow) {
  const rules = [
    ['id', /編號|代碼|代號/],
    ['township', /鄉鎮|行政區|鄉鎮市/],
    ['type', /類型|類別|種類/],
    ['unit', /單位|機關|管理/],
    ['name', /名稱|名字/]
  ];
  const map = {};
  const used = {};
  rules.forEach(([field, re]) => {
    for (let c = 0; c < headerRow.length; c++) {
      if (!used[c] && re.test(String(headerRow[c]))) {
        map[field] = c;
        used[c] = true;
        break;
      }
    }
  });
  // 必要欄位：鄉鎮市、公廁名稱。共用表沒有「類型」欄時，類型改由底色判斷。
  if (map.township !== undefined && map.name !== undefined) {
    if (map.type === undefined) map.type = -1;
    if (map.id === undefined) map.id = -1;
    if (map.unit === undefined) map.unit = -1;
    return map;
  }
  console.warn('公廁名冊標題無法辨識，改用 A~E 欄固定順序。標題：' + JSON.stringify(headerRow));
  return { type: 0, township: 1, id: 2, name: 3, unit: 4 };
}

/**
 * 由底色判斷公廁類型：紫底＝重點公廁、紅底＝優等公廁、其他（白、黃、無色）＝列管公廁。
 * 以色相判斷，淺紫、深紫、淺紅、深紅都能辨識；灰白、黃、橘、藍一律不算。
 */
function classifyBackground(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
  if (!m) return '';
  const r = parseInt(m[1], 16) / 255, g = parseInt(m[2], 16) / 255, b = parseInt(m[3], 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return '';
  const sat = d / (1 - Math.abs(2 * l - 1));
  if (sat < 0.12 || l > 0.97 || l < 0.1) return '';
  let h;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h <= 20 || h >= 340) return '優等公廁';
  if (h >= 240 && h <= 335) return '重點公廁';
  return '';
}

// 類型判斷優先順序：公廁編號格為紫（重點）或紅（優等）時以編號為準；
// 編號格沒有紫紅色，再看公廁名稱格；都沒有（白、黃、無色）＝列管公廁
function typeFromBackgrounds(idHex, nameHex) {
  return classifyBackground(idHex) || classifyBackground(nameHex) || '列管公廁';
}

/** 檢查用：?action=typecheck 回傳各類型數量，以及每欄出現過的底色，確認顏色有被正確讀到 */
function columnLetter(i) {
  let n = i + 1, out = '';
  while (n > 0) { const m = (n - 1) % 26; out = String.fromCharCode(65 + m) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

function getToiletTypeDiagnostics() {
  const sheet = findToiletSheet(SpreadsheetApp.openById(SHEET_ID));
  if (!sheet) return { success: false, message: '找不到名冊分頁' };
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(sheet.getLastColumn(), 5);
  const range = sheet.getRange(1, 1, lastRow, lastCol);
  const values = range.getValues();
  const bgs = range.getBackgrounds();
  const col = detectToiletColumns(values[0]);
  const colors = {};
  const counts = { '重點公廁': 0, '優等公廁': 0, '列管公廁': 0 };
  const mismatch = []; // 別的欄有紫／紅，但最後判定不同的列
  const skipped = [];  // 鄉鎮市或名稱空白、被名冊略過的列
  for (let ri = 1; ri < bgs.length; ri++) {
    const row = bgs[ri];
    const final = typeFromBackgrounds(col.id >= 0 ? row[col.id] : '', row[col.name]);
    counts[final]++;
    const others = [];
    for (let ci = 0; ci < row.length; ci++) {
      const hex = row[ci];
      if (hex && hex !== '#ffffff') {
        const key = columnLetter(ci) + ' ' + hex + ' → ' + (classifyBackground(hex) || '不算');
        colors[key] = (colors[key] || 0) + 1;
      }
      const t = classifyBackground(hex);
      if (t && t !== final) others.push(columnLetter(ci) + ':' + t);
    }
    if (others.length && mismatch.length < 60) mismatch.push({ row: ri + 1, 判定: final, 其他欄: others.join(',') });
    if ((!String(values[ri][col.township]).trim() || !String(values[ri][col.name]).trim()) && skipped.length < 60) {
      skipped.push(ri + 1);
    }
  }
  return {
    success: true, rows: lastRow - 1,
    idColumn: col.id >= 0 ? columnLetter(col.id) : '', nameColumn: columnLetter(col.name),
    counts: counts, mismatch: mismatch, skippedRows: skipped, colors: colors
  };
}

function findToiletSheet(ss) {
  const byName = ss.getSheetByName(TOILET_SHEET_NAME);
  if (byName) return byName;
  return ss.getSheets().find(s => s.getSheetId() === TOILET_SHEET_GID) || null;
}

function clearToiletCache() {
  const cache = CacheService.getScriptCache();
  const keys = [TOILET_CACHE_META_KEY, 'TOILET_MASTER_META_V2', 'TOILET_MASTER_DATA'];
  for (let i = 0; i < 30; i++) keys.push('TOILET_CHUNK_' + i);
  cache.removeAll(keys);
}

/**
 * 公廁名冊讀取（唯讀）。force=true 時先清除快取，直接重讀試算表。
 * 使用分塊快取突破 CacheService 單一 Key 100KB 限制，快取 6 小時。
 */
function getToiletList(force) {
  const cache = CacheService.getScriptCache();
  if (force) clearToiletCache();
  const metaStr = force ? null : cache.get(TOILET_CACHE_META_KEY);

  if (metaStr) {
    try {
      const chunkCount = parseInt(metaStr, 10);
      const keys = [];
      for (let i = 0; i < chunkCount; i++) keys.push('TOILET_CHUNK_' + i);
      const chunksObj = cache.getAll(keys);
      let combined = '';
      let allFound = true;
      for (let i = 0; i < chunkCount; i++) {
        if (!chunksObj['TOILET_CHUNK_' + i]) {
          allFound = false;
          break;
        }
        combined += chunksObj['TOILET_CHUNK_' + i];
      }
      if (allFound && combined) {
        return JSON.parse(combined);
      }
    } catch (e) {
      console.warn('分塊快取解析失敗，重新讀取試算表:', e);
    }
  }

  const sheet = findToiletSheet(SpreadsheetApp.openById(SHEET_ID));
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(sheet.getLastColumn(), 5);
  if (lastRow < 2) return [];
  const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const col = detectToiletColumns(values[0]);
  const cell = (row, idx) => (idx >= 0 ? String(row[idx] === undefined || row[idx] === null ? '' : row[idx]).trim() : '');

  // 沒有類型欄時，改由底色判斷：公廁編號格優先，其次公廁名稱格（紫＝重點、紅＝優等、其餘＝列管）
  let bgs = null;
  if (col.type < 0) {
    bgs = sheet.getRange(2, 1, lastRow - 1, Math.max(col.id, col.name) + 1).getBackgrounds();
  }
  const filteredData = values.slice(1)
    .map((row, i) => [bgs ? typeFromBackgrounds(col.id >= 0 ? bgs[i][col.id] : '', bgs[i][col.name]) : cell(row, col.type), cell(row, col.township), cell(row, col.id), cell(row, col.name), cell(row, col.unit)])
    .filter(r => r[0] && r[1] && r[3]);

  try {
    const jsonStr = JSON.stringify(filteredData);
    const CHUNK_SIZE = 45000; // 安全低於 100KB 上限
    const chunkCount = Math.ceil(jsonStr.length / CHUNK_SIZE);
    const toPut = {};
    toPut[TOILET_CACHE_META_KEY] = String(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      toPut['TOILET_CHUNK_' + i] = jsonStr.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    }
    cache.putAll(toPut, 21600);
  } catch (e) {
    console.warn('寫入分塊快取失敗:', e);
  }

  return filteredData;
}

function sanitize(name) {
  return String(name || '').replace(/[\\\/\:\*\?\"\<\>\|]/g, '-').trim();
}

function cleanOldProperties(props, todayKey) {
  try {
    const allProps = props.getProperties();
    Object.keys(allProps).forEach(k => {
      if ((k.startsWith('CACHE_FOLDER_') || k.startsWith('SEQ_')) && !k.endsWith(todayKey)) {
        props.deleteProperty(k);
      }
    });
  } catch (e) {
    console.warn('清理過期屬性失敗:', e);
  }
}

/**
 * 在整個專案唯一的鎖內執行 fn。鎖只該用來保護「序號遞增」這類毫秒級動作，
 * 絕不要把 Drive 建檔之類的慢操作放進來，否則多人同時上傳會排隊。
 */
function withScriptLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** 取得或建立年度資料夾 (115年巡檢專用)，優先使用快取的資料夾 ID */
function getYearFolder(props) {
  const yearKey = 'CACHE_YEAR_FOLDER_115';
  const cachedYearId = props.getProperty(yearKey);
  if (cachedYearId) {
    try {
      const f = DriveApp.getFolderById(cachedYearId);
      if (f && !f.isTrashed()) return f;
    } catch (e) {
      props.deleteProperty(yearKey);
    }
  }
  const root = DriveApp.getRootFolder();
  const folders = root.getFoldersByName('115年巡檢專用');
  const list = [];
  while (folders.hasNext()) list.push(folders.next());
  let yearFolder;
  if (list.length > 0) {
    list.sort((a, b) => b.getDateCreated().getTime() - a.getDateCreated().getTime());
    yearFolder = list[0];
  } else {
    yearFolder = root.createFolder('115年巡檢專用');
  }
  props.setProperty(yearKey, yearFolder.getId());
  return yearFolder;
}

/** 取得或建立「巡檢員-日期巡檢照片」資料夾（每人每天只會走到一次，需在鎖內呼叫避免重複建立） */
function findOrCreateDateFolder(props, user, dateStr, dateKey) {
  cleanOldProperties(props, dateKey);
  const yearFolder = getYearFolder(props);
  const safeFolderName = sanitize(`${user}-${dateStr}巡檢照片`);
  const folders = yearFolder.getFoldersByName(safeFolderName);
  const list = [];
  while (folders.hasNext()) list.push(folders.next());
  let dateFolder;
  if (list.length > 0) {
    list.sort((a, b) => b.getDateCreated().getTime() - a.getDateCreated().getTime());
    dateFolder = list[0];
  } else {
    dateFolder = yearFolder.createFolder(safeFolderName);
  }
  props.setProperty(`CACHE_FOLDER_${user}_${dateKey}`, dateFolder.getId());
  return dateFolder;
}

/** 掃描日期資料夾內最大的「NN.」序號（僅在當日首次沒有快取時使用） */
function scanMaxSeq(dateFolder) {
  let maxFromDrive = 0;
  try {
    const subFolders = dateFolder.getFolders();
    while (subFolders.hasNext()) {
      const match = subFolders.next().getName().match(/^(\d+)\./);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxFromDrive) maxFromDrive = num;
      }
    }
  } catch (e) {
    maxFromDrive = 0;
  }
  return maxFromDrive;
}

/**
 * 建立公廁資料夾並取得序號：
 * 階段 1（短暫上鎖）：只做 ScriptProperties 的讀寫與序號遞增，保證序號唯一。
 * 階段 2（不上鎖）：確認日期資料夾還在後建立公廁資料夾，Drive 慢操作不再擋住其他人。
 * 日期資料夾的快取 ID 失效（被刪除或丟進垃圾桶）時，會上鎖重建一次，序號沿用。
 */
function prepareToiletFolderAndSeq(user, dateStr, dateKey, toiletName) {
  const props = PropertiesService.getScriptProperties();
  const datePropKey = `CACHE_FOLDER_${user}_${dateKey}`;
  const seqKey = `SEQ_${user}_${dateKey}`;

  let dateSeq = 0;
  let dateFolderId = null;
  withScriptLock(() => {
    dateFolderId = props.getProperty(datePropKey);
    if (!dateFolderId) {
      dateFolderId = findOrCreateDateFolder(props, user, dateStr, dateKey).getId();
    }
    let cachedSeq = parseInt(props.getProperty(seqKey), 10);
    if (isNaN(cachedSeq) || cachedSeq < 0) {
      cachedSeq = scanMaxSeq(DriveApp.getFolderById(dateFolderId));
    }
    dateSeq = cachedSeq + 1;
    props.setProperty(seqKey, String(dateSeq));
  });

  let dateFolder = null;
  try {
    const f = DriveApp.getFolderById(dateFolderId);
    if (f && !f.isTrashed()) dateFolder = f;
  } catch (e) {
    dateFolder = null;
  }
  if (!dateFolder) {
    withScriptLock(() => {
      props.deleteProperty(datePropKey);
      dateFolder = findOrCreateDateFolder(props, user, dateStr, dateKey);
    });
  }

  const safeToiletName = sanitize(toiletName || '未命名公廁');
  const toiletFolderName = `${String(dateSeq).padStart(2, '0')}.${safeToiletName}`;
  const toiletFolder = dateFolder.createFolder(toiletFolderName);

  return { toiletFolder, dateSeq };
}

function uploadDataBatch(payload) {
  try {
    const tStart = Date.now();
    const {
      type, township, id, name, unit, user, photos,
      existingFolderId, existingSeqNo, startIndex = 0
    } = payload;

    if (!photos || !Array.isArray(photos) || photos.length === 0) {
      return { success: false, message: '沒有收到照片資料' };
    }

    const now = new Date();
    const dateStr = Utilities.formatDate(now, "Asia/Taipei", "MM-dd");
    const dateKey = Utilities.formatDate(now, "Asia/Taipei", "yyyyMMdd");

    let toiletFolder = null;
    let dateSeq = existingSeqNo;

    if (existingFolderId) {
      try {
        toiletFolder = DriveApp.getFolderById(existingFolderId);
      } catch (e) {
        console.warn('無法取得既有資料夾，將重新建立:', e);
      }
    }

    if (!toiletFolder) {
      const prepared = prepareToiletFolderAndSeq(user, dateStr, dateKey, name);
      toiletFolder = prepared.toiletFolder;
      dateSeq = prepared.dateSeq;
    }
    const tFolderDone = Date.now();

    photos.forEach((b64, idx) => {
      if (!b64) return;
      const cleanBase64 = b64.includes('base64,') ? b64.split('base64,')[1] : b64;
      const fileSeq = startIndex + idx + 1;
      const blob = Utilities.newBlob(
        Utilities.base64Decode(cleanBase64),
        'image/jpeg',
        `${String(fileSeq).padStart(2, '0')}.jpg`
      );
      toiletFolder.createFile(blob);
    });
    const tEnd = Date.now();

    return {
      success: true,
      photoCount: photos.length,
      seqNo: dateSeq,
      folderId: toiletFolder.getId(),
      folderUrl: toiletFolder.getUrl(),
      name: name,
      code: id,
      // 伺服器端耗時（毫秒），供前端 console 判斷哪一段最慢
      timing: { folderMs: tFolderDone - tStart, filesMs: tEnd - tFolderDone, photos: photos.length }
    };
  } catch (error) {
    console.error('Upload Error:', error);
    return {
      success: false,
      message: '伺服器錯誤：' + (error && error.message ? error.message : String(error))
    };
  }
}

function resetAllCache() {
  PropertiesService.getScriptProperties().deleteAllProperties();
  clearToiletCache();
  console.log('所有快取屬性與公廁名冊快取已清空。');
}