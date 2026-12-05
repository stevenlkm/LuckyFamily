const zlib = require("zlib");
const logger = require("./logger");

const RICH_MENU_NAME = "LuckyFamily_Main_Menu_v2";
const MENU_WIDTH = 1200;
const MENU_HEIGHT = 810;

// 六宮格按鈕定義 (1200 x 810, 2行 x 3列, 每格 400 x 405)
const MENU_BUTTONS = [
  {
    title: "CALENDAR",
    sub: "TODAY SCHEDULE",
    icon: "cal",
    command: "/calendar",
    bounds: { x: 0, y: 0, width: 400, height: 405 },
  },
  {
    title: "CCTV",
    sub: "LIVE CAMERAS",
    icon: "cctv",
    command: "/cctv",
    bounds: { x: 400, y: 0, width: 400, height: 405 },
  },
  {
    title: "DEVICES",
    sub: "SMART HOME",
    icon: "dev",
    command: "/device",
    bounds: { x: 800, y: 0, width: 400, height: 405 },
  },
  {
    title: "RECORD",
    sub: "60S VOICE AI",
    icon: "mic",
    command: "/record",
    bounds: { x: 0, y: 405, width: 400, height: 405 },
  },
  {
    title: "CHIME",
    sub: "DOORBELL SOUND",
    icon: "bell",
    command: "/chime",
    bounds: { x: 400, y: 405, width: 400, height: 405 },
  },
  {
    title: "HELP",
    sub: "ALL COMMANDS",
    icon: "help",
    command: "/help",
    bounds: { x: 800, y: 405, width: 400, height: 405 },
  },
];

// 5x7 像素點陣字庫 (確保零外部字型依賴依然清晰銳利)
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
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  0: ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  6: ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

/**
 * 純 Node.js 原生 PNG 圖像生成器 (黑金主題六宮格選單)
 */
function generateRichMenuPngBuffer() {
  const width = MENU_WIDTH;
  const height = MENU_HEIGHT;
  // 每行包含 1 byte filter type + width * 3 bytes (RGB)
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride);

  // 1. 填充深邃黑金背景 (#12151A)
  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG Filter None
    for (let x = 0; x < width; x++) {
      const idx = rowOffset + 1 + x * 3;
      raw[idx] = 18; // R
      raw[idx + 1] = 21; // G
      raw[idx + 2] = 26; // B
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

  // 繪製向量風格像素圖示
  const drawIcon = (type, cx, cy) => {
    const gr = 235,
      gg = 195,
      gb = 85; // 香檳金
    if (type === "cal") {
      strokeRect(cx - 38, cy - 32, 76, 68, 5, gr, gg, gb);
      fillRect(cx - 38, cy - 32, 76, 18, gr, gg, gb);
      fillRect(cx - 20, cy - 42, 8, 16, gr, gg, gb);
      fillRect(cx + 12, cy - 42, 8, 16, gr, gg, gb);
      fillRect(cx - 18, cy + 4, 12, 12, gr, gg, gb);
      fillRect(cx + 6, cy + 4, 12, 12, gr, gg, gb);
    } else if (type === "cctv") {
      strokeRect(cx - 42, cy - 26, 84, 52, 5, gr, gg, gb);
      strokeRect(cx - 16, cy - 14, 32, 28, 5, gr, gg, gb);
      fillRect(cx + 22, cy - 16, 8, 8, 220, 70, 70); // 錄影紅點
    } else if (type === "dev") {
      strokeRect(cx - 28, cy - 36, 56, 72, 5, gr, gg, gb);
      fillRect(cx - 6, cy - 18, 12, 18, gr, gg, gb);
      fillRect(cx - 12, cy + 12, 24, 6, gr, gg, gb);
    } else if (type === "mic") {
      fillRect(cx - 14, cy - 38, 28, 44, gr, gg, gb);
      strokeRect(cx - 24, cy - 14, 48, 30, 5, gr, gg, gb);
      fillRect(cx - 3, cy + 16, 6, 18, gr, gg, gb);
      fillRect(cx - 18, cy + 32, 36, 6, gr, gg, gb);
    } else if (type === "bell") {
      fillRect(cx - 22, cy - 26, 44, 38, gr, gg, gb);
      fillRect(cx - 32, cy + 12, 64, 8, gr, gg, gb);
      fillRect(cx - 8, cy + 22, 16, 10, gr, gg, gb);
    } else if (type === "help") {
      strokeRect(cx - 34, cy - 34, 68, 68, 5, gr, gg, gb);
      fillRect(cx - 18, cy - 16, 36, 6, gr, gg, gb);
      fillRect(cx - 18, cy - 2, 36, 6, gr, gg, gb);
      fillRect(cx - 18, cy + 12, 24, 6, gr, gg, gb);
    }
  };

  // 2. 繪製六宮格卡片、邊框、圖示與文字
  MENU_BUTTONS.forEach((btn) => {
    const b = btn.bounds;
    const pad = 14;
    const x = b.x + pad;
    const y = b.y + pad;
    const w = b.width - pad * 2;
    const h = b.height - pad * 2;

    // 卡片底色 (#1E232B)
    fillRect(x, y, w, h, 30, 35, 43);
    // 香檳金邊框 (#D4AF37)
    strokeRect(x, y, w, h, 3, 212, 175, 55);

    const cx = b.x + Math.floor(b.width / 2);
    drawIcon(btn.icon, cx, b.y + 135);
    drawText(btn.title, cx, b.y + 215, 6, 245, 215, 115);
    drawText(btn.sub, cx, b.y + 285, 3, 170, 180, 195);
  });

  // 3. 組裝標準 PNG 二進制檔案 (Signature + IHDR + IDAT + IEND)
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
  ihdrData[8] = 8; // Bit depth
  ihdrData[9] = 2; // Color type: RGB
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

/**
 * 將指定 Rich Menu 直接強制綁定到特定用戶 (解決手機緩存唔顯示問題)
 */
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
 * 建立 Rich Menu、上傳純 Node 生成的 PNG 並設為全頻道及管理員預設選單
 */
async function createAndActivateRichMenu(accessToken, targetUserId = null) {
  const richMenuPayload = {
    size: { width: MENU_WIDTH, height: MENU_HEIGHT },
    selected: true,
    name: RICH_MENU_NAME,
    chatBarText: "🏠 家居遙控選單",
    areas: MENU_BUTTONS.map((btn) => ({
      bounds: btn.bounds,
      action: {
        type: "message",
        label: btn.title,
        text: btn.command,
      },
    })),
  };

  // 1. 建立 Rich Menu 取得 richMenuId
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

  // 2. 生成純 Node PNG 並上傳至 Line Data API
  const imgBuffer = generateRichMenuPngBuffer();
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

  // 3. 設為全頻道預設選單
  const defaultRes = await fetch(
    `https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  if (!defaultRes.ok) {
    const errText = await defaultRes.text();
    throw new Error(`設定預設 Rich Menu 失敗: ${errText}`);
  }

  // 4. 同時強制綁定到所有白名單/管理員 User ID (即時生效)
  const userIds = new Set(
    (process.env.ALLOWED_LINE_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.startsWith("U")),
  );
  if (targetUserId && targetUserId.startsWith("U")) {
    userIds.add(targetUserId);
  }

  for (const uid of userIds) {
    await linkRichMenuToUser(uid, richMenuId);
  }

  return richMenuId;
}

async function setupDefaultRichMenu() {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) return;

  try {
    const existingList = await getRichMenuList(accessToken);
    const found = existingList.find((m) => m.name === RICH_MENU_NAME);

    if (found) {
      logger.info(
        "LineRichMenu",
        `預設 Rich Menu 已存在 (${found.richMenuId})`,
      );
      return found.richMenuId;
    }

    logger.info(
      "LineRichMenu",
      "正在使用純 Node 引擎繪製並部署 Line 圖文選單...",
    );
    const newId = await createAndActivateRichMenu(accessToken);
    logger.info("LineRichMenu", `✅ Line Rich Menu 部署成功！ID: ${newId}`);
    return newId;
  } catch (err) {
    logger.error("LineRichMenu", "自動部署 Rich Menu 失敗", err);
  }
}

async function rebuildRichMenu(targetUserId = null) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) {
    throw new Error("未設定有效的 LINE_CHANNEL_ACCESS_TOKEN");
  }

  const existingList = await getRichMenuList(accessToken);
  for (const menu of existingList) {
    await deleteRichMenu(accessToken, menu.richMenuId);
  }

  return await createAndActivateRichMenu(accessToken, targetUserId);
}

module.exports = {
  setupDefaultRichMenu,
  rebuildRichMenu,
};
