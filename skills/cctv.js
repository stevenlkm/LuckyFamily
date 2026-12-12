const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("../utils/logger");

let lineRichMenu = null;
try {
  lineRichMenu = require("../utils/lineRichMenu");
} catch (e) {
  logger.warn("CctvSkill", "未載入 lineRichMenu 模組");
}

function isLinePlatform(msg) {
  if (!msg) return false;
  if (msg.platform && String(msg.platform).toLowerCase() === "line")
    return true;
  const cid = String(msg.chat?.id || "");
  return cid.startsWith("U") || cid.startsWith("C") || cid.startsWith("R");
}

/**
 * 解析 .env 中的 CCTV 鏡頭設定
 * 支援格式: RTSP_CAMERAS=大門:rtsp://...,客廳:rtsp://... 或單一 RTSP_URL
 */
function parseConfiguredCameras() {
  const cameras = [];
  const rawList = (
    process.env.RTSP_CAMERAS ||
    process.env.CCTV_CAMERAS ||
    ""
  ).trim();

  if (rawList) {
    const entries = rawList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    entries.forEach((item, idx) => {
      const colonIdx = item.indexOf(":");
      if (
        colonIdx > 0 &&
        !item.startsWith("rtsp://") &&
        !item.startsWith("http://")
      ) {
        const name = item.slice(0, colonIdx).trim();
        const url = item.slice(colonIdx + 1).trim();
        if (name && url) cameras.push({ id: idx + 1, name, url });
      } else {
        cameras.push({ id: idx + 1, name: `CAM ${idx + 1}`, url: item });
      }
    });
  } else if ((process.env.RTSP_URL || "").trim()) {
    cameras.push({ id: 1, name: "MAIN CAM", url: process.env.RTSP_URL.trim() });
  }

  return cameras;
}

function captureSnapshot(rtspUrl) {
  return new Promise((resolve, reject) => {
    const tmpImg = path.join(
      os.tmpdir(),
      `cctv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`,
    );
    execFile(
      "ffmpeg",
      [
        "-y",
        "-rtsp_transport",
        "tcp",
        "-i",
        rtspUrl,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        tmpImg,
      ],
      { timeout: 15000 },
      (err) => {
        if (err || !fs.existsSync(tmpImg)) {
          return reject(new Error(err ? err.message : "無法擷取 CCTV 畫面"));
        }
        resolve(tmpImg);
      },
    );
  });
}

async function sendCameraSnapshot(bot, chatId, cam, lineMode) {
  await bot.safeSendMessage(chatId, `📷 正在擷取 [${cam.name}] 即時畫面...`);
  let imgPath = null;
  try {
    imgPath = await captureSnapshot(cam.url);
    if (typeof bot.sendPhoto === "function") {
      await bot.sendPhoto(chatId, imgPath, {
        caption: `📹 ${cam.name} (${new Date().toLocaleTimeString("zh-HK")})`,
      });
    } else {
      await bot.safeSendMessage(
        chatId,
        `✅ [${cam.name}] 畫面已擷取：${imgPath}`,
      );
    }
  } catch (err) {
    logger.error("CctvSkill", `擷取鏡頭 [${cam.name}] 失敗`, err);
    await bot.safeSendMessage(
      chatId,
      `❌ 擷取 [${cam.name}] 畫面失敗: ${err.message}`,
    );
  } finally {
    if (imgPath && fs.existsSync(imgPath)) {
      setTimeout(() => {
        try {
          fs.unlinkSync(imgPath);
        } catch (e) {}
      }, 5000);
    }
    if (
      lineMode &&
      lineRichMenu &&
      typeof lineRichMenu.restoreDefaultRichMenu === "function"
    ) {
      lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
    }
  }
}

async function promptLineCctvMenu(bot, chatId, cameras, page = 0) {
  const menuItems = cameras.map((cam) => ({
    title: cam.name.toUpperCase().slice(0, 11),
    sub: `CAMERA #${cam.id}`,
    icon: "cctv",
    command: `/cctv ${cam.name}`,
    action: {
      type: "message",
      label: cam.name.slice(0, 20),
      text: `/cctv ${cam.name}`,
    },
  }));

  let pageInfo = { currentPage: 0, totalPages: 1 };
  if (
    lineRichMenu &&
    typeof lineRichMenu.setDynamicPagedRichMenu === "function"
  ) {
    const res = await lineRichMenu.setDynamicPagedRichMenu(
      chatId,
      menuItems,
      page,
      "/cctv_p",
      "📹 CCTV 鏡頭選擇",
    );
    if (res && res.ok) pageInfo = res;
  }

  const listText = cameras.map((c) => `• ${c.id}. ${c.name}`).join("\n");
  const pageTag =
    pageInfo.totalPages > 1
      ? ` (第 ${pageInfo.currentPage + 1}/${pageInfo.totalPages} 頁)`
      : "";

  await bot.safeSendMessage(
    chatId,
    `📹 【CCTV 閉路電視監控】${pageTag}\n` +
      `──────────────\n` +
      `${listText}\n\n` +
      `👇 請點選下方六宮格鏡頭查看即時畫面（或按 CANCEL 離開）：`,
  );
}

module.exports = {
  name: "CCTV Monitor",
  description: "擷取並傳送家居閉路電視即時畫面",
  commands: [
    {
      cmd: "cctv_page",
      desc: "切換 CCTV 動態選單分頁",
      regex: /^\/cctv_p(\d+)$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const targetPage = parseInt(match[1], 10) || 0;
        const cameras = parseConfiguredCameras();
        if (cameras.length === 0) {
          return bot.safeSendMessage(chatId, "⚠️ 系統尚未設定任何 CCTV 鏡頭。");
        }
        promptLineCctvMenu(bot, chatId, cameras, targetPage);
      },
    },
    {
      cmd: "cctv",
      desc: "查看閉路電視即時畫面 (支援 `/cctv` 互動選單或 `/cctv 鏡頭名稱`)",
      regex: /^\/cctv(?:\s+(.+))?$/i,
      handler: async (bot, msg, match) => {
        const chatId = msg.chat.id;
        const lineMode = isLinePlatform(msg);
        const query = match[1] ? match[1].trim() : null;
        const cameras = parseConfiguredCameras();

        if (cameras.length === 0) {
          return bot.safeSendMessage(
            chatId,
            "⚠️ 系統尚未在 `.env` 設定 `RTSP_CAMERAS` 或 `RTSP_URL`。",
          );
        }

        // 若僅有 1 個鏡頭或有指定鏡頭名稱，直接截圖
        if (query || cameras.length === 1) {
          let targetCam = cameras[0];
          if (query) {
            const qLow = query.toLowerCase();
            const found = cameras.find(
              (c) =>
                String(c.id) === qLow ||
                c.name.toLowerCase() === qLow ||
                c.name.toLowerCase().includes(qLow),
            );
            if (!found) {
              return bot.safeSendMessage(
                chatId,
                `⚠️ 找不到名稱為「${query}」的鏡頭。\n可用鏡頭：${cameras.map((c) => c.name).join("、")}`,
              );
            }
            targetCam = found;
          }
          return sendCameraSnapshot(bot, chatId, targetCam, lineMode);
        }

        // 多鏡頭且未指定名稱：LINE 平台開啟動態分頁六宮格選單
        if (lineMode) {
          return promptLineCctvMenu(bot, chatId, cameras, 0);
        }

        // Telegram 平台列出鏡頭清單
        const list = cameras.map((c) => `• \`/cctv ${c.name}\``).join("\n");
        return bot.safeSendMessage(
          chatId,
          `📹 *可用 CCTV 鏡頭清單：*\n${list}`,
          { parse_mode: "Markdown" },
        );
      },
    },
  ],
};
