const SHEET_ID = '1Tm7dtdg3aPox3OW4aGWZLLi4pwkW8FYEF2ip-7XYc64';

/**
 * 處理 GET 請求：
 * - 若帶有 ?action=init，回傳公廁名冊 JSON（供 GitHub Pages 前端呼叫）
 * - 若無參數，回傳原本的 HtmlService 頁面（相容舊版 GAS 網址直接開啟）
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = params.action;
  const page = params.page;

  if (action === 'init') {
    return createJsonResponse({
      success: true,
      toilets: getToiletList()
    });
  }

  if (action === 'toilets') {
    return createJsonResponse({
      success: true,
      toilets: getToiletList()
    });
  }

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
        toilets: getToiletList()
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
 * 支援自動分塊快取 (Chunked Cache) 的公廁名冊讀取：
 * 突破 Google CacheService 單一 Key 100KB 的限制，即使數千筆公廁也能 100% 命中快取
 */
function getToiletList() {
  const cache = CacheService.getScriptCache();
  const metaStr = cache.get('TOILET_MASTER_META_V2');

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

  const sheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName('115年列管公廁');
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
  const filteredData = data
    .filter(row => row[0] && row[1] && row[3])
    .map(row => [
      String(row[0]).trim(),
      String(row[1]).trim(),
      String(row[2] || '').trim(),
      String(row[3]).trim(),
      String(row[4] || '').trim()
    ]);

  try {
    const jsonStr = JSON.stringify(filteredData);
    const CHUNK_SIZE = 45000; // 安全低於 100KB 上限
    const chunkCount = Math.ceil(jsonStr.length / CHUNK_SIZE);
    const toPut = { 'TOILET_MASTER_META_V2': String(chunkCount) };
    for (let i = 0; i < chunkCount; i++) {
      toPut['TOILET_CHUNK_' + i] = jsonStr.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    }
    cache.putAll(toPut, 21600); // 快取 6 小時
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
  const cache = CacheService.getScriptCache();
  cache.remove('TOILET_MASTER_DATA');
  cache.remove('TOILET_MASTER_META_V2');
  for (let i = 0; i < 20; i++) cache.remove('TOILET_CHUNK_' + i);
  console.log('所有快取屬性與公廁名冊快取已清空。');
}