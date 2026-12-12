const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const logger = require("./logger");

const DEFAULT_MENU_NAME = "LuckyFamily_Default_Menu_v3";
const MENU_WIDTH = 1200;
const MENU_HEIGHT = 810;
const CONFIG_FILE = path.join(__dirname, "..", "config", "line_menus.json");

// 記憶體快取動態生成的六宮格 richMenuId: Map<signatureHash, richMenuId>
const dynamicMenuIdCache = new Map();

// 所有支援放入預設 Rich Menu 的指令視覺定義 (標題、副標、圖示代碼)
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
  { x: 800, y: 405, width: 400, height: 405 },
];

// 5x7 像素點陣字庫 (完整支援英數與常用符號)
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
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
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
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  ">": ["01000", "00100", "00010", "00001", "00010", "00100", "01000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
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
 * 根據傳入的 5 個指令 + 固定 HELP，生成預設主選單六宮格按鈕結構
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
 * 永遠的六宮格分頁計算黃金法則 (Universal Pagination Engine)：
 * - 總數 <= 4 個：直接 1 頁顯示全部選項 (格1~4)，格5留空，格6為 CANCEL
 * - 總數 > 4 個：
 *   - 第 1 頁 (page = 0)：最多出 4 個選項 (格1~4)，格5 = NEXT PAGE，格6 = CANCEL
 *   - 中間頁 (0 < page < lastPage)：最多出 3 個選項 (格1~3)，格4 = PREV PAGE，格5 = NEXT PAGE，格6 = CANCEL
 *   - 最後一頁 (page === lastPage)：最多出 4 個選項 (格1~4)，格5 = PREV PAGE，格6 = CANCEL
 *
 * @param {Array<{title: string, sub: string, icon: string, command?: string, action?: object}>} items
 * @param {number} page 當前頁碼 (0-based)
 * @param {string} pageNavPrefix 翻頁指令前綴 (例如 "/say_p" 會產生 "/say_p1"、"/say_p0")
 */
function buildPaginatedSixGrid(items, page = 0, pageNavPrefix = "/page_") {
  const total = items.length;
  const cancelBtn = {
    title: "CANCEL",
    sub: "EXIT MENU",
    icon: "stop",
    command: "/CANCEL",
    action: { type: "message", label: "CANCEL", text: "/CANCEL" },
  };

  // 情況 1：總數 <= 4 個，單頁即可容納，無需分頁按鈕
  if (total <= 4) {
    const slots = [];
    for (let i = 0; i < 5; i++) {
      if (items[i]) {
        slots.push({ ...items[i], bounds: GRID_BOUNDS[i] });
      } else {
        slots.push({
          title: "",
          sub: "",
          icon: "none",
          isEmpty: true,
          bounds: GRID_BOUNDS[i],
          action: { type: "postback", label: " ", data: "action=noop" },
        });
      }
    }
    slots.push({ ...cancelBtn, bounds: GRID_BOUNDS[5] });
    return { buttons: slots, currentPage: 0, totalPages: 1 };
  }

  // 情況 2：總數 > 4 個，計算分頁切片
  // 第 0 頁取 4 個；之後每頁取 3 個，直到剩餘 <= 4 個時全部放入最後一頁
  const pages = [];
  let cursor = 0;
  pages.push(items.slice(0, 4));
  cursor = 4;

  while (cursor < total) {
    const remaining = total - cursor;
    if (remaining <= 4) {
      // 最後一頁可容納最多 4 個選項 + PREV PAGE + CANCEL
      pages.push(items.slice(cursor, cursor + remaining));
      cursor += remaining;
    } else {
      // 中間頁只能放 3 個選項 + PREV PAGE + NEXT PAGE + CANCEL
      pages.push(items.slice(cursor, cursor + 3));
      cursor += 3;
    }
  }

  const totalPages = pages.length;
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const pageItems = pages[safePage];

  const prevBtn = {
    title: "< PREV",
    sub: `PAGE ${safePage}/${totalPages}`,
    icon: "prev",
    command: `${pageNavPrefix}${safePage - 1}`,
    action: {
      type: "message",
      label: "上一頁",
      text: `${pageNavPrefix}${safePage - 1}`,
    },
  };

  const nextBtn = {
    title: "NEXT >",
    sub: `PAGE ${safePage + 2}/${totalPages}`,
    icon: "next",
    command: `${pageNavPrefix}${safePage + 1}`,
    action: {
      type: "message",
      label: "下一頁",
      text: `${pageNavPrefix}${safePage + 1}`,
    },
  };

  const slots = [];

  if (safePage === 0) {
    // 第一頁：格1~4 選項，格5 下一頁，格6 CANCEL
    for (let i = 0; i < 4; i++) {
      slots.push(
        pageItems[i]
          ? { ...pageItems[i], bounds: GRID_BOUNDS[i] }
          : {
              title: "",
              sub: "",
              icon: "none",
              isEmpty: true,
              bounds: GRID_BOUNDS[i],
              action: { type: "postback", label: " ", data: "action=noop" },
            },
      );
    }
    slots.push({ ...nextBtn, bounds: GRID_BOUNDS[4] });
    slots.push({ ...cancelBtn, bounds: GRID_BOUNDS[5] });
  } else if (safePage === totalPages - 1) {
    // 最後一頁：格1~4 最多4個選項，格5 上一頁，格6 CANCEL
    for (let i = 0; i < 4; i++) {
      slots.push(
        pageItems[i]
          ? { ...pageItems[i], bounds: GRID_BOUNDS[i] }
          : {
              title: "",
              sub: "",
              icon: "none",
              isEmpty: true,
              bounds: GRID_BOUNDS[i],
              action: { type: "postback", label: " ", data: "action=noop" },
            },
      );
    }
    slots.push({ ...prevBtn, bounds: GRID_BOUNDS[4] });
    slots.push({ ...cancelBtn, bounds: GRID_BOUNDS[5] });
  } else {
    // 第二頁以後的中間頁：格1~3 選項，格4 上一頁，格5 下一頁，格6 CANCEL
    for (let i = 0; i < 3; i++) {
      slots.push(
        pageItems[i]
          ? { ...pageItems[i], bounds: GRID_BOUNDS[i] }
          : {
              title: "",
              sub: "",
              icon: "none",
              isEmpty: true,
              bounds: GRID_BOUNDS[i],
              action: { type: "postback", label: " ", data: "action=noop" },
            },
      );
    }
    slots.push({ ...prevBtn, bounds: GRID_BOUNDS[3] });
    slots.push({ ...nextBtn, bounds: GRID_BOUNDS[4] });
    slots.push({ ...cancelBtn, bounds: GRID_BOUNDS[5] });
  }

  return { buttons: slots, currentPage: safePage, totalPages };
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
    if (!text) return;
    const chars = String(text).toUpperCase().split("");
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
    if (type === "none") {
      return;
    } else if (type === "kbd") {
      strokeRect(cx - 46, cy - 26, 92, 52, 5, gr, gg, gb);
      fillRect(cx - 34, cy - 14, 12, 10, gr, gg, gb);
      fillRect(cx - 16, cy - 14, 12, 10, gr, gg, gb);
      fillRect(cx + 2, cy - 14, 12, 10, gr, gg, gb);
      fillRect(cx + 20, cy - 14, 12, 10, gr, gg, gb);
      fillRect(cx - 26, cy + 4, 52, 10, gr, gg, gb);
    } else if (type === "prev") {
      fillRect(cx + 12, cy - 28, 8, 56, gr, gg, gb);
      fillRect(cx + 2, cy - 20, 10, 40, gr, gg, gb);
      fillRect(cx - 8, cy - 12, 10, 24, gr, gg, gb);
      fillRect(cx - 18, cy - 5, 10, 10, gr, gg, gb);
    } else if (type === "next") {
      fillRect(cx - 20, cy - 28, 8, 56, gr, gg, gb);
      fillRect(cx - 12, cy - 20, 10, 40, gr, gg, gb);
      fillRect(cx - 2, cy - 12, 10, 24, gr, gg, gb);
      fillRect(cx + 8, cy - 5, 10, 10, gr, gg, gb);
    } else if (type === "say") {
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

    if (btn.isEmpty) {
      fillRect(x, y, w, h, 22, 25, 31);
      strokeRect(x, y, w, h, 2, 65, 72, 85);
      return;
    }

    const isCancel = btn.icon === "stop";
    const isHighlight = btn.icon === "kbd" || btn.activeHighlight;

    fillRect(
      x,
      y,
      w,
      h,
      isCancel ? 42 : isHighlight ? 44 : 30,
      isCancel ? 26 : isHighlight ? 39 : 35,
      isCancel ? 30 : 43,
    );
    strokeRect(
      x,
      y,
      w,
      h,
      3,
      isCancel ? 220 : 212,
      isCancel ? 75 : 175,
      isCancel ? 75 : 55,
    );

    const cx = b.x + Math.floor(b.width / 2);
    drawIcon(btn.icon, cx, b.y + 135);

    // 根據標題長度自動調整字體比例，避免長文字超出格子邊界
    const titleStr = String(btn.title || "");
    const titleScale = titleStr.length > 9 ? 4 : titleStr.length > 7 ? 5 : 6;
    drawText(
      titleStr,
      cx,
      b.y + 215,
      titleScale,
      isCancel ? 248 : 245,
      isCancel ? 130 : 215,
      isCancel ? 130 : 115,
    );
    drawText(btn.sub || "", cx, b.y + 285, 3, 170, 180, 195);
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
  if (!accessToken || !userId || !richMenuId) return;

  await fetch(
    `https://api.line.me/v2/bot/user/${userId}/richmenu/${richMenuId}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
}

/**
 * 上傳並建立一個 Rich Menu 實例 (支援自訂按鈕陣列 customButtons)
 */
async function uploadRichMenuInstance(
  accessToken,
  menuName,
  fiveCommands,
  customButtons = null,
  chatBarText = "🏠 家居遙控選單",
) {
  const menuButtons = customButtons || buildMenuButtonsArray(fiveCommands);

  const richMenuPayload = {
    size: { width: MENU_WIDTH, height: MENU_HEIGHT },
    selected: true,
    name: menuName,
    chatBarText,
    areas: menuButtons.map((btn) => ({
      bounds: btn.bounds,
      action: btn.action || {
        type: "message",
        label: btn.title || " ",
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
 * 通用動態分頁 Rich Menu 切換器 (支援 /say、/cctv、/device 等所有互動式技能)
 * 根據按鈕內容與頁碼自動計算 Hash 簽名並快取，翻頁秒速切換零重複繪圖
 */
async function setDynamicPagedRichMenu(
  userId,
  items,
  page = 0,
  pageNavPrefix = "/page_",
  chatBarText = "🎛️ 互動控制台",
) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50 || !userId) return false;

  try {
    const { buttons, currentPage, totalPages } = buildPaginatedSixGrid(
      items,
      page,
      pageNavPrefix,
    );
    const sigPayload = JSON.stringify({
      chatBarText,
      buttons: buttons.map((b) => ({
        t: b.title,
        s: b.sub,
        i: b.icon,
        a: b.action,
      })),
    });
    const hash = crypto
      .createHash("md5")
      .update(sigPayload)
      .digest("hex")
      .slice(0, 12);
    const menuName = `LuckyFamily_Dyn_${hash}`;

    let richMenuId = dynamicMenuIdCache.get(hash);

    if (!richMenuId) {
      const existingList = await getRichMenuList(accessToken);
      const found = existingList.find((m) => m.name === menuName);
      if (found) {
        richMenuId = found.richMenuId;
      } else {
        richMenuId = await uploadRichMenuInstance(
          accessToken,
          menuName,
          null,
          buttons,
          chatBarText,
        );
        logger.info(
          "LineRichMenu",
          `✅ 已建立動態分頁選單 [${menuName}] (Page ${currentPage + 1}/${totalPages}, ID: ${richMenuId})`,
        );
      }
      dynamicMenuIdCache.set(hash, richMenuId);
    }

    await linkRichMenuToUser(userId, richMenuId);
    return { ok: true, currentPage, totalPages };
  } catch (err) {
    logger.warn("LineRichMenu", `切換動態分頁選單失敗: ${err.message}`);
    return false;
  }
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

/**
 * 任務完成或取消 (/CANCEL) 後，還原該用戶原本的個人化或預設主選單
 */
async function restoreDefaultRichMenu(userId) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50 || !userId) return false;

  try {
    const existingList = await getRichMenuList(accessToken);
    const userMenuName = `LuckyFamily_User_${userId}`;
    const existingUserMenu = existingList.find((m) => m.name === userMenuName);

    if (existingUserMenu) {
      await linkRichMenuToUser(userId, existingUserMenu.richMenuId);
    } else {
      await fetch(`https://api.line.me/v2/bot/user/${userId}/richmenu`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    }
    logger.info("LineRichMenu", `🔄 已為用戶 [${userId}] 還原預設主選單`);
    return true;
  } catch (err) {
    logger.warn(
      "LineRichMenu",
      `還原用戶 [${userId}] 主選單失敗: ${err.message}`,
    );
    return false;
  }
}

module.exports = {
  setupDefaultRichMenu,
  rebuildRichMenu,
  buildUserCustomRichMenu,
  setDynamicPagedRichMenu,
  restoreDefaultRichMenu,
};
