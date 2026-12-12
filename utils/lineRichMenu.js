const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFile } = require("child_process");
const logger = require("./logger");

const CACHE_FILE = path.join(__dirname, "..", "data", "line_richmenus.json");
const ASSETS_DIR = path.join(__dirname, "..", "assets");

let cachedMenus = {
  say_default: null, // /say 進入時 (第2格為 /say2)
  say_from_2: null, // /say2 進入時 (第2格反轉為 /say)
};

function loadCacheFromDisk() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
      cachedMenus = { ...cachedMenus, ...parsed };
    }
  } catch (e) {
    logger.warn("LineRichMenu", `讀取 Rich Menu 快取失敗: ${e.message}`);
  }
}

function saveCacheToDisk() {
  try {
    const dir = path.dirname(CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cachedMenus, null, 2), "utf8");
  } catch (e) {
    logger.warn("LineRichMenu", `儲存 Rich Menu 快取失敗: ${e.message}`);
  }
}

function lineApiRequest(
  method,
  apiPath,
  bodyBuffer = null,
  contentType = "application/json",
  hostname = "api.line.me",
) {
  return new Promise((resolve, reject) => {
    const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim();
    if (!token) return reject(new Error("未設定 LINE_CHANNEL_ACCESS_TOKEN"));

    const headers = {
      Authorization: `Bearer ${token}`,
    };
    if (bodyBuffer) {
      headers["Content-Type"] = contentType;
      headers["Content-Length"] = Buffer.byteLength(bodyBuffer);
    }

    const req = https.request(
      {
        hostname,
        port: 443,
        path: apiPath,
        method,
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(data ? JSON.parse(data) : {});
            } catch (e) {
              resolve(data);
            }
          } else {
            reject(
              new Error(
                `LINE API ${method} ${apiPath} 失敗 (${res.statusCode}): ${data}`,
              ),
            );
          }
        });
      },
    );

    req.on("error", reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

/**
 * 利用 Mac Studio 內建 ffmpeg 自動生成 2500x843 六格黑金高對比 Rich Menu 按鈕底圖
 * 若用戶已有自訂圖片 assets/richmenu_say_default.png 或 assets/richmenu_say_from_2.png 則優先使用
 */
function ensureRichMenuImage(modeKey) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(ASSETS_DIR))
      fs.mkdirSync(ASSETS_DIR, { recursive: true });
    const imgPath = path.join(ASSETS_DIR, `richmenu_${modeKey}.png`);

    if (fs.existsSync(imgPath) && fs.statSync(imgPath).size > 1024) {
      return resolve(imgPath);
    }

    // 2500x843 (3列 x 2行，每格 833x421)
    const slot2Label =
      modeKey === "say_from_2" ? "/say (Local)" : "/say2 (Baby)";
    const filterComplex = [
      // 深色底板 (#14161c)
      "color=c=0x14161c:s=2500x843:d=1[bg]",
      // 格線分隔 (金色/灰階線條)
      "[bg]drawbox=x=832:y=0:w=3:h=843:color=0xd4af37@0.5:t=fill[g1]",
      "[g1]drawbox=x=1665:y=0:w=3:h=843:color=0xd4af37@0.5:t=fill[g2]",
      "[g2]drawbox=x=0:y=420:w=2500:h=3:color=0xd4af37@0.5:t=fill[g3]",
      // 第1格高亮背景 (開啟鍵盤)
      "[g3]drawbox=x=12:y=12:w=808:h=396:color=0xd4af37@0.18:t=fill[g4]",
      // 第5格警示底色 (/CANCEL)
      "[g4]drawbox=x=845:y=432:w=808:h=398:color=0xb91c1c@0.25:t=fill[g5]",
      // 繪製 6 格文字標籤
      `[g5]drawtext=text='OPEN KEYBOARD':fontcolor=0xfbbf24:fontsize=54:x=(833-text_w)/2:y=(421-text_h)/2[t1]`,
      `[t1]drawtext=text='${slot2Label}':fontcolor=white:fontsize=54:x=833+(833-text_w)/2:y=(421-text_h)/2[t2]`,
      `[t2]drawtext=text='/say4 (Master)':fontcolor=white:fontsize=54:x=1666+(834-text_w)/2:y=(421-text_h)/2[t3]`,
      `[t3]drawtext=text='/say8 (Living)':fontcolor=white:fontsize=54:x=(833-text_w)/2:y=421+(422-text_h)/2[t4]`,
      `[t4]drawtext=text='/CANCEL':fontcolor=0xf87171:fontsize=56:x=833+(833-text_w)/2:y=421+(422-text_h)/2[t5]`,
      `[t5]drawtext=text='HELP':fontcolor=0x93c5fd:fontsize=56:x=1666+(834-text_w)/2:y=421+(422-text_h)/2`,
    ].join(";");

    execFile(
      "ffmpeg",
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "nullsrc=s=2500x843:d=1",
        "-filter_complex",
        filterComplex,
        "-frames:v",
        "1",
        imgPath,
      ],
      (err) => {
        if (err || !fs.existsSync(imgPath)) {
          return reject(
            new Error(
              `ffmpeg 生成 Rich Menu 圖片失敗: ${err?.message || "未知錯誤"}`,
            ),
          );
        }
        resolve(imgPath);
      },
    );
  });
}

/**
 * 建構 6 格 Rich Menu 結構定義
 * 1. 打開鍵盤輸入訊息 (postback + inputOption: 'openKeyboard')
 * 2. /say2 (若已從 /say2 進入則反轉為 /say)
 * 3. /say4
 * 4. /say8
 * 5. /CANCEL
 * 6. HELP (/say0)
 */
function buildRichMenuPayload(modeKey) {
  const slot2Cmd = modeKey === "say_from_2" ? "/say" : "/say2";
  const slot2Label = modeKey === "say_from_2" ? "本機 /say" : "Baby /say2";

  return {
    size: { width: 2500, height: 843 },
    selected: true,
    name: `LuckyFamily_${modeKey}`,
    chatBarText: "語音廣播控制台",
    areas: [
      // 1. 左上：打開鍵盤輸入訊息
      {
        bounds: { x: 0, y: 0, width: 833, height: 421 },
        action: {
          type: "postback",
          label: "打開鍵盤輸入訊息",
          data: "action=open_say_keyboard",
          inputOption: "openKeyboard",
        },
      },
      // 2. 中上：/say2 (若已由 /say2 進入則轉成 /say)
      {
        bounds: { x: 833, y: 0, width: 833, height: 421 },
        action: {
          type: "message",
          label: slot2Label,
          text: slot2Cmd,
        },
      },
      // 3. 右上：/say4
      {
        bounds: { x: 1666, y: 0, width: 834, height: 421 },
        action: {
          type: "message",
          label: "Master /say4",
          text: "/say4",
        },
      },
      // 4. 左下：/say8
      {
        bounds: { x: 0, y: 421, width: 833, height: 422 },
        action: {
          type: "message",
          label: "Living /say8",
          text: "/say8",
        },
      },
      // 5. 中下：/CANCEL
      {
        bounds: { x: 833, y: 421, width: 833, height: 422 },
        action: {
          type: "message",
          label: "取消 /CANCEL",
          text: "/CANCEL",
        },
      },
      // 6. 右下：HELP
      {
        bounds: { x: 1666, y: 421, width: 834, height: 422 },
        action: {
          type: "message",
          label: "HELP",
          text: "/say0",
        },
      },
    ],
  };
}

/**
 * 確保指定模式的 Rich Menu 已在 LINE 平台註冊並上傳底圖，回傳 richMenuId
 */
async function getOrCreateSayRichMenuId(modeKey) {
  loadCacheFromDisk();
  if (cachedMenus[modeKey]) {
    return cachedMenus[modeKey];
  }

  const imgPath = await ensureRichMenuImage(modeKey);
  const payload = buildRichMenuPayload(modeKey);

  // 1. 建立 Rich Menu 取得 richMenuId
  const created = await lineApiRequest(
    "POST",
    "/v2/bot/richmenu",
    JSON.stringify(payload),
    "application/json",
    "api.line.me",
  );
  const richMenuId = created.richMenuId;
  if (!richMenuId) throw new Error("LINE API 未回傳 richMenuId");

  // 2. 上傳對應 PNG 圖片至 api-data.line.me
  const imgBuffer = fs.readFileSync(imgPath);
  await lineApiRequest(
    "POST",
    `/v2/bot/richmenu/${richMenuId}/content`,
    imgBuffer,
    "image/png",
    "api-data.line.me",
  );

  cachedMenus[modeKey] = richMenuId;
  saveCacheToDisk();
  logger.info(
    "LineRichMenu",
    `✅ 已自動註冊並快取動態選單 [${modeKey}] -> ${richMenuId}`,
  );
  return richMenuId;
}

/**
 * 針對單一 LINE 用戶動態切換底部 6 格選單
 * @param {string} userId LINE User ID
 * @param {number} currentMask 目前進入的廣播模式 mask (1 = /say, 2 = /say2)
 */
async function switchLineRichMenuForSay(userId, currentMask = 1) {
  if (!userId || !(process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim())
    return false;

  try {
    const modeKey = currentMask === 2 ? "say_from_2" : "say_default";
    const richMenuId = await getOrCreateSayRichMenuId(modeKey);
    await lineApiRequest(
      "POST",
      `/v2/bot/user/${encodeURIComponent(userId)}/richmenu/${richMenuId}`,
    );
    logger.info(
      "LineRichMenu",
      `🎛️ 已為用戶 [${userId}] 切換至動態選單 [${modeKey}]`,
    );
    return true;
  } catch (err) {
    logger.warn(
      "LineRichMenu",
      `切換用戶 [${userId}] Rich Menu 失敗 (不影響文字操作): ${err.message}`,
    );
    return false;
  }
}

/**
 * 廣播完成或按下 /CANCEL 時，將用戶還原為預設主選單
 */
async function restoreDefaultRichMenu(userId) {
  if (!userId || !(process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim())
    return false;

  try {
    const defaultMenuId = (process.env.LINE_DEFAULT_RICH_MENU_ID || "").trim();
    if (defaultMenuId) {
      await lineApiRequest(
        "POST",
        `/v2/bot/user/${encodeURIComponent(userId)}/richmenu/${defaultMenuId}`,
      );
    } else {
      // 解除個人專屬選單綁定，自動退回 LINE Official Account 預設主選單
      await lineApiRequest(
        "DELETE",
        `/v2/bot/user/${encodeURIComponent(userId)}/richmenu`,
      );
    }
    logger.info("LineRichMenu", `🔄 已為用戶 [${userId}] 還原預設 Rich Menu`);
    return true;
  } catch (err) {
    logger.warn(
      "LineRichMenu",
      `還原用戶 [${userId}] Rich Menu 失敗: ${err.message}`,
    );
    return false;
  }
}

module.exports = {
  switchLineRichMenuForSay,
  restoreDefaultRichMenu,
  getOrCreateSayRichMenuId,
};
