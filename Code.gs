// 公廁名冊來源：共用試算表（唯讀，本程式只讀取、不會寫入）
const SHEET_ID = '1yajz3B7LUmPCE59mFoxSQb-RLL2IZ-B-A9SDuTMAh4o';
const TOILET_SHEET_NAME = '115年列管公廁';
const TOILET_SHEET_GID = 505089128; // 分頁改名時，改用 gid 找回
const TOILET_CACHE_META_KEY = 'TOILET_MASTER_META_V4';
// 類型以兩個分頁的名單為準：在「每月重點」分頁＝重點公廁、在「優等級公廁巡檢」分頁＝優等公廁，其餘＝列管公廁
const KEY_TOILET_TAB = '115年每月重點';
const EXCELLENT_TOILET_TAB = '115年優等級公廁巡檢';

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

    if (action === 'undoUpload') {
      return createJsonResponse(undoUpload(body.payload || body));
    }

    if (action === 'checkUploads') {
      return createJsonResponse(checkUploads(body.payload || body));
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

// 底色判斷（備援用）：公廁編號格優先，其次名稱格，紫＝重點、紅＝優等，其餘＝列管
function typeFromBackgrounds(idHex, nameHex) {
  return classifyBackground(idHex) || classifyBackground(nameHex) || '列管公廁';
}

/** 依名稱找分頁；找不到完整名稱時，用關鍵字（去掉年度）找 */
function findTabByName(ss, exactName) {
  const exact = ss.getSheetByName(exactName);
  if (exact) return exact;
  const keyword = exactName.replace(/^\d+年/, '');
  return ss.getSheets().find(s => s.getSheetName().indexOf(keyword) >= 0 && s.getSheetName().indexOf('114') < 0) || null;
}

/** 讀某分頁的「編號」欄，回傳編號集合；分頁或編號欄找不到回傳 null */
function readIdSet(ss, tabName) {
  const sh = findTabByName(ss, tabName);
  if (!sh || sh.getLastRow() < 2) return null;
  const lastCol = sh.getLastColumn();
  const header = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  let idCol = -1;
  for (let c = 0; c < header.length; c++) {
    if (/編號/.test(String(header[c]))) { idCol = c; break; }
  }
  if (idCol < 0) return null;
  const vals = sh.getRange(2, idCol + 1, sh.getLastRow() - 1, 1).getValues();
  const set = {};
  vals.forEach(r => { const v = String(r[0] === null ? '' : r[0]).trim(); if (v) set[v] = true; });
  return set;
}

/** 重點與優等名單；任一分頁讀不到就回傳 null，改用底色判斷 */
function loadTypeSets(ss) {
  const key = readIdSet(ss, KEY_TOILET_TAB);
  const excellent = readIdSet(ss, EXCELLENT_TOILET_TAB);
  if (!key || !excellent) {
    console.warn('找不到「每月重點」或「優等級公廁巡檢」分頁的編號，改用底色判斷類型。');
    return null;
  }
  return { key: key, excellent: excellent };
}

/** 檢查用：?action=typecheck 回傳各類型數量與名單核對結果 */
function getToiletTypeDiagnostics() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sets = loadTypeSets(ss);
  const list = getToiletList(true);
  const counts = { '重點公廁': 0, '優等公廁': 0, '列管公廁': 0 };
  const ids = {};
  let noId = 0;
  list.forEach(r => { counts[r[0]] = (counts[r[0]] || 0) + 1; if (r[2]) ids[r[2]] = true; else noId++; });
  const result = { success: true, source: sets ? '分頁名單' : '底色(備援)', rosterRows: list.length, counts: counts, rowsWithoutId: noId };
  if (sets) {
    result.keyTabIds = Object.keys(sets.key).length;
    result.excellentTabIds = Object.keys(sets.excellent).length;
    result.notInRoster = Object.keys(sets.key).concat(Object.keys(sets.excellent)).filter(i => !ids[i]).slice(0, 50);
  }
  return result;
}

function findToiletSheet(ss) {
  const byName = ss.getSheetByName(TOILET_SHEET_NAME);
  if (byName) return byName;
  return ss.getSheets().find(s => s.getSheetId() === TOILET_SHEET_GID) || null;
}

function clearToiletCache() {
  const cache = CacheService.getScriptCache();
  const keys = [TOILET_CACHE_META_KEY, 'TOILET_MASTER_META_V3', 'TOILET_MASTER_META_V2', 'TOILET_MASTER_DATA'];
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

  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sheet = findToiletSheet(ss);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(sheet.getLastColumn(), 5);
  if (lastRow < 2) return [];
  const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const col = detectToiletColumns(values[0]);
  const cell = (row, idx) => (idx >= 0 ? String(row[idx] === undefined || row[idx] === null ? '' : row[idx]).trim() : '');

  // 沒有類型欄時：以「每月重點」「優等級公廁巡檢」兩個分頁的編號名單判斷；讀不到名單才退回底色
  let typeOf = null;
  if (col.type < 0) {
    const sets = loadTypeSets(ss);
    if (sets) {
      typeOf = (row, i) => {
        const id = cell(row, col.id);
        return sets.excellent[id] ? '優等公廁' : (sets.key[id] ? '重點公廁' : '列管公廁');
      };
    } else {
      const bgs = sheet.getRange(2, 1, lastRow - 1, Math.max(col.id, col.name) + 1).getBackgrounds();
      typeOf = (row, i) => typeFromBackgrounds(col.id >= 0 ? bgs[i][col.id] : '', bgs[i][col.name]);
    }
  }
  const filteredData = values.slice(1)
    .map((row, i) => [typeOf ? typeOf(row, i) : cell(row, col.type), cell(row, col.township), cell(row, col.id), cell(row, col.name), cell(row, col.unit)])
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

/** 取出未在垃圾桶內的項目。DriveApp 的 getFiles / getFolders / getFoldersByName 會連垃圾桶內的一起列出，必須自行排除 */
function listLive(iterator) {
  const list = [];
  while (iterator.hasNext()) {
    const item = iterator.next();
    if (!item.isTrashed()) list.push(item);
  }
  return list;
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
  const list = listLive(root.getFoldersByName('115年巡檢專用'));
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
  const list = listLive(yearFolder.getFoldersByName(safeFolderName));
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

// ===== 公廁資料夾序號：以 Drive 上實際存在的資料夾為準 =====
// 每次建立新資料夾時列出日期資料夾內現有的「NN.」，取最小的空號；在 Drive 手動刪除或在 App 撤銷，序號都會自動空出來。
// 屬性 SEQ_MAP_{人名}_{日期} 只補足 Drive 列表看不到的短暫狀態：
//   a: { 序號: [資料夾ID 或 null(建立中), 時間] } 已配號但列表還沒出現的資料夾
//   t: { 資料夾ID: 時間 }                        剛撤銷、列表可能還沒更新的資料夾
const SEQ_CREATING_MS = 3 * 60 * 1000;
const SEQ_LIST_LAG_MS = 2 * 60 * 1000;

/** 在鎖內讀出序號狀態、交給 fn 修改後寫回 */
function updateSeqState(props, stateKey, fn) {
  return withScriptLock(() => {
    let state = {};
    try { state = JSON.parse(props.getProperty(stateKey) || '{}') || {}; } catch (e) { state = {}; }
    if (!state.a) state.a = {};
    if (!state.t) state.t = {};
    const result = fn(state);
    props.setProperty(stateKey, JSON.stringify(state));
    return result;
  });
}

/** 資料夾是否還在（自己與上層都不在垃圾桶） */
function isLiveFolder(folder) {
  if (folder.isTrashed()) return false;
  const parents = folder.getParents();
  return parents.hasNext() && !parents.next().isTrashed();
}

/** 取得今天的日期資料夾；快取的 ID 已失效（被刪除或丟進垃圾桶）時重建 */
function getDateFolder(props, user, dateStr, dateKey) {
  const datePropKey = `CACHE_FOLDER_${user}_${dateKey}`;
  const cachedId = props.getProperty(datePropKey);
  if (cachedId) {
    try {
      const f = DriveApp.getFolderById(cachedId);
      if (isLiveFolder(f)) return f;
    } catch (e) {
      console.warn('日期資料夾已失效，將重新建立:', e);
    }
  }
  return withScriptLock(() => findOrCreateDateFolder(props, user, dateStr, dateKey));
}

/** 從現有資料夾與暫存狀態算出最小的空號，並先佔住 */
function takeNextSeq(state, folders, dateFolderId) {
  const now = Date.now();
  const used = {};
  const listed = {};
  Object.keys(state.t).forEach(id => { if (now - state.t[id] > SEQ_LIST_LAG_MS) delete state.t[id]; });
  folders.forEach(f => {
    listed[f.getId()] = true;
    if (state.t[f.getId()]) return;
    const n = parseInt(f.getName(), 10);
    if (n > 0) used[n] = true;
  });
  Object.keys(state.a).forEach(n => {
    const folderId = state.a[n][0];
    if (!folderId) {
      if (now - state.a[n][1] < SEQ_CREATING_MS) used[n] = true;
      else delete state.a[n];
      return;
    }
    if (listed[folderId]) { delete state.a[n]; return; } // 列表已看得到，之後以列表為準
    let alive = false;
    try {
      const f = DriveApp.getFolderById(folderId);
      alive = isLiveFolder(f) && f.getParents().next().getId() === dateFolderId;
    } catch (e) {
      alive = false;
    }
    if (alive) used[n] = true;
    else delete state.a[n];
  });
  let seq = 1;
  while (used[seq]) seq++;
  state.a[seq] = [null, now];
  return seq;
}

/** 將公廁資料夾移到垃圾桶，並記下它的序號已空出；記錄失敗最多只是跳號，不影響撤銷結果 */
function trashToiletFolder(props, folder) {
  const folderId = folder.getId();
  const parents = folder.getParents();
  const dateFolderId = parents.hasNext() ? parents.next().getId() : null;
  folder.setTrashed(true);
  try {
    // 由日期資料夾 ID 反查是哪位巡檢員、哪一天；查不到代表不是今天的，序號不會再用
    const all = props.getProperties();
    const prefix = 'CACHE_FOLDER_';
    const cacheKey = Object.keys(all).find(k => k.startsWith(prefix) && all[k] === dateFolderId);
    if (!cacheKey) return;
    updateSeqState(props, `SEQ_MAP_${cacheKey.slice(prefix.length)}`, state => {
      Object.keys(state.a).forEach(n => { if (state.a[n][0] === folderId) delete state.a[n]; });
      state.t[folderId] = Date.now();
    });
  } catch (e) {
    console.warn('更新序號狀態失敗:', e);
  }
}

/**
 * 建立公廁資料夾並取得序號。Drive 列表與建立資料夾都在鎖外進行，鎖內只做配號，避免擋住其他人。
 * 若同一間公廁留有空資料夾（照片在 Drive 被刪光），直接沿用該資料夾與序號。
 */
function prepareToiletFolderAndSeq(user, dateStr, dateKey, toiletName) {
  const props = PropertiesService.getScriptProperties();
  const stateKey = `SEQ_MAP_${user}_${dateKey}`;
  const safeToiletName = sanitize(toiletName || '未命名公廁');
  const dateFolder = getDateFolder(props, user, dateStr, dateKey);
  const folders = listLive(dateFolder.getFolders());

  const emptyOne = folders.find(f =>
    /^\d+\./.test(f.getName()) &&
    f.getName().replace(/^\d+\./, '') === safeToiletName &&
    Date.now() - f.getDateCreated().getTime() > 60 * 1000 && // 剛建立的可能正在上傳
    listLive(f.getFiles()).length === 0
  );
  if (emptyOne) return { toiletFolder: emptyOne, dateSeq: parseInt(emptyOne.getName(), 10) };

  const dateSeq = updateSeqState(props, stateKey, state => takeNextSeq(state, folders, dateFolder.getId()));
  let toiletFolder = null;
  try {
    toiletFolder = dateFolder.createFolder(`${String(dateSeq).padStart(2, '0')}.${safeToiletName}`);
  } finally {
    // 建立成功就記下 ID；失敗則把序號還回去，重試時不跳號
    updateSeqState(props, stateKey, state => {
      if (toiletFolder) state.a[dateSeq] = [toiletFolder.getId(), Date.now()];
      else delete state.a[dateSeq];
    });
  }
  return { toiletFolder, dateSeq };
}

/**
 * 核對 App 記錄的已上傳資料夾在 Drive 是否還在（唯讀，不會更動任何檔案）。
 * payload { folderIds[] } → { gone: [已刪除的資料夾ID], files: { 資料夾ID: [現有照片ID] } }
 * 無法確定的（例如 Drive 暫時故障）兩邊都不列，App 會維持原狀。
 */
function checkUploads(payload) {
  try {
    const ids = (Array.isArray(payload && payload.folderIds) ? payload.folderIds : [])
      .filter((id, i, arr) => id && typeof id === 'string' && arr.indexOf(id) === i).slice(0, 200);
    const yearId = getYearFolder(PropertiesService.getScriptProperties()).getId();
    const gone = [];
    const files = {};
    const notFound = [];
    const dateFolders = {}; // 日期資料夾只查一次：'live' / 'trashed' / 'other'

    ids.forEach(id => {
      let folder;
      try {
        folder = DriveApp.getFolderById(id);
      } catch (e) {
        notFound.push(id);
        return;
      }
      try {
        const parents = folder.getParents();
        if (!parents.hasNext() || !/^\d+\./.test(folder.getName())) return;
        const dateFolder = parents.next();
        const dateId = dateFolder.getId();
        if (!dateFolders[dateId]) {
          const grand = dateFolder.getParents();
          if (!/巡檢照片$/.test(dateFolder.getName()) || !grand.hasNext() || grand.next().getId() !== yearId) dateFolders[dateId] = 'other';
          else dateFolders[dateId] = dateFolder.isTrashed() ? 'trashed' : 'live';
        }
        if (dateFolders[dateId] === 'other') return;
        if (dateFolders[dateId] === 'trashed' || folder.isTrashed()) gone.push(id);
        else files[id] = listLive(folder.getFiles()).map(f => f.getId());
      } catch (e) {
        console.warn('核對資料夾失敗，維持原狀:', e);
      }
    });

    // 找不到的再確認一次：Drive 本身正常、但這個 ID 仍取不到，才算永久刪除
    notFound.forEach(id => {
      DriveApp.getFolderById(yearId).getName(); // Drive 故障時會丟出例外，整批視為無法核對
      try {
        DriveApp.getFolderById(id);
      } catch (e) {
        gone.push(id);
      }
    });
    return { success: true, gone: gone, files: files };
  } catch (error) {
    console.error('Check Error:', error);
    return { success: false, message: '無法核對雲端照片：' + (error && error.message ? error.message : String(error)) };
  }
}

function uploadDataBatch(payload) {
  try {
    const tStart = Date.now();
    const {
      type, township, id, name, unit, user, photos,
      existingFolderId, existingSeqNo, startIndex = 0, verifyExistingFolder = false
    } = payload;

    if (!photos || !Array.isArray(photos) || photos.length === 0) {
      return { success: false, message: '沒有收到照片資料' };
    }

    const now = new Date();
    const dateStr = Utilities.formatDate(now, "Asia/Taipei", "MM-dd");
    const dateKey = Utilities.formatDate(now, "Asia/Taipei", "yyyyMMdd");

    let toiletFolder = null;
    let dateSeq = existingSeqNo;
    let firstIndex = startIndex;

    if (existingFolderId) {
      try {
        toiletFolder = DriveApp.getFolderById(existingFolderId);
        // 併入先前的資料夾時，已在垃圾桶的不能再用，否則新照片會跟著進垃圾桶
        if (verifyExistingFolder) {
          if (!isLiveFolder(toiletFolder)) toiletFolder = null;
          else if (listLive(toiletFolder.getFiles()).length === 0) firstIndex = 0; // 照片已在 Drive 被刪光，從 01 編起
        }
      } catch (e) {
        console.warn('無法取得既有資料夾，將重新建立:', e);
      }
      if (!toiletFolder && verifyExistingFolder) firstIndex = 0; // 重建的新資料夾，照片從 01 編起
    }

    if (!toiletFolder) {
      const prepared = prepareToiletFolderAndSeq(user, dateStr, dateKey, name);
      toiletFolder = prepared.toiletFolder;
      dateSeq = prepared.dateSeq;
    }
    const tFolderDone = Date.now();

    const fileIds = [];
    photos.forEach((b64, idx) => {
      if (!b64) { fileIds.push(null); return; }
      const cleanBase64 = b64.includes('base64,') ? b64.split('base64,')[1] : b64;
      const fileSeq = firstIndex + idx + 1;
      const blob = Utilities.newBlob(
        Utilities.base64Decode(cleanBase64),
        'image/jpeg',
        `${String(fileSeq).padStart(2, '0')}.jpg`
      );
      fileIds.push(toiletFolder.createFile(blob).getId());
    });
    const tEnd = Date.now();

    return {
      success: true,
      photoCount: photos.length,
      seqNo: dateSeq,
      folderId: toiletFolder.getId(),
      folderUrl: toiletFolder.getUrl(),
      fileIds: fileIds,
      startIndex: firstIndex, // 實際採用的起始編號，前端後續批次以此為準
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

// ===== 撤銷已上傳照片（移到 Drive 垃圾桶，30 天內可在 Drive 還原）=====
const UNDO_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 只允許撤銷 24 小時內建立的項目

/** 是否為本系統建立的公廁資料夾：年度資料夾 > 「人名-日期巡檢照片」> 「NN.公廁名」 */
function isOurToiletFolder(folder, yearFolder) {
  if (!/^\d{2,}\./.test(folder.getName())) return false;
  if (Date.now() - folder.getDateCreated().getTime() > UNDO_MAX_AGE_MS) return false;
  const p1 = folder.getParents();
  if (!p1.hasNext()) return false;
  const dateFolder = p1.next();
  if (!/巡檢照片$/.test(dateFolder.getName())) return false;
  const p2 = dateFolder.getParents();
  if (!p2.hasNext()) return false;
  return p2.next().getId() === yearFolder.getId();
}

/** 是否為本系統上傳的照片：檔名「NN.jpg」，且位於上述公廁資料夾內 */
function isOurPhoto(file, yearFolder) {
  if (!/^\d{2,}\.jpg$/i.test(file.getName())) return false;
  const p = file.getParents();
  if (!p.hasNext()) return false;
  return isOurToiletFolder(p.next(), yearFolder);
}

/**
 * 撤銷上傳：
 * - mode 'photos'：payload { folderId, fileIds[] } 撤銷指定照片；資料夾空了就一併移到垃圾桶
 * - mode 'folders'：payload { folderIds[] } 撤銷整個公廁資料夾
 * 資料夾移到垃圾桶後序號會空出來，下一次上傳會補用。
 * 只處理通過檢查的項目（本系統建立、24 小時內），其餘一律拒絕。
 */
function undoUpload(payload) {
  try {
    const props = PropertiesService.getScriptProperties();
    const yearFolder = getYearFolder(props);
    const mode = payload && payload.mode;
    const trashed = [];
    const failed = [];
    let folderHasFiles = false;

    if (mode === 'photos') {
      const ids = Array.isArray(payload.fileIds) ? payload.fileIds.filter(Boolean) : [];
      if (ids.length === 0) return { success: false, message: '沒有指定要撤銷的照片' };
      ids.forEach(id => {
        try {
          const file = DriveApp.getFileById(id);
          if (file.isTrashed()) { trashed.push(id); return; }
          if (!isOurPhoto(file, yearFolder) || Date.now() - file.getDateCreated().getTime() > UNDO_MAX_AGE_MS) {
            failed.push(id);
            return;
          }
          file.setTrashed(true);
          trashed.push(id);
        } catch (e) {
          failed.push(id);
        }
      });
      if (payload.folderId) {
        try {
          const folder = DriveApp.getFolderById(payload.folderId);
          if (!folder.isTrashed() && isOurToiletFolder(folder, yearFolder)) {
            folderHasFiles = listLive(folder.getFiles()).length > 0;
            if (!folderHasFiles) trashToiletFolder(props, folder);
          }
        } catch (e) {
          console.warn('檢查資料夾失敗:', e);
        }
      }
    } else if (mode === 'folders') {
      const ids = Array.isArray(payload.folderIds) ? payload.folderIds.filter(Boolean) : [];
      if (ids.length === 0) return { success: false, message: '沒有指定要撤銷的資料夾' };
      ids.forEach(id => {
        try {
          const folder = DriveApp.getFolderById(id);
          if (folder.isTrashed()) { trashed.push(id); return; }
          if (!isOurToiletFolder(folder, yearFolder)) { failed.push(id); return; }
          trashToiletFolder(props, folder);
          trashed.push(id);
        } catch (e) {
          failed.push(id);
        }
      });
    } else {
      return { success: false, message: '未知的撤銷模式: ' + mode };
    }

    return {
      success: failed.length === 0,
      trashed: trashed,
      failed: failed,
      folderHasFiles: folderHasFiles,
      message: failed.length ? '有 ' + failed.length + ' 個項目無法撤銷（可能超過 24 小時，請到 Drive 手動處理）' : ''
    };
  } catch (error) {
    console.error('Undo Error:', error);
    return { success: false, message: '伺服器錯誤：' + (error && error.message ? error.message : String(error)) };
  }
}

function resetAllCache() {
  PropertiesService.getScriptProperties().deleteAllProperties();
  clearToiletCache();
  console.log('所有快取屬性與公廁名冊快取已清空。');
}