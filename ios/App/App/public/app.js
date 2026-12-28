const STORAGE_KEY = "flight-log-pwa-v1";
const THEME_KEY = "flight-log-theme";
const CUSTOM_LICENSE_KEY = "flight-log-custom-license-v1";
const CUSTOM_LICENSE_SYNC_KEY = "flight-log-custom-license-last-sync";
const RECORD_ARCHIVE_KEY = "flight-log-record-archive-v1";
const PENDING_RECORD_ARCHIVE_KEY = "flight-log-pending-records-v1";
const LICENSE_SYNC_URL = "license-archive.json";
const RECORDS_URL = "flight-records";
const LOCAL_ONLY_MODE =
  new URLSearchParams(window.location.search).get("local") === "1" ||
  ["capacitor:", "ionic:", "file:"].includes(window.location.protocol) ||
  Boolean(window.Capacitor?.isNativePlatform?.());
const SMOKE_TEST_MODE = new URLSearchParams(window.location.search).get("smoke") === "1";
const UPGRADE_BACKUP_KEY = "flight-log-upgrade-backup-v1.1";
const PRESERVED_KEYS = [STORAGE_KEY, RECORD_ARCHIVE_KEY, PENDING_RECORD_ARCHIVE_KEY, CUSTOM_LICENSE_KEY, CUSTOM_LICENSE_SYNC_KEY, THEME_KEY];
let storage = null;
let lastSavedContentSignature = null;
let explicitSaveBusy = false;
let editingBlocks = 0;
let blockedControls = [];
let localRecordReferences = new Map();
let localReferenceCounter = 0;
let loadedLocalRecordSignature = null;
const savedLocalRecordSignatures = new WeakMap();
let upgradeBackupReady = false;
let dataProtectionMessage = "";
let storedDataInvalid = false;
const plainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function protectExistingData(backupOnly = false) {
  if (!backupOnly) storedDataInvalid = true;
  dataProtectionMessage = storage?.startupError ? "本机记录处于只读保护。页面仅显示可读取部分，请导出救援文件并保留原应用。" : "原数据已保留，暂不覆盖保存。请先导出备份，并检查本机存储空间或联系支持。";
}

function ensureUpgradeBackup() {
  if (upgradeBackupReady) return;
  try {
    const prior = storage.getItem(UPGRADE_BACKUP_KEY);
    if (prior !== null) {
      const backup = JSON.parse(prior);
      if (backup.version !== 1 || !plainObject(backup.storage) ||
          !PRESERVED_KEYS.every(key => Object.prototype.hasOwnProperty.call(backup.storage, key) &&
            (backup.storage[key] === null || typeof backup.storage[key] === "string"))) throw new Error("invalid recovery copy");
    } else {
      const backup = JSON.stringify({ version: 1, createdAt: new Date().toISOString(),
        storage: Object.fromEntries(PRESERVED_KEYS.map(key => [key, storage.getItem(key)])) });
      storage.setItem(UPGRADE_BACKUP_KEY, backup);
      if (storage.getItem(UPGRADE_BACKUP_KEY) !== backup) throw new Error("recovery copy not retained");
    }
    upgradeBackupReady = true;
    if (!storedDataInvalid) dataProtectionMessage = "";
  } catch (error) { protectExistingData(true); throw error; }
}

function writeProtectedData(key, value) {
  ensureUpgradeBackup();
  if (dataProtectionMessage) throw new Error(dataProtectionMessage);
  storage.setItem(key, value);
}

function readPreservedJson(key, fallback, accepts) {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return fallback;
    const value = JSON.parse(raw);
    if (!accepts(value)) throw new Error("unsupported stored data");
    return value;
  } catch { protectExistingData(); return fallback; }
}

function normalizeStoredState(data) {
  if (!plainObject(data)) throw new Error("unsupported record state");
  const validateInputs = fields => {
    for (const [key, value] of Object.entries(fields || {})) {
      const match = key.match(/^(utc-time|vhf-rest|vhf-display|comm-note|check-time|oil-l|oil-r|used-fuel|onboard-fuel|wind-dir|wind-speed|wind|total-fuel|takeoff-copy|fuel-diff)-(\d+)$/);
      const rowField = match && Number(match[2]) < (["utc-time", "vhf-rest", "vhf-display", "comm-note"].includes(match[1]) ? COMM_ROWS : CHECK_ROWS);
      if ((COMMON_IDS.includes(key) || key === "todo" || rowField) && value !== null && typeof value === "object") {
        throw new Error("记录中的已知输入字段包含无法显示的对象或数组，未覆盖原值。请保留原备份。 ");
      }
    }
  };
  if (Array.isArray(data.pages)) {
    if (!data.pages.every(plainObject) || (data.common !== undefined && !plainObject(data.common))) throw new Error("unsupported pages");
    validateInputs(data.common); data.pages.forEach(validateInputs);
    return { ...data, common: { ...(data.common || {}) }, pages: data.pages.length ? data.pages.map(page => ({ ...page })) : [{}],
      currentPage: Math.min(Math.max(Number.isInteger(data.currentPage) ? data.currentPage : 0, 0), Math.max(data.pages.length - 1, 0)) };
  }
  if (!plainObject(data.fields)) throw new Error("unsupported legacy state");
  validateInputs(data.fields);
  const fields = data.fields;
  return { ...data, common: Object.fromEntries(COMMON_IDS.map(id => [id, fields[id] ?? ""])),
    pages: [Object.fromEntries(Object.entries(fields).filter(([key]) => !COMMON_IDS.includes(key)))], currentPage: 0 };
}
const LOCAL_RECORD_SOURCE = LOCAL_ONLY_MODE ? "iPad" : "本机";
const COMM_ROWS = 8;
const CHECK_ROWS = 5;
const FN_LENGTH = 8;
const PHRASES = [
  { label: "RCD", value: "RCD" },
  { label: "HSO", value: "HSO" },
  { label: "HD", value: "HD" },
  { label: "RP", value: "RP" },
  { label: "DR", value: "DR" },
  { label: "↑", value: "↑", title: "上升" },
  { label: "↓", value: "↓", title: "下降" },
  { label: "↰", value: "↰", title: "左转" },
  { label: "↱", value: "↱", title: "右转" },
  { label: "RWY", value: "RWY" },
  { label: "P/S", value: "P/S" },
  { label: "L/U", value: "L/U" },
  { label: "T/O", value: "T/O" },
  { label: "L/D", value: "L/D" },
  { label: "QNH", value: "QNH" },
];
const NUMERIC_AFTER_PHRASES = new Set(["HD", "↑", "↓", "↰", "↱", "RWY", "QNH"]);
const NO_SPACE_AFTER_PHRASES = new Set(["↑", "↓", "↰", "↱", "RWY"]);
let stableAppViewportHeight = 0;
let stableAppViewportWidth = 0;
let refreshingPhraseKeyboard = false;

function isKeyboardViewportResize() {
  const viewport = window.visualViewport;
  if (!viewport || !document.activeElement?.matches("input, textarea")) return false;
  const layoutHeight =
    stableAppViewportHeight || window.innerHeight || document.documentElement.clientHeight || viewport.height;
  return viewport.height < layoutHeight - 80;
}

function updateAppViewportHeight({ reset = false } = {}) {
  if (refreshingPhraseKeyboard) return;
  const viewport = window.visualViewport;
  const width = window.innerWidth || document.documentElement.clientWidth || viewport?.width || 0;
  const height = window.innerHeight || document.documentElement.clientHeight || viewport?.height || 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  if (reset || !stableAppViewportWidth || Math.abs(width - stableAppViewportWidth) > 80) {
    stableAppViewportWidth = width;
    stableAppViewportHeight = 0;
  }
  const roundedHeight = Math.round(height);
  if (!stableAppViewportHeight || !isKeyboardViewportResize()) {
    stableAppViewportHeight = roundedHeight;
  }
  document.documentElement.style.setProperty("--app-height", `${stableAppViewportHeight}px`);
}

function preventViewportZoom() {
  const preventGesture = (event) => event.preventDefault();
  document.addEventListener("gesturestart", preventGesture, { passive: false });
  document.addEventListener("gesturechange", preventGesture, { passive: false });
  document.addEventListener("gestureend", preventGesture, { passive: false });
  document.addEventListener(
    "touchmove",
    (event) => {
      if (event.touches.length > 1) event.preventDefault();
    },
    { passive: false }
  );
}

function scheduleAppViewportHeightUpdate(options = {}) {
  updateAppViewportHeight(options);
  requestAnimationFrame(() => updateAppViewportHeight(options));
  [60, 160, 320, 700, 1200].forEach((delay) =>
    window.setTimeout(() => updateAppViewportHeight(options), delay)
  );
}

scheduleAppViewportHeightUpdate({ reset: true });
preventViewportZoom();
const LICENSE_ARCHIVE_RAW = `
唐棣玺3743
陈志明14489
刘红磊6621
余晓10379
杜洋12939
张毅83 1618
许顺云8087
周曦9990
曾世杰1238
周露24454
许万银6128
余锋1235
连瑞10088
刘进82 14363
余勋6660
丁磊1757
严君1712
陈志明14489
王雷10081
程思宇1622
刘亚东4721
何健6427
李建虎17927
邓斌10044
吴强6663
舒立军1649
罗洁夫18952
叶茂10120
贾国梁10424
倪康10031
刘巍11125
邓苏10058
杨凌君10846
罗震波10094
孙建明10105
刘含章21519
何相21495
康磊7231
陈恒超1640
李施町10390
许家骝12853
宋韫麒4732
武文杰3902
张波 10414
范强14974
王晓峰C10103
戴永霖10335
肖泽勇15263
王天军10106
梁新8460
师勇3937
徐宏4727
喻适10057
唐勇9079
贺安良10033
钱滨南10091
郭佳文14632
赵麟6643
林涛3861
王永乐1646
曹挺14964
白忱14724
何宗舟13329
陈曦3776
施恩学6619
欧阳颖10127
刘石柱3662
孙建明10105
余峰1235
杨阳15028
刘红磊6621
付坤14954
韩峰21666
段志维10083
娄宇鹏22949
姚德海17923
覃昕 13001
敬元伟3935
倪康10031
陈时德1222
张章13337
何健6427
郑炯3864
许志28507
蒋彦灝10938
金俊10062
朱星宇26194
郝伟3169
范强14974
张力6420
李扬21459
曾涛10053
张陈锦14139
梁平25535
万钦30141
李勇6659
糜佳南16177
吴昊15026
马训波10732
刘宜侃14928
向导8305 10481
石华6638
张翃宇6618
孙永辉10161
谢国辉3870
段悦18236
李思明24665
张林敏17428
蒋文骏24915
乔嘉伟15717
曲小兵14287
李严24256
施云22097
罗杨杨24666
弋戈14366
周文博22380
王书毅21644
赵君宇25662
颜海21560
李光14361
李鹏21409
田敏17436
罗伟1247
郑毅航6417
鲁岳12999
马海里26967
刘念16140
向导85 14987
袁丁3789
薛常清17736
龙贤琨15944
刘韬1621
郭佳21646
周应魁10245
刘田翔24925
张亮17791
黄宇13233
刘栋22106
王昭琦6395
高建17731
王浩川16108
王炜峰21488
何玺21344
林伟17735
赵青18095
张园22404
关国梁14151
范勤9926
王波15120
莫凡18707
凌勇10122
刘奇17787
熊圯理33710
叶海14938
郑爽21380
何云峰24175
宋丹24193
黄小军23702
唐凯3794
喻振波10059
汤家忠3704
范宁3931
邓明1752
朱维军23117
杨建文1210
蒋汉俊6615
刘璐20941
杜勇16492
杨捷68 3898
王超10988
严颖异27042
杨司南21475
解维一17810
余海波17412
何磊79 3754
青云13302
李学涛27683
周健吉14952
谢波14832
高文10236
杨皓淋31285
熊凯6613
谭添26540
王阳12989
胡明24257
肖永胜26140
张之琨29683
孙睿21620
张坚1242
陈奥翔24745
郭昕25536
高国勤33362
肖祥29715
芶平20003
胡光耀12457
方志勇21318
易祖贤00104540
朱恒25547
聂年强17058
马海里26967
郭昕25536
郝亮1620
王国庆2760
徐定遥21328
闫涛17819
高峰86 19924
陈柯10079
岳静锐9088
康磊7231
王天军10106
孟俊文10132
欧蓉生3865
张之原10092
吴晓政10077
张国庆11282
万浩17921
许家骝12853
卢鹏洲13003
范伟涛13262
张承之21629
张一斌12944
张磊13646
张晓东2749
李剑20911
高磊6104
陈默17915
蓝宁13038
段炼3171
刘巍11125
詹卿13219
刘家贵1244
李正梁10054
梁斌2762
赫骥8146
孔祥宇14095
焦云3909
王晓峰73 10051
陈震3423
`;

function notify(message) {
  if (!SMOKE_TEST_MODE) {
    window.alert(message);
    return;
  }
  const key = "flight-log-smoke-alerts";
  let alerts = [];
  try {
    alerts = JSON.parse(localStorage.getItem(key) || "[]");
  } catch {
    alerts = [];
  }
  alerts.push(String(message));
  localStorage.setItem(key, JSON.stringify(alerts));
}

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function utcStamp() {
  const now = new Date();
  return `${String(now.getUTCHours()).padStart(2, "0")}${String(now.getUTCMinutes()).padStart(2, "0")}Z`;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function numberValue(value) {
  const parsed = Number(String(value).replace(",", "."));
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return "0";
  return String(Math.round(value * 10) / 10);
}

function digitsOnly(value, maxLength) {
  return String(value).replace(/\D/g, "").slice(0, maxLength);
}

function formatVhf(rest) {
  return completeVhfInput(rest);
}

function formatVhfInput(value) {
  const cleaned = String(value).replace(/[^\d.]/g, "");
  const [before = "", after = ""] = cleaned.split(".");
  const beforeDigits = before.replace(/\D/g, "");
  const head = beforeDigits.slice(0, 3);
  const tail = after.replace(/\D/g, "").slice(0, 3);
  if (cleaned.includes(".")) return tail ? `${head}.${tail}` : `${head}.`;
  if (beforeDigits.length <= 3) return head;
  return `${head}.${beforeDigits.slice(3, 6)}`;
}

function completeVhfInput(value) {
  const text = String(value).trim();
  if (!text) return "";
  const oldFormat = text.match(/^(\d{2})\.(\d{0,3})$/);
  if (oldFormat) return `1${oldFormat[1]}.${oldFormat[2].padEnd(3, "0")}`;
  const currentFormat = text.match(/^(\d{3})\.(\d{0,3})$/);
  if (currentFormat) return `${currentFormat[1]}.${currentFormat[2].padEnd(3, "0")}`;
  const raw = text.replace(/\D/g, "").slice(0, 6);
  if (!raw) return "";
  if (raw.length === 5 && raw[0] !== "1") return `1${raw.slice(0, 2)}.${raw.slice(2).padEnd(3, "0")}`;
  const head = raw.slice(0, 3).padEnd(3, "0");
  const tail = raw.slice(3).padEnd(3, "0");
  return `${head}.${tail}`;
}

function insertAtCursor(textarea, text, options = {}) {
  const prefix = textarea.value && !textarea.value.endsWith(" ") ? " " : "";
  const suffix = options.trailingSpace ? " " : "";
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const next = `${textarea.value.slice(0, start)}${prefix}${text}${suffix}${textarea.value.slice(end)}`;
  textarea.value = next;
  const caret = start + prefix.length + text.length + suffix.length;
  if (document.activeElement !== textarea) textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(caret, caret);
}

function quickPhraseDock() {
  return $("#quickPhraseDock");
}

function updateQuickPhraseDockPosition() {
  const dock = quickPhraseDock();
  const viewport = window.visualViewport;
  const margin = 8;
  const dockHeight = dock.offsetHeight || 62;
  const visibleTop = viewport ? viewport.offsetTop : 0;
  const visibleHeight = viewport ? viewport.height : window.innerHeight;
  const top = Math.max(margin, visibleTop + visibleHeight - dockHeight - margin);
  document.documentElement.style.setProperty("--quick-phrase-top", `${Math.round(top)}px`);
}

function scheduleQuickPhraseDockPosition() {
  updateQuickPhraseDockPosition();
  requestAnimationFrame(updateQuickPhraseDockPosition);
  [80, 180, 360, 650].forEach((delay) => window.setTimeout(updateQuickPhraseDockPosition, delay));
}

function revealQuickPhraseDock() {
  quickPhraseDock().hidden = false;
  document.body.classList.add("quick-phrase-open");
  scheduleQuickPhraseDockPosition();
}

function hideQuickPhraseDock({ clearActive = true } = {}) {
  if (clearActive) activeCommNote = null;
  quickPhraseDock().hidden = true;
  document.body.classList.remove("quick-phrase-open");
}

function syncQuickPhraseDockWithKeyboard() {
  if (refreshingPhraseKeyboard) return;
  if (!activeCommNote || document.activeElement !== activeCommNote) {
    hideQuickPhraseDock();
    return;
  }
  if (isKeyboardViewportResize()) {
    revealQuickPhraseDock();
    return;
  }
  hideQuickPhraseDock({ clearActive: false });
}

function scheduleQuickPhraseDockSync() {
  syncQuickPhraseDockWithKeyboard();
  requestAnimationFrame(syncQuickPhraseDockWithKeyboard);
  [80, 180, 360, 650].forEach((delay) => window.setTimeout(syncQuickPhraseDockWithKeyboard, delay));
}

function showQuickPhraseDock() {
  if (window.visualViewport && !isKeyboardViewportResize()) {
    scheduleQuickPhraseDockSync();
    return;
  }
  revealQuickPhraseDock();
}

function setActiveCommNote(textarea) {
  activeCommNote = textarea;
  showQuickPhraseDock();
}

function setPhraseKeyboardHint(textarea, mode) {
  textarea.dataset.phraseKeyboardHint = mode;
}

function activatePhraseButton(button, note = activeCommNote) {
  const phrase = button.dataset.phrase;
  if (!note || note.readOnly || !document.contains(note) || note !== activeCommNote || document.activeElement !== note) {
    return;
  }
  stampRow(note);
  insertAtCursor(note, phrase, { trailingSpace: !NO_SPACE_AFTER_PHRASES.has(phrase) });
  if (NUMERIC_AFTER_PHRASES.has(phrase)) {
    setPhraseKeyboardHint(note, "numeric");
    preferNumericKeyboard(note, true);
  } else {
    setPhraseKeyboardHint(note, "text");
    preferUppercaseKeyboard(note, true);
  }
  save();
}

function refreshKeyboardHint(textarea) {
  if (document.activeElement !== textarea) return;
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  // Keep the keyboard refresh inside this gesture. A queued focus can steal a
  // later row selection, and viewport events during blur must not clear its owner.
  refreshingPhraseKeyboard = true;
  try {
    textarea.blur();
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, end);
  } finally {
    refreshingPhraseKeyboard = false;
  }
}

function preferUppercaseKeyboard(textarea, refresh = false) {
  const changed = textarea.inputMode !== "text";
  textarea.inputMode = "text";
  textarea.setAttribute("inputmode", "text");
  textarea.removeAttribute("pattern");
  textarea.autocapitalize = "characters";
  textarea.setAttribute("autocapitalize", "characters");
  textarea.autocorrect = "off";
  textarea.spellcheck = false;
  if (refresh && changed) refreshKeyboardHint(textarea);
}

function preferNumericKeyboard(textarea, refresh = false) {
  const changed = textarea.inputMode !== "numeric";
  textarea.inputMode = "numeric";
  textarea.setAttribute("inputmode", "numeric");
  textarea.setAttribute("pattern", "[0-9]*");
  textarea.autocapitalize = "off";
  textarea.setAttribute("autocapitalize", "off");
  textarea.autocorrect = "off";
  textarea.spellcheck = false;
  if (refresh && changed) refreshKeyboardHint(textarea);
}

function uppercaseLatinInput(textarea) {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const next = textarea.value.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  if (next === textarea.value) return;
  textarea.value = next;
  textarea.setSelectionRange(start, end);
}

function normalizeName(name) {
  return String(name).replace(/\s+/g, "");
}

function normalizeFn(code) {
  const digits = String(code).replace(/\D/g, "");
  if (!digits) return "";
  return digits.slice(-FN_LENGTH).padStart(FN_LENGTH, "0");
}

function parseLicenseLine(line) {
  const trimmed = line.trim();
  const spaced = trimmed.match(/^(.+?)\s+([A-Za-z]?\d+)$/);
  if (spaced) return [normalizeName(spaced[1]), normalizeFn(spaced[2])];

  const compact = trimmed.match(/^(.+?)([A-Za-z]?\d+)$/);
  return compact ? [normalizeName(compact[1]), normalizeFn(compact[2])] : null;
}

function buildLicenseArchive(raw) {
  return Object.fromEntries(
    raw
      .trim()
      .split(/\n+/)
      .map(parseLicenseLine)
      .filter(Boolean)
  );
}

const LICENSE_ARCHIVE = buildLicenseArchive(LICENSE_ARCHIVE_RAW);
let customLicenseArchive = {};
let lastSavedFlightKey = "";
let pendingSyncInFlight = false;
let activeCommNote = null;
const COMMON_IDS = [
  "aircraftNo",
  "flightNo",
  "sectorFrom",
  "sectorTo",
  "captain",
  "captainFn",
  "dateUtc",
  "preOil",
  "oxygen",
  "releaseFuel",
  "actualFuel",
];
let appState = { common: {}, pages: [{}], currentPage: 0 };
let handwriting = null;

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("#themeToggle").textContent = theme === "dark" ? "☀" : "☾";
  const themeColor = $('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", theme === "dark" ? "#111418" : "#e7e1d4");
  try { storage.setItem(THEME_KEY, theme); } catch (error) { storage.report(error); }
  handwriting?.render();
}

function licenseForCaptain(name) {
  const normalized = normalizeName(name);
  if (storage) customLicenseArchive = loadCustomLicenseArchive();
  return customLicenseArchive[normalized] || LICENSE_ARCHIVE[normalized] || "";
}

function updateCaptainFn() {
  const matched = licenseForCaptain($("#captain").value);
  if (matched) $("#captainFn").value = matched;
}

function loadCustomLicenseArchive() {
  return readPreservedJson(CUSTOM_LICENSE_KEY, {}, plainObject);
}

async function loadRemoteLicenseArchive() {
  if (LOCAL_ONLY_MODE) return;
  try {
    const response = await fetch(`${LICENSE_SYNC_URL}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) return;
    const remote = await response.json();
    if (!remote || typeof remote !== "object" || Array.isArray(remote)) return;
    customLicenseArchive = { ...remote, ...loadCustomLicenseArchive() };
    writeProtectedData(CUSTOM_LICENSE_KEY, JSON.stringify(customLicenseArchive));
  } catch {
    // File:// or offline use keeps working with the local archive.
  }
}

function persistCustomLicense(name, code) {
  const normalizedName = normalizeName(name);
  const normalizedCode = normalizeFn(code);
  if (!normalizedName || !normalizedCode || LICENSE_ARCHIVE[normalizedName]) return;
  if (/^0+$/.test(normalizedCode)) return;
  // A lost import receipt can leave the RAM mirror behind the recoverable
  // cache. Always merge from that cache before writing the whole dictionary.
  customLicenseArchive = loadCustomLicenseArchive();
  if (customLicenseArchive[normalizedName] === normalizedCode) return;
  customLicenseArchive = { ...customLicenseArchive, [normalizedName]: normalizedCode };
  writeProtectedData(CUSTOM_LICENSE_KEY, JSON.stringify(customLicenseArchive));
  syncCustomLicenseArchive();
}

async function syncCustomLicenseArchive() {
  if (LOCAL_ONLY_MODE) return;
  if (!navigator.onLine || !Object.keys(customLicenseArchive).length) return;
  try {
    await loadRemoteLicenseArchive();
    await fetch(LICENSE_SYNC_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(customLicenseArchive, null, 2),
      keepalive: true,
    });
    writeProtectedData(CUSTOM_LICENSE_SYNC_KEY, new Date().toISOString());
  } catch {
    // No server endpoint is required for local use; keep the latest copy locally.
  }
}

function createRows() {
  const commTemplate = $("#commTemplate");
  const checkTemplate = $("#checkTemplate");
  const commRows = $("#commRows");
  const checkRows = $("#checkRows");
  commRows.replaceChildren();
  checkRows.replaceChildren();

  for (let i = 0; i < COMM_ROWS; i += 1) {
    const row = commTemplate.content.cloneNode(true);
    const commRow = row.querySelector(".comm-row");
    commRow.dataset.index = i;
    commRows.append(row);
  }

  for (let i = 0; i < CHECK_ROWS; i += 1) {
    const row = checkTemplate.content.cloneNode(true);
    row.querySelector(".check-card").dataset.index = i;
    checkRows.append(row);
  }
}

function createQuickPhraseDock() {
  const dock = quickPhraseDock();
  dock.replaceChildren();
  PHRASES.forEach((phrase) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "phrase-button";
    button.dataset.phrase = phrase.value;
    button.textContent = phrase.label;
    if (phrase.title) button.title = phrase.title;
    dock.append(button);
  });
}

function stampRow(target) {
  const row = target.closest(".comm-row");
  if (!row) return;
  const time = $(".utc-time", row);
  if (time && !time.value) time.value = utcStamp();
}

function stampCheck(card) {
  const time = $(".check-time", card);
  if (time && !time.dataset.baseTime) setCheckTime(time, utcStamp().toLowerCase());
}

function minutesAfterUtcStamp(stamp, minutes) {
  const match = String(stamp).match(/^(\d{2})(\d{2})z$/i);
  if (!match) return "";
  const total = (Number(match[1]) * 60 + Number(match[2]) + minutes) % 1440;
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  return `${String(hour).padStart(2, "0")}${String(minute).padStart(2, "0")}z`;
}

function setCheckTime(output, stamp) {
  const base = String(stamp).match(/\d{4}z/i)?.[0]?.toLowerCase() || "";
  output.dataset.baseTime = base;
  output.classList.toggle("has-time", Boolean(base));
  output.innerHTML = base ? `${base} <span class="next-check">(${minutesAfterUtcStamp(base, 30)})</span>` : "";
}

function checkTimeValue(output) {
  return output.matches(".check-time") ? output.dataset.baseTime || "" : output.value;
}

function isCheckComplete(card) {
  return [".oil-l", ".oil-r", ".used-fuel", ".onboard-fuel", ".wind-dir", ".wind-speed"].every(
    (selector) => $(selector, card).value.trim()
  );
}

function updateCheckTime(card) {
  if (isCheckComplete(card)) stampCheck(card);
}

function recalculate() {
  const takeoff = numberValue($("#actualFuel").value);
  $$(".check-card").forEach((card) => {
    const used = numberValue($(".used-fuel", card).value);
    const onboard = numberValue($(".onboard-fuel", card).value);
    const total = used + onboard;
    $(".total-fuel", card).value = formatNumber(total);
    $(".takeoff-copy", card).value = formatNumber(takeoff);
    $(".fuel-diff", card).value = formatNumber(takeoff - total);
  });
}

function storableFields() {
  return $$("input, textarea, output[data-save]").filter(el => !el.closest("#archivePanel, #handwritingEditor"));
}

function commonFields() {
  return COMMON_IDS.map((id) => $(`#${id}`)).filter(Boolean);
}

function pageFields() {
  return storableFields().filter((el) => !el.id || !COMMON_IDS.includes(el.id));
}

function collectFields(elements) {
  return Object.fromEntries(elements.map((el) => [el.id || pathFor(el), checkTimeValue(el)]));
}

function applyFields(elements, fields) {
  elements.forEach((el) => {
    let value = fields?.[el.id || pathFor(el)] ?? "";
    if ((el.matches(".wind-dir") || el.matches(".wind-speed")) && !value) {
      const legacy = fields?.[`wind-${el.closest(".check-card")?.dataset.index ?? "x"}`] || "";
      const [dir = "", speed = ""] = String(legacy).split("/");
      value = el.matches(".wind-dir") ? dir : speed;
    }
    if (el.matches(".check-time")) {
      setCheckTime(el, value);
      return;
    }
    el.value = value;
  });
}

function syncStateFromDom() {
  appState.common = { ...appState.common, ...collectFields(commonFields()) };
  appState.pages[appState.currentPage] = { ...appState.pages[appState.currentPage], ...collectFields(pageFields()) };
}

function pathFor(el) {
  const card = el.closest(".comm-row, .check-card");
  const cardIndex = card?.dataset.index ?? "x";
  const name = [...el.classList].find(Boolean) || el.tagName.toLowerCase();
  return `${name}-${cardIndex}`;
}

function save() {
  syncStateFromDom();
  try { writeProtectedData(STORAGE_KEY, JSON.stringify(appState)); }
  catch (error) { storage.report(error); return Promise.resolve(false); }
  return storage.flush().then(() => true, error => { storage.report(error); return false; });
}

function captureCurrentState() {
  const snapshot = JSON.parse(JSON.stringify(appState));
  snapshot.common = { ...snapshot.common, ...collectFields(commonFields()) };
  snapshot.pages[snapshot.currentPage] = { ...snapshot.pages[snapshot.currentPage], ...collectFields(pageFields()) };
  return snapshot;
}

function contentSignature(state) {
  const transient = new Set(["currentPage", "savedFlightKey", "archiveDate", "archiveFlightNo", "importLocalRecords"]);
  const canonical = value => Array.isArray(value) ? value.map(canonical) : plainObject(value)
    ? Object.fromEntries(Object.keys(value).sort().filter(key => !transient.has(key) && value[key] !== "" && !/^(?:total-fuel|takeoff-copy|fuel-diff)-/.test(key)).map(key => [key, canonical(value[key])])) : value;
  return JSON.stringify(canonical(state));
}

function hasDraftContent(state) {
  if (Object.entries(state.common || {}).some(([key, value]) => key !== "dateUtc" && String(value ?? "").trim())) return true;
  if ((state.pages || []).some(page => Object.entries(page).some(([key, value]) => !/^(?:total-fuel|takeoff-copy|fuel-diff)-/.test(key) && String(value ?? "").trim()))) return true;
  return Boolean(state.handwriting?.pages?.some(page => Object.values(page || {}).some(cell => cell.strokes?.length)));
}

function preserveUnarchivedDraft(snapshot) {
  const signature = contentSignature(snapshot), archive = localRecordArchive();
  if (!hasDraftContent(snapshot) || archive.some(record => contentSignature(record.state) === signature)) return;
  const common = snapshot.common || {}, savedAt = new Date().toISOString();
  archive.unshift({ id: `recovered-draft-${savedAt}-${Math.random().toString(36).slice(2)}`, meta: { dateUtc: common.dateUtc || "", flightNo: flightNoDisplay(common), sector: flightSectorDisplay(common), savedAt, recoveredDraft: true }, state: snapshot });
  writeLocalRecordArchive(archive);
}

async function withEditingBlocked(action) {
  if (!editingBlocks) blockedControls = $$("main input, main textarea, main button").map(el => ({ el, disabled: el.disabled }));
  editingBlocks++;
  blockedControls.forEach(({ el }) => { el.disabled = true; });
  try { return await action(); }
  finally { if (!--editingBlocks) { blockedControls.forEach(({ el, disabled }) => { el.disabled = disabled; }); blockedControls = []; } updatePageControls(); }
}

function showStorageState(state) {
  const banner = $("#storageStatus"), label = $("#storageStatusText"), retry = $("#retryStorage");
  if (!banner || !label) return;
  const message = !state.ready ? (state.displaySource === "webKitLegacy" ? "只读保护：页面显示旧备份，最新内容可能未读出。请保留原应用并导出救援文件。" : "本机记录处于只读保护，页面可能不完整。请保留原应用并导出救援文件。") : state.error ? (state.error.code === "STORE_UNCERTAIN" ? "保存状态待确认。请保留当前页面并导出恢复备份。" : "尚未保存：本机存储暂不可用。请保留当前页面并导出恢复备份。")
    : "";
  banner.dataset.state = state.error ? "error" : state.pending ? "pending" : "saved";
  label.textContent = message; retry.hidden = !state.error || !state.ready;
  // Keep the reserved status area stable; normal autosave is silent.
  banner.style.visibility = message ? "visible" : "hidden";
  const exportButton = $("#exportLocalRecords");
  if (exportButton && !exportButton.disabled) exportButton.textContent = state.ready ? "导出本机备份" : "导出救援文件";
  const editor = $("#handwritingStatus");
  if (editor && $("#handwritingEditor")?.hasAttribute("open")) {
    if (!state.ready || state.error) { editor.textContent = message; editor.dataset.storageMessage = "1"; }
    else if (!state.pending && editor.dataset.storageMessage) { editor.textContent = ""; delete editor.dataset.storageMessage; }
  }
  if (storage && document.querySelectorAll(".comm-row").length) updatePageControls();
}

function persistenceFailure(error, action = "保存") {
  storage.report(error);
  notify(`${action}未确认完成。当前填写内容仍保留在页面中，请导出恢复备份后再重试。`);
}

function flightNoDisplay(common = appState.common) {
  return common.flightNo ? `CA${common.flightNo}` : "CA";
}

function currentFlightKey(common = appState.common) {
  const date = String(common?.dateUtc || "").trim();
  const flightNo = flightNoDisplay(common).toUpperCase();
  if (!date || flightNo === "CA") return "";
  return `${date}|${flightNo}`;
}

function recordFlightKey(recordOrMeta) {
  const meta = recordOrMeta?.meta || recordOrMeta || {};
  const date = String(meta.dateUtc || "").trim();
  const flightNo = String(meta.flightNo || "").trim().toUpperCase();
  if (!date || !flightNo || flightNo === "CA") return "";
  return `${date}|${flightNo}`;
}

function markCurrentFlightSaved(recordMeta = null, savedState = null) {
  lastSavedFlightKey = recordFlightKey(recordMeta) || currentFlightKey();
  appState.savedFlightKey = lastSavedFlightKey;
  lastSavedContentSignature = contentSignature(savedState || captureCurrentState());
  writeProtectedData(STORAGE_KEY, JSON.stringify(appState));
  updatePageControls();
}

function canClearCurrentFlight() {
  const key = currentFlightKey();
  // Flight numbers are optional when saving. An empty key is not evidence of
  // an unsaved draft; the confirmed content signature and archive copy are.
  if (explicitSaveBusy || editingBlocks || !storage || storage.state().pending || storage.state().error || key !== lastSavedFlightKey || !lastSavedContentSignature) return false;
  const signature = contentSignature(captureCurrentState());
  if (lastSavedContentSignature !== signature) return false;
  // A deletion may have committed even when its bridge receipt was lost. The
  // current archive, rather than an old RAM marker, must still protect clear.
  return !LOCAL_ONLY_MODE || localRecordArchive().some(record => recordFlightKey(record) === key && contentSignature(record.state) === signature);
}

function flightSectorDisplay(common = appState.common) {
  const from = common.sectorFrom || "";
  const to = common.sectorTo || "";
  return [from, to].filter(Boolean).join("-");
}

function flightRecordPayload() {
  syncStateFromDom();
  const common = appState.common || {};
  return {
    meta: {
      dateUtc: common.dateUtc || todayUtc(),
      flightNo: flightNoDisplay(common),
      sector: flightSectorDisplay(common),
      aircraftNo: common.aircraftNo ? `B-${common.aircraftNo}` : "",
      captain: common.captain || "",
    },
    state: JSON.parse(JSON.stringify(appState)),
  };
}

function localRecordArchive() {
  return readPreservedJson(RECORD_ARCHIVE_KEY, [], value => Array.isArray(value) &&
    value.every(record => plainObject(record) && plainObject(record.meta) && plainObject(record.state)));
}

function pendingRecordArchive() {
  return readPreservedJson(PENDING_RECORD_ARCHIVE_KEY, [], value => Array.isArray(value) &&
    value.every(record => plainObject(record) && plainObject(record.meta) && plainObject(record.state)));
}

function writePendingRecordArchive(records) {
  writeProtectedData(PENDING_RECORD_ARCHIVE_KEY, JSON.stringify(records));
}

function pendingRecordsToSync() {
  const records = new Map();
  [...pendingRecordArchive(), ...localRecordArchive().filter((record) => record.meta?.pending)].forEach((record) => {
    if (!record?.state || !record?.meta) return;
    records.set(record.id || `${recordFlightKey(record)}|${record.meta.savedAt || ""}`, record);
  });
  return sortRecordsNewestFirst([...records.values()]);
}

function clearPendingStateForLocalMode() {
  if (!LOCAL_ONLY_MODE) return;
  const pending = pendingRecordArchive();
  const archive = localRecordArchive();
  if (dataProtectionMessage || !pending.length) return;
  const key = pendingRecordKey;
  const merged = [...archive], used = new Set(archive.map(key));
  let changed = false;
  pending.forEach((record, index) => {
    const id = key(record);
    if (merged.some(existing => (key(existing) === id || String(existing.id || "").startsWith(`${id}~recovered-`)) && pendingRecordSignature(existing) === pendingRecordSignature(record))) return;
    let recoveredId = id, suffix = 0;
    while (used.has(recoveredId)) recoveredId = `${id}~recovered-${index}-${++suffix}`;
    used.add(recoveredId);
    merged.push({ ...record, id: recoveredId, meta: { ...record.meta, pending: false, recoveredPending: true } });
    changed = true;
  });
  // Keep the original queue as a recoverable copy; local-only mode never uploads it.
  if (changed) writeLocalRecordArchive(merged);
}

function pendingRecordKey(record) {
  return record.id || `${recordFlightKey(record)}|${record.meta.savedAt || ""}`;
}

function pendingRecordSignature(record) {
  const { id, recoveredPending, ...rest } = record;
  const { pending, recoveredPending: recoveryFlag, ...meta } = rest.meta;
  const canonical = value => Array.isArray(value) ? value.map(canonical) : plainObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return JSON.stringify(canonical({ ...rest, meta }));
}

function sortRecordsNewestFirst(records) {
  return [...records].sort((a, b) => String(b.meta?.savedAt || b.savedAt || "").localeCompare(String(a.meta?.savedAt || a.savedAt || "")));
}

function localRecordsForSearch(date, flightNo) {
  const archive = localRecordArchive(), counts = new Map(), occurrences = new Map();
  localRecordReferences.clear();
  for (const record of archive) counts.set(record.id, (counts.get(record.id) || 0) + 1);
  return archive
    .map((record) => {
      let localRef;
      if (LOCAL_ONLY_MODE && (!record.id || counts.get(record.id) > 1)) {
        const signature = JSON.stringify(record), occurrence = occurrences.get(signature) || 0;
        occurrences.set(signature, occurrence + 1);
        localRef = `local-record-ref-${++localReferenceCounter}`;
        localRecordReferences.set(localRef, { signature, occurrence });
      }
      return {
      ...record.meta,
      id: record.id,
      localRef,
      localOnly: true,
      pending: LOCAL_ONLY_MODE ? false : Boolean(record.meta?.pending),
    }; })
    .filter((record) => (!date || record.dateUtc === date) && (!flightNo || record.flightNo === `CA${flightNo}`));
}

function resolveLocalRecord(id, archive = localRecordArchive()) {
  const reference = localRecordReferences.get(id);
  if (!reference) { const index = archive.findIndex(record => record.id === id); return index < 0 ? null : { record: archive[index], index }; }
  let occurrence = 0;
  for (let index = 0; index < archive.length; index++) if (JSON.stringify(archive[index]) === reference.signature && occurrence++ === reference.occurrence) return { record: archive[index], index };
  return null;
}

async function listFlightRecords() {
  if (LOCAL_ONLY_MODE) {
    renderArchiveResults(localRecordsForSearch("", ""), true);
    return;
  }
  try {
    const response = await fetch(RECORDS_URL, { cache: "no-store" });
    if (!response.ok) throw new Error("list failed");
    const data = await response.json();
    renderArchiveResults([...(data.records || []), ...localRecordsForSearch("", "")], false);
  } catch {
    renderArchiveResults(localRecordsForSearch("", ""), true);
  }
}

function writeLocalRecordArchive(records) {
  writeProtectedData(RECORD_ARCHIVE_KEY, JSON.stringify(sortRecordsNewestFirst(records)));
}

async function exportLocalRecords() {
  // Freeze all RAM pages and the current DOM before any native picker can end
  // editing. Persisted and pending values are kept as distinct recovery copies.
  const liveDraft = captureCurrentState();
  const persistedValues = storage.persistedSnapshot(), pendingValues = storage.snapshot();
  const button = $("#exportLocalRecords");
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "正在准备备份…";
  let url = null;
  try {
    const rescue = Boolean(storage.startupError);
    // Freeze RAM first; refreshing disk evidence must not replace live input.
    const capturedAt = new Date().toISOString();
    const recoveryEvidence = rescue ? await storage.refreshRecovery() : null;
    const rawRecovery = persistedValues[UPGRADE_BACKUP_KEY] ?? null;
    let recovery = null;
    try { recovery = rawRecovery === null ? null : JSON.parse(rawRecovery); } catch { /* Kept verbatim below. */ }
    const payload = rescue ? {
      version: 3, kind: "flight-log-rescue", exportedAt: new Date().toISOString(),
      automaticRestoreVerified: false, completeness: "not-guaranteed",
      reason: { code: storage.startupError.code || "STORE_OPEN_FAILED" },
      sources: {
        currentProjection: { description: "仅含捕获中可无歧义读取的已知字符串或NULL键；缺键不等于NULL", storage: persistedValues },
        sessionProjection: { displaySource: storage.state().displaySource, storage: pendingValues },
        webKitLegacy: storage.webKitLegacySnapshot(),
        liveDraft: { capturedAt, state: liveDraft },
        recoveryEvidence,
      },
    } : {
      version: 2,
      exportedAt: new Date().toISOString(),
      records: (() => { try { const value = JSON.parse(persistedValues[RECORD_ARCHIVE_KEY] || "[]"); return Array.isArray(value) ? value : []; } catch { return []; } })(),
      storageSnapshot: { version: 1, storage: Object.fromEntries(PRESERVED_KEYS.map(key => [key, persistedValues[key] ?? null])) },
      ...(PRESERVED_KEYS.some(key => (persistedValues[key] ?? null) !== (pendingValues[key] ?? null)) ? { pendingStorageSnapshot: { version: 1, storage: Object.fromEntries(PRESERVED_KEYS.map(key => [key, pendingValues[key] ?? null])) } } : {}),
      liveDraftSnapshot: { version: 1, capturedAt: new Date().toISOString(), state: liveDraft },
      legacyStorageSnapshot: { version: 1, storage: storage.legacySnapshot() },
      upgradeRecovery: recovery,
      ...(rawRecovery !== null && recovery === null ? { unrecognizedUpgradeRecovery: rawRecovery } : {}),
    };
    const data = JSON.stringify(payload, null, 2);
    const filename = `${rescue ? "flight-log-rescue" : "flight-log-local-records"}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    const cap = window.Capacitor;
    if (cap?.isNativePlatform?.()) {
      const plugin = cap.Plugins?.FlightBackup;
      const method = rescue ? "exportRescue" : "exportBackup";
      if (!cap.isPluginAvailable?.("FlightBackup") || typeof plugin?.[method] !== "function") {
        throw new Error("当前安装包无法显示文件保存窗口，请保留原记录并联系支持。");
      }
      const result = await plugin[method]({ data, filename, ...(rescue ? { captureIDs: recoveryEvidence?.captureIDs || [] } : {}) });
      if (result.status === "cancelled") {
        notify("已取消导出，原记录未改动。");
      } else if (result.status === "saved") {
        notify(rescue ? "救援文件已导出，包含可读取原值和当前页面草稿。完整性与自动恢复尚未验证，请保留原文件、原应用和截图。" : `恢复备份已导出，包含 ${payload.records.length} 条已落盘记录和当前填写草稿。请保留原文件。`);
      } else throw new Error("尚未确认文件已保存，请重试并选择保存位置。");
    } else {
      url = URL.createObjectURL(new Blob([data], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url; link.download = filename;
      document.body.append(link); link.click(); link.remove();
      notify("已开始下载备份，请在下载记录中确认 JSON 文件已保存。");
    }
  } catch (error) {
    notify(`导出失败：${error?.message || "无法创建或保存文件，请重试。"} 原记录未改动。`);
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url), 60000);
    button.disabled = false;
    button.textContent = label;
  }
}

function parseBackupForImport(text) {
  if (typeof text !== "string" || text.length > 64 * 1024 * 1024 || new TextEncoder().encode(text).length > 64 * 1024 * 1024) throw new Error("文件超过64 MiB，未导入任何记录。请保留原文件并在电脑离线检查。");
  const payload = JSON.parse(text);
  if (payload?.version === 3 || payload?.kind === "flight-log-rescue") throw new Error("这是救援文件，不能直接合并导入。请保留原文件并在电脑离线核验、提取可恢复数据。");
  if (!Array.isArray(payload) && (!plainObject(payload) || ![1, 2].includes(payload.version))) throw new Error("备份版本或格式不受支持。");
  const records = Array.isArray(payload) ? payload : payload.records;
  if (!Array.isArray(records)) throw new Error("缺少备份记录。");
  const incoming = [];
  const validRecord = record => {
    if (!plainObject(record) || !plainObject(record.meta) || !plainObject(record.state) || (record.id !== undefined && typeof record.id !== "string")) throw new Error("备份含有无法识别的记录，未导入任何记录。");
    normalizeStoredState(record.state);
  };
  let licenses = null;
  const draftCopies = new Set();
  const canonical = value => Array.isArray(value) ? value.map(canonical) : plainObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const sourceCounts = new Map();
  const appendRecordSource = records => {
    const counts = new Map();
    for (const record of records) {
      let value = record;
      if (plainObject(record) && plainObject(record.meta)) {
        const { recoveredPending, ...rest } = record;
        const { pending, recoveredPending: recoveryFlag, ...meta } = record.meta;
        value = { ...rest, meta };
      }
      const signature = JSON.stringify(canonical(value));
      const count = (counts.get(signature) || 0) + 1;
      counts.set(signature, count);
      if (count > (sourceCounts.get(signature) || 0)) incoming.push(record);
    }
    for (const [signature, count] of counts) sourceCounts.set(signature, Math.max(count, sourceCounts.get(signature) || 0));
  };
  // Overlapping snapshots contain the same archive. Preserve intentional
  // duplicate entries within a source, but do not duplicate its copies.
  appendRecordSource(records);
  const appendDraft = (draft, label, capturedAt) => {
    const normalized = normalizeStoredState(draft), signature = JSON.stringify(canonical(draft));
    if (draftCopies.has(signature)) return;
    draftCopies.add(signature);
    const common = normalized.common;
    incoming.push({ id: `backup-draft-${payload.exportedAt || capturedAt || "legacy"}-${label}`,
      meta: { dateUtc: common.dateUtc || "", flightNo: flightNoDisplay(common), sector: flightSectorDisplay(common),
        aircraftNo: common.aircraftNo ? `B-${common.aircraftNo}` : "", captain: common.captain || "", savedAt: payload.exportedAt || capturedAt || "", recoveredDraft: true }, state: draft });
  };
  // The current snapshot takes priority. A legacy recovery checkpoint is read
  // only after validating it; raw corrupt/unknown data is never written back.
  const snapshot = payload.storageSnapshot || payload.upgradeRecovery;
  const snapshots = [snapshot, ...(payload.version === 2 && payload.pendingStorageSnapshot ? [payload.pendingStorageSnapshot] : [])].filter(Boolean);
  for (const [snapshotIndex, snapshot] of snapshots.entries()) {
    if (snapshot.version !== 1 || !plainObject(snapshot.storage) || !PRESERVED_KEYS.every(key =>
      Object.prototype.hasOwnProperty.call(snapshot.storage, key) && (snapshot.storage[key] === null || typeof snapshot.storage[key] === "string"))) {
      throw new Error("恢复副本结构不受支持，请保留原文件并联系支持。");
    }
    const raw = snapshot.storage;
    const decode = key => raw[key] === null ? null : JSON.parse(raw[key]);
    for (const key of [RECORD_ARCHIVE_KEY, PENDING_RECORD_ARCHIVE_KEY]) {
      const records = decode(key);
      if (records !== null && !Array.isArray(records)) throw new Error("恢复副本含有无法识别的记录列表，请保留原文件并联系支持。");
      if (records) appendRecordSource(key === PENDING_RECORD_ARCHIVE_KEY ? records.map(record => ({ ...record, meta: { ...record.meta, recoveredPending: true } })) : records);
    }
    const draft = decode(STORAGE_KEY);
    if (draft !== null) appendDraft(draft, snapshotIndex ? "pending" : "stored", snapshot.createdAt);
    const nextLicenses = decode(CUSTOM_LICENSE_KEY);
    if (nextLicenses !== null && !plainObject(nextLicenses)) throw new Error("备份中的本地机长档案格式不受支持。");
    if (nextLicenses !== null) licenses = { ...licenses, ...nextLicenses };
  }
  if (payload.version === 2 && payload.liveDraftSnapshot) {
    if (payload.liveDraftSnapshot.version !== 1 || !plainObject(payload.liveDraftSnapshot.state)) throw new Error("当前草稿副本格式不受支持。");
    appendDraft(payload.liveDraftSnapshot.state, "live", payload.liveDraftSnapshot.capturedAt);
  }
  incoming.forEach(validRecord);
  if (!incoming.length && snapshot && !payload.storageSnapshot) throw new Error("恢复副本没有可自动恢复的记录，请保留原文件并联系支持。");
  return { incoming, licenses };
}

async function importBackupText(text) {
  const { incoming, licenses } = parseBackupForImport(text);
  if (dataProtectionMessage) throw new Error(dataProtectionMessage);
  let conflicts = 0, added = 0, nextLicenses;
  await withEditingBlocked(async () => {
    await storage.atomic(() => {
      const existing = localRecordArchive();
      const merged = new Map();
      existing.forEach((record, index) => {
        const base = record.id || `${recordFlightKey(record)}|${record.meta?.savedAt || ""}`;
        let key = base, suffix = 0;
        while (merged.has(key)) key = `${base}~existing-${index}-${++suffix}`;
        merged.set(key, record);
      });
      const canonical = value => Array.isArray(value) ? value.map(canonical) : plainObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
      const comparable = record => { const { recoveredPending, ...meta } = record.meta; return JSON.stringify(canonical({ ...record, id: "", meta: { ...meta, pending: !LOCAL_ONLY_MODE && Boolean(meta.pending) } })); };
      const consumed = new Set();
      incoming.forEach((record, index) => {
        const originalId = record.id || `${record.meta.dateUtc}-${record.meta.flightNo}-${record.meta.savedAt || index}.json`;
        const item = { ...record, id: originalId, meta: { ...record.meta, pending: !LOCAL_ONLY_MODE && Boolean(record.meta.pending) } };
        const equivalent = candidate => (candidate.id === originalId || String(candidate.id || "").startsWith(`${originalId}~import-`)) && comparable(candidate) === comparable(item);
        const match = [...merged].find(([key, candidate]) => !consumed.has(key) && equivalent(candidate));
        if (match) { consumed.add(match[0]); return; }
        let id = originalId, suffix = 1;
        if (merged.has(id)) { conflicts++; while (merged.has(id)) id = `${originalId}~import-${suffix++}`; }
        merged.set(id, { ...item, id }); consumed.add(id); added++;
      });
      const currentLicenses = loadCustomLicenseArchive();
      nextLicenses = licenses ? { ...licenses, ...currentLicenses } : currentLicenses;
      ensureUpgradeBackup(); writeLocalRecordArchive([...merged.values()]);
      if (licenses) writeProtectedData(CUSTOM_LICENSE_KEY, JSON.stringify(nextLicenses));
    });
    customLicenseArchive = nextLicenses;
  });
  await listFlightRecords();
  notify(`备份已合并，新增 ${added} 条记录${conflicts ? `，${conflicts} 条同名差异已分别保留` : ""}。草稿可从记录夹载入，当前填写内容未替换。`);
}

async function importLocalRecords(file) {
  if (!file) return;
  try { if (file.size > 64 * 1024 * 1024) throw new Error("文件超过64 MiB，未导入任何记录。请保留原文件并在电脑离线检查。"); await importBackupText(await file.text()); }
  catch (error) { notify(`导入失败：${error?.message || "文件格式不正确。"} 原记录已保留。`); }
  finally { $("#importLocalRecords").value = ""; }
}

async function importNativeBackup() {
  const button = $("#importNativeBackup");
  if (button.disabled) return;
  button.disabled = true;
  try {
    const cap = window.Capacitor;
    const plugin = cap?.Plugins?.FlightBackup;
    if (!cap?.isPluginAvailable?.("FlightBackup") || typeof plugin?.importBackup !== "function") throw new Error("当前安装包无法显示文件选择窗口。");
    const result = await plugin.importBackup();
    if (result.status === "cancelled") notify("已取消导入，原记录未改动。");
    else if (result.status === "selected" && typeof result.data === "string") await importBackupText(result.data);
    else throw new Error("尚未读取到备份文件，请重试。");
  } catch (error) { notify(`导入失败：${error?.message || "无法读取备份。"} 原记录已保留。`); }
  finally { button.disabled = false; }
}

function saveLocalRecord(record, pending = false) {
  const key = recordFlightKey(record);
  const existing = localRecordArchive();
  let previousIndex = key && loadedLocalRecordSignature ? existing.findIndex(item => recordFlightKey(item) === key && JSON.stringify(item) === loadedLocalRecordSignature) : -1;
  if (previousIndex < 0 && key && !loadedLocalRecordSignature) {
    const candidates = existing.map((item, index) => ({ item, index })).filter(({ item }) => recordFlightKey(item) === key);
    const exact = candidates.filter(({ item }) => contentSignature(item.state) === contentSignature(record.state));
    if (exact.length === 1) previousIndex = exact[0].index;
    else if (candidates.length === 1 && !isRecoveredRecord(candidates[0].item)) previousIndex = candidates[0].index;
    // After a restart, an edited draft may have several possible source
    // records. Preserve them all and create a new entry instead of guessing.
  }
  const previous = existing[previousIndex];
  // Some legacy archives contain multiple entries for one flight. Replace only
  // the selected entry; deduplicating by flight key would discard the others.
  const archive = existing.filter((item, index) => index !== previousIndex);
  const savedAt = new Date().toISOString();
  const shouldMarkPending = !LOCAL_ONLY_MODE && pending;
  const item = {
    ...previous,
    ...record,
    meta: { ...previous?.meta, ...record.meta, savedAt, pending: shouldMarkPending },
    id: `${record.meta.dateUtc}-${record.meta.flightNo}-${savedAt}.json`,
  };
  archive.unshift(item);
  writeLocalRecordArchive(archive);
  savedLocalRecordSignatures.set(item.meta, JSON.stringify(item));
  if (shouldMarkPending) {
    const pendingArchive = pendingRecordArchive().filter((record) => isRecoveredRecord(record) || !key || recordFlightKey(record) !== key);
    pendingArchive.unshift(item);
    writePendingRecordArchive(sortRecordsNewestFirst(pendingArchive));
  } else if (!LOCAL_ONLY_MODE) {
    writePendingRecordArchive(pendingRecordArchive().filter((record) => !key || recordFlightKey(record) !== key));
  }
  return item.meta;
}

async function saveFlightRecord() {
  if (explicitSaveBusy) return;
  explicitSaveBusy = true;
  const button = $("#saveRecord"); button.disabled = true;
  const record = flightRecordPayload();
  const previousMarker = appState.savedFlightKey;
  try {
    if (LOCAL_ONLY_MODE) {
      let meta;
      await storage.atomic(() => {
        meta = saveLocalRecord(record, false);
        appState.savedFlightKey = recordFlightKey(meta);
        writeProtectedData(STORAGE_KEY, JSON.stringify(appState));
      });
      lastSavedFlightKey = recordFlightKey(meta);
      loadedLocalRecordSignature = savedLocalRecordSignatures.get(meta) || null;
      lastSavedContentSignature = contentSignature(record.state);
      notify(`已保存到 iPad：${meta.dateUtc} ${meta.flightNo}`);
      return { ok: true, record: meta, local: true };
    }
    try {
      const response = await fetch(RECORDS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(record) });
      if (!response.ok) throw new Error("save failed");
      const data = await response.json(); markCurrentFlightSaved(data.record, record.state); await storage.flush(); notify("记录已保存"); return data;
    } catch (error) {
      let meta; await storage.atomic(() => { meta = saveLocalRecord(record, true); writeProtectedData(STORAGE_KEY, JSON.stringify(appState)); });
      markCurrentFlightSaved(meta, record.state); await storage.flush(); notify("记录已保存在本机，联网后可上传。"); return { ok: false, record: meta, pending: true };
    }
  } catch (error) {
    appState.savedFlightKey = previousMarker;
    persistenceFailure(error); return { ok: false, confirmed: false };
  }
  finally { explicitSaveBusy = false; button.disabled = false; updatePageControls(); }
}

async function saveFlightRecordSilently() {
  const record = flightRecordPayload();
  if (LOCAL_ONLY_MODE) {
    let meta; const previousMarker = appState.savedFlightKey;
    try {
      await storage.atomic(() => { meta = saveLocalRecord(record, false); appState.savedFlightKey = recordFlightKey(meta); writeProtectedData(STORAGE_KEY, JSON.stringify(appState)); });
      lastSavedFlightKey = recordFlightKey(meta); loadedLocalRecordSignature = savedLocalRecordSignatures.get(meta) || null; lastSavedContentSignature = contentSignature(record.state); updatePageControls();
      return { ok: true, record: meta, local: true };
    } catch (error) { appState.savedFlightKey = previousMarker; throw error; }
  }
  const result = await saveFlightRecord();
  if (!result?.ok && !result?.pending) throw new Error("保存尚未确认");
  return result;
}

async function syncPendingFlightRecords() {
  if (LOCAL_ONLY_MODE) {
    clearPendingStateForLocalMode();
    return;
  }
  const pending = pendingRecordsToSync();
  if (!pending.length || pendingSyncInFlight) return;
  pendingSyncInFlight = true;
  const remaining = [];
  const syncedIds = new Set();
  try {
    for (const record of pending) {
      try {
        const response = await fetch(RECORDS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ meta: record.meta, state: record.state }),
        });
        if (!response.ok) throw new Error("pending save failed");
        syncedIds.add(record.id);
      } catch {
        remaining.push(record);
      }
    }
    writePendingRecordArchive(remaining);
    if (syncedIds.size) {
      const archive = localRecordArchive().map((record) =>
        syncedIds.has(record.id) ? { ...record, meta: { ...record.meta, pending: false } } : record
      );
      writeLocalRecordArchive(archive);
    }
    if (remaining.length !== pending.length) searchFlightRecords();
  } finally {
    pendingSyncInFlight = false;
  }
}

async function uploadLocalRecord(id) {
  const record = localRecordArchive().find((item) => item.id === id);
  if (!record?.state || !record?.meta) {
    notify("本机记录不存在，无法上传。");
    return;
  }
  if (LOCAL_ONLY_MODE) {
    const archive = localRecordArchive().map((item) =>
      item.id === id ? { ...item, meta: { ...item.meta, pending: false } } : item
    );
    writeLocalRecordArchive(archive);
    writePendingRecordArchive(pendingRecordArchive().filter((item) => item.id !== id));
    await searchFlightRecords();
    notify("当前为 iPad 单机版，记录已保存在本机，无需上传。");
    return;
  }
  try {
    const response = await fetch(RECORDS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ meta: record.meta, state: record.state }),
    });
    if (!response.ok) throw new Error("upload failed");
    const data = await response.json();
    const archive = localRecordArchive().map((item) =>
      item.id === id ? { ...item, meta: { ...item.meta, pending: false } } : item
    );
    writeLocalRecordArchive(archive);
    writePendingRecordArchive(pendingRecordArchive().filter((item) => item.id !== id));
    markCurrentFlightSaved(data.record, record.state);
    await searchFlightRecords();
    notify(`已上传：${data.record.dateUtc} ${data.record.flightNo}`);
  } catch {
    notify("上传失败：请确认这台电脑在线且公网访问已连接，然后再点上传。");
  }
}

async function retryPendingSync() {
  if (LOCAL_ONLY_MODE) {
    try { await storage.atomic(() => clearPendingStateForLocalMode()); }
    catch (error) { storage.report(error); }
    return;
  }
  syncCustomLicenseArchive();
  syncPendingFlightRecords();
}

async function searchFlightRecords() {
  const date = $("#archiveDate").value.trim();
  const flightNo = $("#archiveFlightNo").value.trim();
  if (LOCAL_ONLY_MODE) {
    renderArchiveResults(localRecordsForSearch(date, flightNo), true);
    return;
  }
  try {
    const params = new URLSearchParams();
    if (date) params.set("date", date);
    if (flightNo) params.set("flightNo", `CA${flightNo}`);
    const response = await fetch(`${RECORDS_URL}?${params.toString()}`, { cache: "no-store" });
    if (!response.ok) throw new Error("search failed");
    const data = await response.json();
    const localRecords = localRecordsForSearch(date, flightNo);
    renderArchiveResults([...(data.records || []), ...localRecords], false);
  } catch {
    const records = localRecordsForSearch(date, flightNo);
    renderArchiveResults(records, true);
  }
}

function isRecoveredRecord(record) {
  return Boolean(record.meta?.recoveredDraft || record.recoveredDraft || record.meta?.recoveredPending || record.recoveredPending || /^backup-draft-|~(?:import|recovered)-/.test(String(record.id || "")));
}

function renderArchiveResults(records, localOnly) {
  const root = $("#archiveResults");
  root.replaceChildren();
  const latest = new Map();
  for (const record of sortRecordsNewestFirst(records)) {
    const key = (LOCAL_ONLY_MODE || isRecoveredRecord(record)) ? record.localRef || record.id || recordFlightKey(record) : recordFlightKey(record) || record.id;
    const current = latest.get(key);
    if (!current) {
      latest.set(key, record);
      continue;
    }
    const recordTime = String(record.savedAt || "");
    const currentTime = String(current.savedAt || "");
    if (recordTime > currentTime || (recordTime === currentTime && current.localOnly && !record.localOnly)) {
      latest.set(key, record);
    }
  }
  const deduped = sortRecordsNewestFirst([...latest.values()]);
  if (!deduped.length) {
    root.textContent = "没有找到记录";
    return;
  }
  deduped.forEach((record) => {
    const item = document.createElement("article");
    item.className = "archive-item";
    const text = document.createElement("div");
    const title = document.createElement("div");
    title.className = "archive-title";
    title.textContent = `${record.dateUtc || ""} ${record.flightNo || ""} ${record.sector || ""}`.trim();
    const meta = document.createElement("div");
    meta.className = "archive-meta";
    const source = record.localOnly ? (record.pending ? "本机待上传" : LOCAL_RECORD_SOURCE) : "服务器";
    const recovered = record.recoveredDraft ? "恢复的草稿" : record.recoveredPending || /~(?:import|recovered)-/.test(String(record.id || "")) ? "恢复副本" : "";
    meta.textContent = `${source} ${recovered} ${record.aircraftNo || ""} ${record.captain || ""} ${record.savedAt || ""}`.trim();
    text.append(title, meta);
    const actions = document.createElement("div");
    actions.className = "archive-item-actions";
    const canDelete = localOnly || record.localOnly || LOCAL_ONLY_MODE;
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "archive-delete";
    deleteButton.textContent = "删除";
    if (canDelete) {
      deleteButton.dataset.deleteRecord = record.localRef || record.id;
    } else {
      deleteButton.disabled = true;
      deleteButton.title = "服务器记录不能在本机删除";
    }
    const loadButton = document.createElement("button");
    loadButton.type = "button";
    loadButton.textContent = record.localOnly && record.pending && !LOCAL_ONLY_MODE ? "上传" : "载入";
    loadButton.dataset.recordId = record.localRef || record.id;
    loadButton.dataset.localRecord = localOnly || record.localOnly ? "1" : "";
    if (record.localOnly && record.pending && !LOCAL_ONLY_MODE) loadButton.dataset.uploadRecord = "1";
    actions.append(deleteButton, loadButton);
    item.append(text, actions);
    root.append(item);
  });
}

async function deleteLocalFlightRecord(id) {
  const selected = resolveLocalRecord(id);
  if (!selected) { notify("记录已更新，请重新打开记录夹后再选择。"); return; }
  const record = selected.record;
  const title = `${record.meta?.dateUtc || ""} ${record.meta?.flightNo || ""} ${record.meta?.sector || ""}`.trim();
  if (!window.confirm(`确认删除这条记录吗？\n${title || "未命名记录"}\n删除后无法从本机记录夹恢复。`)) return;
  try {
    await storage.atomic(() => {
      const archive = localRecordArchive(), current = resolveLocalRecord(id, archive);
      if (!current) throw new Error("记录已更新");
      writeLocalRecordArchive(archive.filter((item, index) => index !== current.index));
      writePendingRecordArchive(pendingRecordArchive().filter(item => {
        const sameSource = item.id === record.id || String(record.id || "").startsWith(`${pendingRecordKey(item)}~recovered-`);
        return !(sameSource && pendingRecordSignature(item) === pendingRecordSignature(record));
      }));
    });
    // Anonymous records share an empty key. Removing a different record must
    // not invalidate a saved snapshot that still has an archive copy.
    if (recordFlightKey(record) === lastSavedFlightKey && !localRecordArchive().some(item =>
      recordFlightKey(item) === lastSavedFlightKey && contentSignature(item.state) === lastSavedContentSignature)) {
      lastSavedFlightKey = ""; lastSavedContentSignature = null;
    }
    await searchFlightRecords(); updatePageControls(); notify("已删除记录");
  } catch (error) { persistenceFailure(error, "删除"); }
}

async function loadFlightRecord(id, localOnly) {
  if ($("#handwritingEditor")?.hasAttribute("open")) throw new Error("请先保存并收起手写，再载入记录。");
  await withEditingBlocked(async () => {
    let record;
    if (localOnly || LOCAL_ONLY_MODE) {
      record = resolveLocalRecord(id)?.record;
    } else {
      const response = await fetch(`${RECORDS_URL}/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!response.ok) throw new Error("load failed");
      record = await response.json();
    }
    if (!record?.state) return;
    const prior = captureCurrentState(), next = normalizeStoredState(record.state);
    next.savedFlightKey = recordFlightKey(record);
    await storage.atomic(() => { preserveUnarchivedDraft(prior); writeProtectedData(STORAGE_KEY, JSON.stringify(next)); });
    appState = next; loadedLocalRecordSignature = JSON.stringify(record); lastSavedFlightKey = recordFlightKey(record); lastSavedContentSignature = contentSignature(record.state); renderState();
    $("#archivePanel").hidden = true; hideQuickPhraseDock();
  });
}

function openArchivePanel() {
  hideQuickPhraseDock();
  $("#archivePanel").hidden = false;
  $("#archiveDate").value = "";
  $("#archiveFlightNo").value = "";
  listFlightRecords();
}

function restore() {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) {
    appState.common.dateUtc = todayUtc();
    renderState();
    return;
  }

  try {
    const data = JSON.parse(raw);
    appState = normalizeStoredState(data);
    if (!appState.common.dateUtc) appState.common.dateUtc = todayUtc();
    renderState();
  } catch {
    protectExistingData();
    appState = { common: { dateUtc: todayUtc() }, pages: [{}], currentPage: 0 };
    renderState();
  }
}

function renderState() {
  applyFields(commonFields(), appState.common);
  applyFields(pageFields(), appState.pages[appState.currentPage] || {});
  $$(".vhf-rest").forEach((input) => {
    input.value = completeVhfInput(input.value);
    $(".vhf-display", input.closest(".vhf-field")).value = formatVhf(input.value);
  });
  handwriting?.render();
  if (!$("#captainFn").value) updateCaptainFn();
  recalculate();
  $$(".check-card").forEach(updateCheckTime);
  updatePageControls();
}

function updatePageControls() {
  $("#pageIndicator").value = `第 ${appState.currentPage + 1} 页 / 共 ${appState.pages.length} 页`;
  $("#prevPage").disabled = Boolean(editingBlocks || appState.currentPage === 0);
  $("#nextPage").disabled = Boolean(editingBlocks);
  $("#saveRecord").disabled = Boolean(explicitSaveBusy || editingBlocks);
  $("#clearAll").disabled = !canClearCurrentFlight();
}

function goToPage(index) {
  syncStateFromDom();
  appState.currentPage = Math.max(0, Math.min(index, appState.pages.length - 1));
  renderState(); save();
}

function nextPage() {
  syncStateFromDom();
  if (appState.currentPage === appState.pages.length - 1) appState.pages.push({});
  appState.currentPage += 1;
  renderState(); save();
}

async function resetCurrentFlight() {
  if ($("#handwritingEditor")?.hasAttribute("open")) throw new Error("请先保存并收起手写，再清除当前记录。");
  const next = { common: { dateUtc: todayUtc() }, pages: [{}], currentPage: 0 };
  await withEditingBlocked(async () => {
    await storage.atomic(() => { writeProtectedData(STORAGE_KEY, JSON.stringify(next)); });
    lastSavedFlightKey = ""; lastSavedContentSignature = null; loadedLocalRecordSignature = null; appState = next; renderState();
  });
}

async function clearAllFields() {
  if (!canClearCurrentFlight()) return;
  if (!window.confirm("确认清除当前界面全部填写内容吗？已保存的历史记录不会删除。")) return;
  try { await resetCurrentFlight(); } catch (error) { persistenceFailure(error, "清除"); }
}

function bindEvents() {
  let lastSingleTouchAt = 0;
  let lastPhraseTouchAt = 0;
  let phraseTouch = null;
  let dockTouch = null;

  $("#themeToggle").addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });

  $("#prevPage").addEventListener("click", () => {
    if (appState.currentPage > 0) goToPage(appState.currentPage - 1);
  });

  $("#nextPage").addEventListener("click", nextPage);

  $("#saveRecord").addEventListener("click", saveFlightRecord);
  $("#retryStorage").addEventListener("click", saveFlightRecord);
  $("#clearAll").addEventListener("click", clearAllFields);
  $("#openArchive").addEventListener("click", openArchivePanel);
  $("#closeArchive").addEventListener("click", () => {
    $("#archivePanel").hidden = true;
  });
  $("#searchArchive").addEventListener("click", searchFlightRecords);
  $("#exportLocalRecords").addEventListener("click", exportLocalRecords);
  $("#importLocalRecords").addEventListener("change", (event) => importLocalRecords(event.target.files?.[0]));
  $("#importNativeBackup").addEventListener("click", importNativeBackup);
  const nativeBackup = Boolean(window.Capacitor?.isNativePlatform?.());
  $("#importNativeBackup").hidden = !nativeBackup;
  $("#importWebBackup").hidden = nativeBackup;
  $("#archiveFlightNo").addEventListener("input", (event) => {
    event.target.value = event.target.value.replace(/\D/g, "").slice(0, 4);
  });

  document.addEventListener("focusin", (event) => {
    if (event.target.matches(".comm-note, .vhf-rest")) {
      if (event.target.matches(".comm-note")) {
        setActiveCommNote(event.target);
        if (event.target.dataset.phraseKeyboardHint === "numeric") {
          preferNumericKeyboard(event.target);
        } else {
          preferUppercaseKeyboard(event.target);
        }
      } else {
        hideQuickPhraseDock();
      }
      return;
    }

    if (!event.target.closest("#quickPhraseDock")) hideQuickPhraseDock();
  });

  quickPhraseDock().addEventListener("pointerdown", (event) => {
    // Padding and gaps belong to the toolbar too; never let them take focus.
    event.preventDefault();
    const button = event.target.closest(".phrase-button");
    if (!button) return;
    if (event.pointerType === "touch") {
      phraseTouch = event.isPrimary
        ? { button, note: activeCommNote, pointerId: event.pointerId, x: event.clientX, y: event.clientY }
        : null;
    }
  });

  quickPhraseDock().addEventListener("touchstart", (event) => {
    // WebKit can dismiss the keyboard on a gap tap despite pointerdown being
    // cancelled. Cancel the native touch default before it can blur the note.
    event.preventDefault();
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    dockTouch = touch
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, scrollLeft: quickPhraseDock().scrollLeft }
      : null;
    const button = event.target.closest(".phrase-button");
    phraseTouch = touch && button
      ? { ...phraseTouch, button, note: activeCommNote, x: touch.clientX, y: touch.clientY }
      : null;
  }, { passive: false });

  quickPhraseDock().addEventListener("touchmove", (event) => {
    event.preventDefault();
    const touch = [...event.touches].find((item) => item.identifier === dockTouch?.id);
    if (!touch || !dockTouch || event.touches.length !== 1) {
      phraseTouch = null;
      return;
    }
    const dx = touch.clientX - dockTouch.x;
    const dy = touch.clientY - dockTouch.y;
    if (Math.hypot(dx, dy) > 10) phraseTouch = null;
    // Cancelling touchstart also cancels native panning. Preserve horizontal
    // access to the remaining shortcuts without moving focus or inserting text.
    if (Math.abs(dx) > Math.abs(dy)) quickPhraseDock().scrollLeft = dockTouch.scrollLeft - dx;
  }, { passive: false });

  quickPhraseDock().addEventListener("touchend", (event) => {
    event.preventDefault();
    dockTouch = null;
  }, { passive: false });
  quickPhraseDock().addEventListener("touchcancel", () => {
    dockTouch = null;
    phraseTouch = null;
  });

  document.addEventListener("pointermove", (event) => {
    if (!phraseTouch || phraseTouch.pointerId !== event.pointerId) return;
    if (Math.hypot(event.clientX - phraseTouch.x, event.clientY - phraseTouch.y) > 10) phraseTouch = null;
  });
  document.addEventListener("pointercancel", () => { phraseTouch = null; });

  window.visualViewport?.addEventListener("resize", scheduleQuickPhraseDockSync);
  window.visualViewport?.addEventListener("scroll", scheduleQuickPhraseDockSync);
  window.addEventListener("resize", scheduleQuickPhraseDockSync);
  window.visualViewport?.addEventListener("resize", scheduleAppViewportHeightUpdate);
  window.visualViewport?.addEventListener("scroll", scheduleAppViewportHeightUpdate);
  window.addEventListener("resize", scheduleAppViewportHeightUpdate);
  window.addEventListener("orientationchange", () => scheduleAppViewportHeightUpdate({ reset: true }));
  window.addEventListener("pageshow", () => scheduleAppViewportHeightUpdate({ reset: true }));

  document.addEventListener("pointerdown", (event) => {
    if (event.target.matches(".comm-note")) {
      setActiveCommNote(event.target);
      return;
    }
    if (event.target.closest(".comm-note, #quickPhraseDock")) return;
    hideQuickPhraseDock();
  });

  document.addEventListener(
    "touchend",
    (event) => {
      const button = event.target.closest(".phrase-button");
      if (!button) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      lastPhraseTouchAt = Date.now();
      const touch = phraseTouch;
      phraseTouch = null;
      if (event.changedTouches.length !== 1 || event.touches.length || touch?.button !== button) return;
      activatePhraseButton(button, touch.note);
    },
    { passive: false }
  );

  document.addEventListener(
    "dblclick",
    (event) => {
      event.preventDefault();
    },
    { passive: false }
  );

  document.addEventListener(
    "touchend",
    (event) => {
      if (event.changedTouches.length !== 1 || event.touches.length > 0) return;
      if (event.target.closest("button, input, textarea, select, label, #quickPhraseDock")) return;
      const now = Date.now();
      if (now - lastSingleTouchAt < 320) event.preventDefault();
      lastSingleTouchAt = now;
    },
    { passive: false }
  );

  document.addEventListener("compositionend", (event) => {
    if (event.target.matches(".comm-note")) {
      uppercaseLatinInput(event.target);
      if (event.target.value.trim()) stampRow(event.target);
    }
    if (event.target.matches("#sectorFrom, #sectorTo")) {
      event.target.dataset.composing = "";
      event.target.value = event.target.value.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 4);
    }
    save();
  });

  document.addEventListener("compositionstart", (event) => {
    if (!event.target.matches("#sectorFrom, #sectorTo")) return;
    event.target.dataset.composing = "1";
  });

  document.addEventListener("input", (event) => {
    if (event.target.matches(".vhf-rest")) {
      event.target.value = formatVhfInput(event.target.value);
      $(".vhf-display", event.target.closest(".vhf-field")).value = formatVhf(event.target.value);
    }

    if (event.target.matches(".wind-dir, .wind-speed")) {
      event.target.value = digitsOnly(event.target.value, 4);
    }

    if (event.target.matches("#aircraftNo, #flightNo")) {
      event.target.value = event.target.value.replace(/\D/g, "").slice(0, event.target.maxLength || 4);
    }

    if (event.target.matches("#captainFn")) {
      event.target.value = event.target.value.replace(/\D/g, "").slice(0, FN_LENGTH);
    }

    if (event.target.matches("#sectorFrom, #sectorTo")) {
      if (event.target.dataset.composing === "1") return;
      event.target.value = event.target.value.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 4);
    }

    if (event.target.matches(".comm-note")) {
      setActiveCommNote(event.target);
      if (event.target.dataset.phraseKeyboardHint === "numeric") {
        preferNumericKeyboard(event.target);
      } else {
        preferUppercaseKeyboard(event.target);
      }
      uppercaseLatinInput(event.target);
      if (event.target.value.trim()) stampRow(event.target);
    }

    if (event.target.matches("#captain")) updateCaptainFn();
    if (event.target.matches("#actualFuel, .fuel-input")) recalculate();
    if (event.target.closest(".check-card")) updateCheckTime(event.target.closest(".check-card"));
    save();
    updatePageControls();
  });

  document.addEventListener("change", (event) => {
    if (event.target.matches(".vhf-rest")) {
      event.target.value = completeVhfInput(event.target.value);
      $(".vhf-display", event.target.closest(".vhf-field")).value = formatVhf(event.target.value);
      save();
      return;
    }

    if (!event.target.closest(".check-card")) return;
    updateCheckTime(event.target.closest(".check-card"));
    save();
  });

  document.addEventListener("focusout", (event) => {
    if (!event.target.matches("#captainFn")) return;
    try { persistCustomLicense($("#captain").value, event.target.value); } catch (error) { storage.report(error); }
    save();
  });

  document.addEventListener("click", (event) => {
    if (event.target.matches(".phrase-button")) {
      if (Date.now() - lastPhraseTouchAt > 500) activatePhraseButton(event.target);
      return;
    }

    if (event.target.matches("[data-delete-record]")) {
      deleteLocalFlightRecord(event.target.dataset.deleteRecord);
      return;
    }

    if (event.target.matches("[data-upload-record]")) {
      uploadLocalRecord(event.target.dataset.recordId);
      return;
    }

    if (event.target.matches("[data-record-id]")) {
      loadFlightRecord(event.target.dataset.recordId, event.target.dataset.localRecord === "1").catch(error => persistenceFailure(error, "载入"));
      return;
    }

    if (!event.target.matches(".clear-check")) return;
    const card = event.target.closest(".check-card");
    $$("input", card).forEach((input) => {
      input.value = "";
    });
    $(".check-time", card).value = "";
    setCheckTime($(".check-time", card), "");
    recalculate();
    save();
  });

  window.addEventListener("online", () => {
    retryPendingSync();
  });
  window.addEventListener("focus", retryPendingSync);
  window.addEventListener("pageshow", retryPendingSync);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) retryPendingSync();
  });
  window.setInterval(retryPendingSync, 30000);
}

function configureOfflineShell() {
  // Native bundles serve their own offline resources. HTTP local-only mode is
  // still a browser app and needs its own worker after a fresh offline launch.
  if (!["http:", "https:"].includes(window.location.protocol) || window.Capacitor?.isNativePlatform?.()) return;
  if (!("serviceWorker" in navigator) || typeof navigator.serviceWorker?.register !== "function") return;
  // Registration defaults to this script's directory. Never unregister workers
  // belonging to another application sharing the same browser origin.
  try { return navigator.serviceWorker.register("sw.js").catch(() => {}); }
  catch { /* Optional shell caching cannot invalidate an opened local store. */ }
}

async function boot() {
  const controls = $$("main input, main textarea, main button").filter(el => !el.disabled);
  controls.forEach(el => { el.disabled = true; });
  const validate = values => {
    const decode = key => values[key] == null ? null : JSON.parse(values[key]);
    const draft = decode(STORAGE_KEY); if (draft !== null) normalizeStoredState(draft);
    for (const key of [RECORD_ARCHIVE_KEY, PENDING_RECORD_ARCHIVE_KEY]) {
      const records = decode(key);
      if (records !== null && (!Array.isArray(records) || !records.every(r => plainObject(r) && plainObject(r.meta) && plainObject(r.state)))) throw new Error("原记录格式暂不支持");
      if (records) records.forEach(record => normalizeStoredState(record.state));
    }
    const licenses = decode(CUSTOM_LICENSE_KEY); if (licenses !== null && !plainObject(licenses)) throw new Error("原档案格式暂不支持");
    const checkpoint = decode(UPGRADE_BACKUP_KEY);
    if (checkpoint !== null && (!plainObject(checkpoint) || checkpoint.version !== 1 || !plainObject(checkpoint.storage) || !PRESERVED_KEYS.every(key => Object.prototype.hasOwnProperty.call(checkpoint.storage,key) && (checkpoint.storage[key] === null || typeof checkpoint.storage[key] === "string")))) throw new Error("升级恢复副本格式暂不支持");
  };
  storage = await createFlightStorage({ keys: [...PRESERVED_KEYS, UPGRADE_BACKUP_KEY], validate, onStatus: showStorageState });
  window.flightStorage = storage;
  if (storage.startupError) protectExistingData(true);
  controls.forEach(el => { el.disabled = false; });
  customLicenseArchive = loadCustomLicenseArchive();
  try { ensureUpgradeBackup(); } catch { /* Existing keys remain untouched and writes are blocked. */ }
  scheduleAppViewportHeightUpdate();
  applyTheme(storage.getItem(THEME_KEY) || "light");
  createRows();
  createQuickPhraseDock();
  handwriting = createFlightHandwriting({ getState: () => appState, persist: save, hidePhrases: hideQuickPhraseDock, stampRow });
  await loadRemoteLicenseArchive();
  clearPendingStateForLocalMode();
  restore();
  const currentSignature = contentSignature(appState);
  const matching = localRecordArchive().filter(record => recordFlightKey(record) === currentFlightKey() && contentSignature(record.state) === currentSignature);
  // Duplicate exact snapshots still protect clearing. Only a unique match
  // below identifies a record that may be replaced on the next save.
  const saved = matching[0] || localRecordArchive().find(record => !isRecoveredRecord(record) && recordFlightKey(record) === currentFlightKey());
  if (matching.length === 1) loadedLocalRecordSignature = JSON.stringify(matching[0]);
  if (saved) { lastSavedFlightKey = recordFlightKey(saved); lastSavedContentSignature = contentSignature(saved.state); }
  bindEvents();
  document.documentElement.dataset.storageReady = "true";
  storage.flush().catch(error => storage.report(error));
  updatePageControls();
  if (dataProtectionMessage) notify(dataProtectionMessage);
  retryPendingSync();

  configureOfflineShell();
}

boot().catch(error => { if (storage) storage.report(error); const label = document.querySelector("#storageStatusText"); if (label) label.textContent = "本机记录未能打开，请保留原数据并联系支持。"; });
