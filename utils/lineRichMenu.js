const zlib = require("zlib");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const logger = require("./logger");

const DEFAULT_MENU_NAME = "LuckyFamily_Default_Menu_v3";
const MENU_WIDTH = 1200;
const MENU_HEIGHT = 810;
const CONFIG_FILE = path.join(__dirname, "..", "config", "line_menus.json");

// 所有支援放入 Rich Menu 的指令視覺定義 (標題、副標、圖示代碼)
const COMMAND_META = {
  say: { title: "SAY", sub: "VOICE BROADCAST", icon: "say" },
  repeat: { title: "REPEAT", sub: "REPLAY LAST MSG", icon: "repeat" },
  cctv: { title: "CCTV", sub: "LIVE CAMERAS", icon: "cctv" },
  device: { title: "DEVICES", sub: "SMART HOME", icon: "dev" },
  record: { title: "RECORD", sub: "60S VOICE AI", icon: "mic" },
  calendar: { title: "CALENDAR", sub: "TODAY SCHEDULE", icon: "cal" },
  chime: { title: "CHIME", sub: "DOORBELL SOUND", icon: "bell" },
  google: { title: "GOOGLE", sub: "HEY GOOGLE", icon: "say" },
  print: { title: "PRINT", sub: "DUPLEX PRINTER", icon: "help" },
  system: { title: "SYSTEM", sub: "MAC STATUS", icon: "dev" },
  logs: { title: "LOGS", sub: "SYSTEM LOGS", icon: "help" },
  stop: { title: "STOP", sub: "CANCEL TASKS", icon: "stop" },
  setmenu: { title: "SET MENU", sub: "CUSTOMIZE GRID", icon: "dev" },
  help: { title: "HELP", sub: "ALL COMMANDS", icon: "help" },
};

const DEFAULT_FIVE_COMMANDS = ["say", "cctv", "device", "record", "repeat"];

const GRID_BOUNDS = [
  { x: 0, y: 0, width: 400, height: 405 },
  { x: 400, y: 0, width: 400, height: 405 },
  { x: 800, y: 0, width: 400, height: 405 },
  { x: 0, y: 405, width: 400, height: 405 },
  { x: 400, y: 405, width: 400, height: 405 },
  { x: 800, y: 405, width: 400, height: 405 }, // 第 6 格固定為 HELP
];

// 5x7 像素點陣字庫
const FONT_5X7 = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "01010", "00100", "00100", "00100", "01010", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  0: ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "00100", "00100"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  ">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

function loadUserMenuConfigs() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    }
  } catch (e) {
    logger.warn("LineRichMenu", `讀取 line_menus.json 失敗: ${e.message}`);
  }
  return {};
}

function saveUserMenuConfig(userId, fiveCommands) {
  try {
    const dir = path.dirname(CONFIG_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const configs = loadUserMenuConfigs();
    configs[userId] = fiveCommands;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(configs, null, 2), "utf8");
  } catch (e) {
    logger.error("LineRichMenu", "儲存用戶自訂選單配置失敗", e);
  }
}

/**
 * 根據傳入的 5 個指令 + 固定 HELP，生成六宮格按鈕結構
 */
function buildMenuButtonsArray(fiveCommands) {
  const cleanFive =
    Array.isArray(fiveCommands) && fiveCommands.length === 5
      ? fiveCommands
      : DEFAULT_FIVE_COMMANDS;

  const fullSix = [...cleanFive, "help"];

  return fullSix.map((cmd, idx) => {
    const cleanCmd = cmd.replace(/^\//, "").toLowerCase();
    const meta = COMMAND_META[cleanCmd] || {
      title: cleanCmd.toUpperCase().substring(0, 10),
      sub: `/${cleanCmd.toUpperCase()}`,
      icon: "dev",
    };

    return {
      title: meta.title,
      sub: meta.sub,
      icon: meta.icon,
      command: `/${cleanCmd}`,
      bounds: GRID_BOUNDS[idx],
    };
  });
}

/**
 * 純 Node.js 原生 PNG 圖像生成器 (黑金主題六宮格選單)
 */
function generateRichMenuPngBuffer(menuButtons) {
  const width = MENU_WIDTH;
  const height = MENU_HEIGHT;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + 1 + x * 3;
      raw[idx] = 18;
      raw[idx + 1] = 21;
      raw[idx + 2] = 26;
    }
  }

  const setPixel = (x, y, r, g, b) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = y * stride + 1 + x * 3;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
  };

  const fillRect = (x0, y0, w, h, r, g, b) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        setPixel(x, y, r, g, b);
      }
    }
  };

  const strokeRect = (x0, y0, w, h, thickness, r, g, b) => {
    fillRect(x0, y0, w, thickness, r, g, b);
    fillRect(x0, y0 + h - thickness, w, thickness, r, g, b);
    fillRect(x0, y0, thickness, h, r, g, b);
    fillRect(x0 + w - thickness, y0, thickness, h, r, g, b);
  };

  const drawText = (text, centerX, startY, scale, r, g, b) => {
    const chars = text.toUpperCase().split("");
    const charW = 5 * scale;
    const gap = scale;
    const totalW = chars.length * charW + (chars.length - 1) * gap;
    let curX = Math.floor(centerX - totalW / 2);

    chars.forEach((ch) => {
      const glyph = FONT_5X7[ch] || FONT_5X7[" "];
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row][col] === "1") {
            fillRect(
              curX + col * scale,
              startY + row * scale,
              scale,
              scale,
              r,
              g,
              b,
            );
          }
        }
      }
      curX += charW + gap;
    });
  };

  const drawIcon = (type, cx, cy) => {
    const gr = 235,
      gg = 195,
      gb = 85;
    if (type === "say") {
      fillRect(cx - 36, cy - 14, 18, 28, gr, gg, gb);
      fillRect(cx - 18, cy - 22, 10, 44, gr, gg, gb);
      fillRect(cx - 8, cy - 32, 10, 64, gr, gg, gb);
      fillRect(cx + 12, cy - 16, 6, 32, gr, gg, gb);
      fillRect(cx + 26, cy - 26, 6, 52, gr, gg, gb);
    } else if (type === "cctv") {
      strokeRect(cx - 42, cy - 26, 84, 52, 5, gr, gg, gb);
      strokeRect(cx - 16, cy - 14, 32, 28, 5, gr, gg, gb);
      fillRect(cx + 22, cy - 16, 8, 8, 220, 70, 70);
    } else if (type === "dev") {
      strokeRect(cx - 28, cy - 36, 56, 72, 5, gr, gg, gb);
      fillRect(cx - 6, cy - 18, 12, 18, gr, gg, gb);
      fillRect(cx - 12, cy + 12, 24, 6, gr, gg, gb);
    } else if (type === "mic") {
      fillRect(cx - 14, cy - 38, 28, 44, gr, gg, gb);
      strokeRect(cx - 24, cy - 14, 48, 30, 5, gr, gg, gb);
      fillRect(cx - 3, cy + 16, 6, 18, gr, gg, gb);
      fillRect(cx - 18, cy + 32, 36, 6, gr, gg, gb);
    } else if (type === "repeat") {
      fillRect(cx - 32, cy - 24, 56, 7, gr, gg, gb);
      fillRect(cx + 18, cy - 32, 8, 23, gr, gg, gb);
      fillRect(cx - 32, cy - 24, 7, 22, gr, gg, gb);
      fillRect(cx - 24, cy + 17, 56, 7, gr, gg, gb);
      fillRect(cx - 26, cy + 9, 8, 23, gr, gg, gb);
      fillRect(cx + 25, cy + 2, 7, 22, gr, gg, gb);
    } else if (type === "cal") {
      strokeRect(cx - 38, cy - 32, 76, 68, 5, gr, gg, gb);
      fillRect(cx - 38, cy - 32, 76, 18, gr, gg, gb);
      fillRect(cx - 20, cy - 42, 8, 16, gr, gg, gb);
      fillRect(cx + 12, cy - 42, 8, 16, gr, gg, gb);
    } else if (type === "bell") {
      fillRect(cx - 22, cy - 26, 44, 38, gr, gg, gb);
      fillRect(cx - 32, cy + 12, 64, 8, gr, gg, gb);
      fillRect(cx - 8, cy + 22, 16, 10, gr, gg, gb);
    } else if (type === "stop") {
      strokeRect(cx - 32, cy - 32, 64, 64, 5, 220, 70, 70);
      fillRect(cx - 16, cy - 16, 32, 32, 220, 70, 70);
    } else {
      strokeRect(cx - 34, cy - 34, 68, 68, 5, gr, gg, gb);
      fillRect(cx - 18, cy - 16, 36, 6, gr, gg, gb);
      fillRect(cx - 18, cy - 2, 36, 6, gr, gg, gb);
      fillRect(cx - 18, cy + 12, 24, 6, gr, gg, gb);
    }
  };

  menuButtons.forEach((btn) => {
    const b = btn.bounds;
    const pad = 14;
    const x = b.x + pad;
    const y = b.y + pad;
    const w = b.width - pad * 2;
    const h = b.height - pad * 2;

    fillRect(x, y, w, h, 30, 35, 43);
    strokeRect(x, y, w, h, 3, 212, 175, 55);

    const cx = b.x + Math.floor(b.width / 2);
    if (!btn.empty) {
      drawIcon(btn.icon, cx, b.y + 135);
      drawText(btn.title, cx, b.y + 215, 6, 245, 215, 115);
      drawText(btn.sub, cx, b.y + 285, 3, 170, 180, 195);
    }
  });

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c;
  }

  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const makeChunk = (type, data) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const compressedData = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdrData),
    makeChunk("IDAT", compressedData),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function getRichMenuList(accessToken) {
  const res = await fetch("https://api.line.me/v2/bot/richmenu/list", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.richmenus || [];
}

async function deleteRichMenu(accessToken, richMenuId) {
  await fetch(`https://api.line.me/v2/bot/richmenu/${richMenuId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}

async function linkRichMenuToUser(userId, richMenuId) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || !userId || !richMenuId) return false;

  const res = await fetch(
    `https://api.line.me/v2/bot/user/${userId}/richmenu/${richMenuId}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  return res.ok;
}

async function unlinkRichMenuFromUser(userId) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || !userId) return false;

  const res = await fetch(
    `https://api.line.me/v2/bot/user/${userId}/richmenu`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  return res.ok;
}

// MD5 -> richMenuId 快取與用戶分頁狀態
const dynamicMenuCache = new Map();
const userDynamicMenuState = new Map();

function sanitizeAscii(text, maxLen = 12) {
  return String(text || "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .toUpperCase()
    .substring(0, maxLen);
}

function makeCancelSlot() {
  return {
    title: "CANCEL",
    sub: "BACK TO MENU",
    icon: "stop",
    action: { type: "message", label: "CANCEL", text: "/cancel" },
  };
}

function makeEmptySlot() {
  return {
    empty: true,
    title: "",
    sub: "",
    icon: "dev",
    action: { type: "postback", label: "EMPTY", data: "noop_empty" },
  };
}

function makePageNavSlot(label, sub, targetPage) {
  return {
    title: label,
    sub,
    icon: "repeat",
    action: {
      type: "postback",
      label,
      data: `rm_page:${targetPage}`,
    },
  };
}

/**
 * 通用「六宮格分頁永久原則」排版器：
 * - 若選項 <= 4（且無固定第5/6格特殊定義）：單頁顯示，第 6 格固定為 /CANCEL
 * - 若有 customSlots (e.g. /say 單頁第5格 /CANCEL, 第6格 HELP)：單頁顯示
 * - 若需要多頁分頁：
 *   - 第 1 頁：格 1~4 出 4 個選項，格 5 = 下一頁，格 6 = /CANCEL
 *   - 第 2 頁及中間頁：格 1~3 出 3 個選項，格 4 = 上一頁，格 5 = 下一頁，格 6 = /CANCEL
 *   - 最後一頁：格 1~4 最多出 4 個選項，格 5 = 上一頁，格 6 = /CANCEL
 */
function paginateGridOptions(options, config = {}) {
  const list = Array.isArray(options) ? options : [];
  const forcePaginate = Boolean(config.forcePaginate);
  const singlePageSlot5 = config.singlePageSlot5 || null;
  const singlePageSlot6 = config.singlePageSlot6 || null;

  if (!forcePaginate && list.length <= 4) {
    const slots = [
      list[0] || makeEmptySlot(),
      list[1] || makeEmptySlot(),
      list[2] || makeEmptySlot(),
      list[3] || makeEmptySlot(),
      singlePageSlot5 || makeEmptySlot(),
      singlePageSlot6 || makeCancelSlot(),
    ];
    return [slots];
  }

  const pages = [];
  let offset = 0;
  let pageIdx = 0;

  while (offset < list.length) {
    const remaining = list.length - offset;

    if (pageIdx === 0) {
      const slice = list.slice(offset, offset + 4);
      offset += slice.length;
      const slots = [
        slice[0] || makeEmptySlot(),
        slice[1] || makeEmptySlot(),
        slice[2] || makeEmptySlot(),
        slice[3] || makeEmptySlot(),
        offset < list.length ? makePageNavSlot("NEXT >", "NEXT PAGE", 1) : makeEmptySlot(),
        makeCancelSlot(),
      ];
      pages.push(slots);
    } else if (remaining <= 4) {
      const slice = list.slice(offset, offset + 4);
      offset += slice.length;
      const slots = [
        slice[0] || makeEmptySlot(),
        slice[1] || makeEmptySlot(),
        slice[2] || makeEmptySlot(),
        slice[3] || makeEmptySlot(),
        makePageNavSlot("< PREV", "PREV PAGE", pageIdx - 1),
        makeCancelSlot(),
      ];
      pages.push(slots);
    } else {
      const slice = list.slice(offset, offset + 3);
      offset += slice.length;
      const slots = [
        slice[0] || makeEmptySlot(),
        slice[1] || makeEmptySlot(),
        slice[2] || makeEmptySlot(),
        makePageNavSlot("< PREV", "PREV PAGE", pageIdx - 1),
        makePageNavSlot("NEXT >", "NEXT PAGE", pageIdx + 1),
        makeCancelSlot(),
      ];
      pages.push(slots);
    }

    pageIdx += 1;
  }

  return pages;
}

async function getOrCreateDynamicRichMenu(slots, chatBarText = "🎛️ 動態功能選單") {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) return null;

  const normalized = slots.map((s, idx) => ({
    empty: Boolean(s.empty),
    title: s.empty ? "" : sanitizeAscii(s.title, 12) || `ITEM ${idx + 1}`,
    sub: s.empty ? "" : sanitizeAscii(s.sub, 18) || "",
    icon: s.icon || "dev",
    action: s.action,
    bounds: GRID_BOUNDS[idx],
  }));

  const hash = crypto
    .createHash("md5")
    .update(JSON.stringify({ v: 1, chatBarText, normalized }))
    .digest("hex")
    .slice(0, 16);

  if (dynamicMenuCache.has(hash)) {
    return dynamicMenuCache.get(hash);
  }

  const menuName = `LF_DYN_${hash}`;
  const existingList = await getRichMenuList(accessToken);
  const found = existingList.find((m) => m.name === menuName);
  if (found) {
    dynamicMenuCache.set(hash, found.richMenuId);
    return found.richMenuId;
  }

  const payload = {
    size: { width: MENU_WIDTH, height: MENU_HEIGHT },
    selected: true,
    name: menuName,
    chatBarText: String(chatBarText).substring(0, 14),
    areas: normalized.map((btn) => ({
      bounds: btn.bounds,
      action: btn.action,
    })),
  };

  const createRes = await fetch("https://api.line.me/v2/bot/richmenu", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });
  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`建立動態 Rich Menu 失敗: ${errText}`);
  }

  const { richMenuId } = await createRes.json();
  const imgBuffer = generateRichMenuPngBuffer(normalized);

  const uploadRes = await fetch(
    `https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`,
    {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: `Bearer ${accessToken}`,
      },
      body: imgBuffer,
    },
  );
  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`上傳動態 Rich Menu 圖片失敗: ${errText}`);
  }

  dynamicMenuCache.set(hash, richMenuId);
  return richMenuId;
}

async function applyDynamicMenuPage(userId, pages, pageIdx, chatBarText) {
  const safeIdx = Math.max(0, Math.min(pageIdx, pages.length - 1));
  const richMenuId = await getOrCreateDynamicRichMenu(
    pages[safeIdx],
    chatBarText,
  );
  if (!richMenuId) return null;

  const linked = await linkRichMenuToUser(userId, richMenuId);
  if (!linked) {
    // 若快取的 richMenuId 已失效，清除快取後重試一次
    for (const [k, v] of dynamicMenuCache.entries()) {
      if (v === richMenuId) dynamicMenuCache.delete(k);
    }
    const retryId = await getOrCreateDynamicRichMenu(pages[safeIdx], chatBarText);
    if (retryId) await linkRichMenuToUser(userId, retryId);
  }
  return richMenuId;
}

async function showDynamicPaginatedMenu(userId, options, config = {}) {
  try {
    const pages = paginateGridOptions(options, config);
    const chatBarText = config.chatBarText || "🎛️ 功能選單";
    userDynamicMenuState.set(userId, {
      pages,
      currentPage: 0,
      chatBarText,
    });
    return await applyDynamicMenuPage(userId, pages, 0, chatBarText);
  } catch (err) {
    logger.error("LineRichMenu", `切換動態分頁選單失敗 [User:${userId}]`, err);
    return null;
  }
}

async function switchDynamicMenuPage(userId, targetPage) {
  const state = userDynamicMenuState.get(userId);
  if (!state || !Array.isArray(state.pages) || state.pages.length === 0) {
    return null;
  }
  const nextIdx = Math.max(0, Math.min(targetPage, state.pages.length - 1));
  state.currentPage = nextIdx;
  return await applyDynamicMenuPage(
    userId,
    state.pages,
    nextIdx,
    state.chatBarText,
  );
}

function hasDynamicMenu(userId) {
  return userDynamicMenuState.has(userId);
}

/**
 * 還原用戶主選單：優先還原用戶自訂選單，否則解除個人覆蓋退回預設選單
 */
async function restoreDefaultRichMenu(userId) {
  if (!userId) return false;
  userDynamicMenuState.delete(userId);

  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) return false;

  try {
    const savedConfigs = loadUserMenuConfigs();
    const customFive = savedConfigs[userId];
    if (Array.isArray(customFive) && customFive.length === 5) {
      const userMenuName = `LuckyFamily_User_${userId}`;
      const existingList = await getRichMenuList(accessToken);
      const found = existingList.find((m) => m.name === userMenuName);
      if (found) {
        await linkRichMenuToUser(userId, found.richMenuId);
      } else {
        await buildUserCustomRichMenu(userId, customFive);
      }
      return true;
    }

    await unlinkRichMenuFromUser(userId);
    return true;
  } catch (err) {
    logger.error("LineRichMenu", `還原預設選單失敗 [User:${userId}]`, err);
    return false;
  }
}

/**
 * 上傳並建立一個 Rich Menu 實例
 */
async function uploadRichMenuInstance(accessToken, menuName, fiveCommands) {
  const menuButtons = buildMenuButtonsArray(fiveCommands);

  const richMenuPayload = {
    size: { width: MENU_WIDTH, height: MENU_HEIGHT },
    selected: true,
    name: menuName,
    chatBarText: "🏠 家居遙控選單",
    areas: menuButtons.map((btn) => ({
      bounds: btn.bounds,
      action: {
        type: "message",
        label: btn.title,
        text: btn.command,
      },
    })),
  };

  const createRes = await fetch("https://api.line.me/v2/bot/richmenu", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(richMenuPayload),
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`建立 Rich Menu 失敗: ${errText}`);
  }

  const { richMenuId } = await createRes.json();

  const imgBuffer = generateRichMenuPngBuffer(menuButtons);
  const uploadRes = await fetch(
    `https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`,
    {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: `Bearer ${accessToken}`,
      },
      body: imgBuffer,
    },
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`上傳 Rich Menu 圖片失敗: ${errText}`);
  }

  return richMenuId;
}

/**
 * 為指定用戶建立個人化專屬 Rich Menu 並即時綁定 + 持久化儲存
 */
async function buildUserCustomRichMenu(userId, fiveCommands) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) {
    throw new Error("未設定有效的 LINE_CHANNEL_ACCESS_TOKEN");
  }

  const userMenuName = `LuckyFamily_User_${userId}`;
  const existingList = await getRichMenuList(accessToken);

  // 刪除該用戶舊的個人化選單 (不影響其他用戶或系統預設選單)
  for (const menu of existingList) {
    if (menu.name === userMenuName) {
      await deleteRichMenu(accessToken, menu.richMenuId);
    }
  }

  const newRichMenuId = await uploadRichMenuInstance(
    accessToken,
    userMenuName,
    fiveCommands,
  );
  await linkRichMenuToUser(userId, newRichMenuId);
  saveUserMenuConfig(userId, fiveCommands);

  logger.info(
    "LineRichMenu",
    `✅ 已為用戶 [${userId}] 建立個人化選單 [${fiveCommands.join(", ")}, help] (ID: ${newRichMenuId})`,
  );
  return newRichMenuId;
}

/**
 * 系統啟動時自動部署全頻道預設選單，並還原所有已儲存的個人化用戶選單
 */
async function setupDefaultRichMenu() {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) return;

  try {
    const existingList = await getRichMenuList(accessToken);
    let defaultMenu = existingList.find((m) => m.name === DEFAULT_MENU_NAME);

    if (!defaultMenu) {
      logger.info(
        "LineRichMenu",
        "正在部署預設六宮格選單 (SAY / CCTV / DEVICES / RECORD / REPEAT / HELP)...",
      );
      const newId = await uploadRichMenuInstance(
        accessToken,
        DEFAULT_MENU_NAME,
        DEFAULT_FIVE_COMMANDS,
      );
      await fetch(`https://api.line.me/v2/bot/user/all/richmenu/${newId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      logger.info("LineRichMenu", `✅ 預設 Rich Menu 部署成功！ID: ${newId}`);
    }

    // 還原已保存的個人化用戶選單綁定
    const savedConfigs = loadUserMenuConfigs();
    for (const [uid, fiveCmds] of Object.entries(savedConfigs)) {
      const userMenuName = `LuckyFamily_User_${uid}`;
      const existingUserMenu = existingList.find(
        (m) => m.name === userMenuName,
      );
      if (existingUserMenu) {
        await linkRichMenuToUser(uid, existingUserMenu.richMenuId);
      } else {
        await buildUserCustomRichMenu(uid, fiveCmds);
      }
    }
  } catch (err) {
    logger.error("LineRichMenu", "初始化 Rich Menu 失敗", err);
  }
}

async function rebuildRichMenu(targetUserId = null) {
  const savedConfigs = loadUserMenuConfigs();
  if (
    targetUserId &&
    Array.isArray(savedConfigs[targetUserId]) &&
    savedConfigs[targetUserId].length === 5
  ) {
    return await buildUserCustomRichMenu(
      targetUserId,
      savedConfigs[targetUserId],
    );
  }
  return await buildUserCustomRichMenu(targetUserId, DEFAULT_FIVE_COMMANDS);
}

module.exports = {
  setupDefaultRichMenu,
  rebuildRichMenu,
  buildUserCustomRichMenu,
  paginateGridOptions,
  showDynamicPaginatedMenu,
  switchDynamicMenuPage,
  restoreDefaultRichMenu,
  hasDynamicMenu,
  sanitizeAscii,
};
