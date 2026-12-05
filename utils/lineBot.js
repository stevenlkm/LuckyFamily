const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { Readable } = require("stream");
const logger = require("./logger");

// 暫存媒體檔案映射表 (供 Line API 透過 HTTPS 讀取截圖與錄音)
const tempMediaStore = new Map();

// Line 用戶多輪對話狀態 (支援 /say, /google, /print 兩步輸入)
const pendingReplyMap = new Map();

/**
 * 清理 Markdown 符號，讓 Line 純文字訊息更美觀易讀
 */
function stripMarkdown(text) {
  if (!text) return "";
  return String(text)
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`{1,3}([\s\S]*?)`{1,3}/g, "$1");
}

/**
 * 將 Telegram Inline Keyboard 轉換為 Line Quick Reply 按鈕
 */
function convertKeyboardToQuickReply(replyMarkup) {
  if (!replyMarkup || !Array.isArray(replyMarkup.inline_keyboard))
    return undefined;

  const items = [];
  replyMarkup.inline_keyboard.forEach((row) => {
    row.forEach((btn) => {
      if (btn.text && btn.callback_data && items.length < 13) {
        items.push({
          type: "action",
          action: {
            type: "postback",
            label: btn.text.substring(0, 20), // Line Quick Reply label 上限 20 字元
            data: btn.callback_data,
            displayText: btn.text,
          },
        });
      }
    });
  });

  return items.length > 0 ? { items } : undefined;
}

/**
 * 註冊臨時媒體檔案並回傳公開 HTTPS URL
 */
function registerTempMedia(filePath, contentType) {
  const baseUrl = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (!baseUrl) return null;

  const token = crypto.randomBytes(16).toString("hex");
  tempMediaStore.set(token, {
    filePath,
    contentType,
    expiresAt: Date.now() + 10 * 60 * 1000, // 10 分鐘後自動過期清理
  });

  return `${baseUrl}/media/${token}`;
}

// 定期清理過期媒體檔案
setInterval(() => {
  const now = Date.now();
  for (const [token, item] of tempMediaStore.entries()) {
    if (now > item.expiresAt) {
      if (fs.existsSync(item.filePath)) {
        fs.unlink(item.filePath, () => {});
      }
      tempMediaStore.delete(token);
    }
  }
}, 60 * 1000);

/**
 * 呼叫 Line Messaging API 發送訊息 (優先使用 replyToken，超時或無 token 則自動降級為 Push API)
 */
async function sendLineMessages(userId, messages, replyState = null) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || !userId || !messages || messages.length === 0) return;

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
  };

  // 若仍有未使用的 replyToken 且未超過 45 秒，使用免費 Reply API
  if (
    replyState &&
    replyState.token &&
    !replyState.used &&
    Date.now() - replyState.timestamp < 45000
  ) {
    replyState.used = true;
    try {
      const res = await fetch("https://api.line.me/v2/bot/message/reply", {
        method: "POST",
        headers,
        body: JSON.stringify({
          replyToken: replyState.token,
          messages: messages.slice(0, 5),
        }),
      });
      if (res.ok) return;
      const errText = await res.text();
      logger.warn("LineBot", `Reply API 失敗，自動降級為 Push API: ${errText}`);
    } catch (err) {
      logger.warn(
        "LineBot",
        `Reply API 異常，自動降級為 Push API: ${err.message}`,
      );
    }
  }

  // 使用 Push API 發送
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers,
      body: JSON.stringify({
        to: userId,
        messages: messages.slice(0, 5),
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      logger.error("LineBot", `Push API 發送失敗 [User:${userId}]: ${errText}`);
    }
  } catch (err) {
    logger.error("LineBot", `Push API 網絡異常 [User:${userId}]`, err);
  }
}

/**
 * 主動推播純文字通知給所有 Line 管理員 (用於行事曆提醒等系統廣播)
 */
async function pushToLineAdmins(text) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) return;

  const adminIds = (
    process.env.ADMIN_LINE_IDS ||
    process.env.ALLOWED_LINE_IDS ||
    ""
  )
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  const cleanText = stripMarkdown(text);
  for (const lineUserId of adminIds) {
    await sendLineMessages(lineUserId, [{ type: "text", text: cleanText }]);
  }
}

/**
 * 建立與 Telegram Bot 完全相容的 Line Proxy Adapter，讓所有現有 Skill 零修改互通
 */
function createLineBotAdapter(tgBot, replyState) {
  const adapter = Object.create(tgBot);

  adapter.safeSendMessage = async function (chatId, text, options = {}) {
    const cleanText = stripMarkdown(text);
    const quickReply = convertKeyboardToQuickReply(options.reply_markup);
    const msgPayload = { type: "text", text: cleanText };
    if (quickReply) msgPayload.quickReply = quickReply;

    await sendLineMessages(chatId, [msgPayload], replyState);

    // 模擬 Telegram 回傳 sentMsg 物件供 onReplyToMessage 使用
    return { message_id: `line_${Date.now()}`, chat: { id: chatId } };
  };

  adapter.sendMessage = adapter.safeSendMessage;

  adapter.sendPhoto = async function (chatId, photoInput, options = {}) {
    const tmpImg = path.join(os.tmpdir(), `line_img_${Date.now()}.jpg`);

    // 將 Stream 或檔案路徑複製到臨時目錄供 Line 下載
    if (typeof photoInput === "string" && fs.existsSync(photoInput)) {
      fs.copyFileSync(photoInput, tmpImg);
    } else if (photoInput && typeof photoInput.pipe === "function") {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(tmpImg);
        photoInput.pipe(ws);
        ws.on("finish", resolve);
        ws.on("error", reject);
      });
    }

    const publicUrl = registerTempMedia(tmpImg, "image/jpeg");
    const msgs = [];

    if (publicUrl) {
      msgs.push({
        type: "image",
        originalContentUrl: publicUrl,
        previewImageUrl: publicUrl,
      });
    } else {
      msgs.push({
        type: "text",
        text: "⚠️ 已成功擷取畫面，但未在 .env 設定 PUBLIC_BASE_URL，無法透過 Line 顯示圖片。",
      });
    }

    if (options.caption) {
      msgs.push({ type: "text", text: stripMarkdown(options.caption) });
    }

    await sendLineMessages(chatId, msgs, replyState);
  };

  adapter.sendVoice = async function (chatId, voicePath, options = {}) {
    const tmpAudio = path.join(os.tmpdir(), `line_aud_${Date.now()}.m4a`);
    if (typeof voicePath === "string" && fs.existsSync(voicePath)) {
      fs.copyFileSync(voicePath, tmpAudio);
    }

    const publicUrl = registerTempMedia(tmpAudio, "audio/mp4");
    const msgs = [];

    if (publicUrl) {
      msgs.push({
        type: "audio",
        originalContentUrl: publicUrl,
        duration: 60000,
      });
    } else {
      msgs.push({
        type: "text",
        text: "⚠️ 錄音已完成，但未在 .env 設定 PUBLIC_BASE_URL，無法透過 Line 傳送音訊檔。",
      });
    }

    if (options.caption) {
      msgs.push({ type: "text", text: stripMarkdown(options.caption) });
    }

    await sendLineMessages(chatId, msgs, replyState);
  };

  adapter.downloadFile = async function (lineMessageId, destDir) {
    const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
    const url = `https://api-data.line.me/v2/bot/message/${lineMessageId}/content`;

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!res.ok) {
      throw new Error(`從 Line 下載檔案失敗 (HTTP ${res.status})`);
    }

    const contentType = res.headers.get("content-type") || "";
    let ext = ".bin";
    if (contentType.includes("jpeg") || contentType.includes("jpg"))
      ext = ".jpg";
    else if (contentType.includes("png")) ext = ".png";
    else if (contentType.includes("pdf")) ext = ".pdf";

    const destPath = path.join(destDir, `line_dl_${Date.now()}${ext}`);
    const arrayBuffer = await res.arrayBuffer();
    fs.writeFileSync(destPath, Buffer.from(arrayBuffer));
    return destPath;
  };

  adapter.answerCallbackQuery = async function (queryId, options = {}) {
    if (options.text) {
      await sendLineMessages(
        replyState.userId,
        [{ type: "text", text: `⏳ ${options.text}` }],
        replyState,
      );
    }
  };

  adapter.onReplyToMessage = function (chatId, msgId, listener) {
    pendingReplyMap.set(chatId, listener);
  };

  adapter.removeListener = function (event, listener) {
    // 清理對應的對話等待狀態
    for (const [k, v] of pendingReplyMap.entries()) {
      if (v === listener) pendingReplyMap.delete(k);
    }
  };

  return adapter;
}

/**
 * 處理單一 Line Webhook 事件
 */
async function handleLineEvent(event, tgBot, loadedSkills) {
  const userId =
    event.source &&
    (event.source.userId || event.source.groupId || event.source.roomId);
  if (!userId) return;

  const allowedLineIds = (process.env.ALLOWED_LINE_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  const replyState = {
    userId,
    token: event.replyToken,
    timestamp: Date.now(),
    used: false,
  };

  // 白名單權限驗證
  if (allowedLineIds.length > 0 && !allowedLineIds.includes(userId)) {
    logger.warn("LineAuth", `拒絕存取未授權 Line 用戶 - UserID: ${userId}`);
    await sendLineMessages(
      userId,
      [
        {
          type: "text",
          text: `⛔ 存取被拒絕：你的 Line User ID (${userId}) 不在白名單內。`,
        },
      ],
      replyState,
    );
    return;
  }

  const lineAdapter = createLineBotAdapter(tgBot, replyState);

  // 1. 處理按鈕點擊 Postback 事件 (對應 Telegram Inline Keyboard)
  if (event.type === "postback" && event.postback && event.postback.data) {
    const data = event.postback.data;
    logger.info("LineBot", `收到 Postback [User:${userId}]: ${data}`);

    const fakeQuery = {
      id: `line_cb_${Date.now()}`,
      message: { chat: { id: userId } },
      data: data,
    };

    if (data.startsWith("cctv_")) {
      const camKey = data.replace("cctv_", "");
      const cctvModule = require("../skills/cctv");
      cctvModule.captureRtspSnapshot(lineAdapter, userId, camKey);
    } else if (data.startsWith("dev_")) {
      const actionKey = data.replace("dev_", "");
      const deviceModule = require("../skills/device");
      deviceModule.handleDeviceCallback(lineAdapter, fakeQuery, actionKey);
    }
    return;
  }

  // 2. 處理訊息事件 (文字 / 圖片 / 檔案)
  if (event.type === "message" && event.message) {
    const msgType = event.message.type;
    const text = msgType === "text" ? event.message.text.trim() : "";

    // 建構模擬 Telegram msg 物件
    const fakeMsg = {
      chat: { id: userId },
      from: { id: userId, first_name: "Line User" },
      text: text,
    };

    if (msgType === "image") {
      fakeMsg.photo = [{ file_id: event.message.id }];
    } else if (msgType === "file") {
      fakeMsg.document = {
        file_id: event.message.id,
        file_name: event.message.fileName || "line_document.pdf",
      };
    }

    // 檢查是否處於多輪對話等待狀態 (如 /say, /google, /print)
    if (pendingReplyMap.has(userId)) {
      const listener = pendingReplyMap.get(userId);
      pendingReplyMap.delete(userId);
      listener(fakeMsg);

      // 若用戶輸入的是 / 開頭新指令，退出對話後繼續往下執行該指令
      if (!text.startsWith("/")) return;
    }

    if (msgType !== "text") return;

    logger.info("LineBot", `收到訊息 [User:${userId}]: ${text}`);

    // 內建 /start 或 /help 指令
    if (/^\/(start|help)$/i.test(text)) {
      let helpMsg = `🏠 Mac Studio 家居遙控系統 (Line 雙通道版)\n\n可用指令：\n\n`;
      loadedSkills.forEach((skill) => {
        helpMsg += `【${skill.description || skill.name}】\n`;
        skill.commands.forEach((c) => {
          helpMsg += `🔹 /${c.cmd} - ${stripMarkdown(c.desc)}\n`;
        });
        helpMsg += `\n`;
      });
      await lineAdapter.safeSendMessage(userId, helpMsg.trim());
      return;
    }

    // 遍歷所有已載入的 Skills 進行指令匹配
    for (const skill of loadedSkills) {
      if (!Array.isArray(skill.commands)) continue;
      for (const cmdObj of skill.commands) {
        const pattern =
          cmdObj.regex || new RegExp(`^\\/${cmdObj.cmd}(?:\\s+.*)?$`);
        const match = text.match(pattern);
        if (match) {
          cmdObj.handler(lineAdapter, fakeMsg, match);
          return;
        }
      }
    }
  }
}

/**
 * 啟動 Line Webhook HTTP Server
 */
function startLineServer(tgBot, loadedSkills) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const channelSecret = process.env.LINE_CHANNEL_SECRET;

  if (!accessToken || !channelSecret) {
    logger.info(
      "LineBot",
      "未在 .env 設定 LINE_CHANNEL_ACCESS_TOKEN 或 LINE_CHANNEL_SECRET，跳過啟動 Line Bot。",
    );
    return;
  }

  const port = parseInt(process.env.LINE_PORT || "3005", 10);

  const server = http.createServer((req, res) => {
    // 1. 臨時媒體檔案提供路由 (供 Line 伺服器下載 CCTV 截圖或錄音)
    if (req.method === "GET" && req.url.startsWith("/media/")) {
      const token = req.url.replace("/media/", "").split("?")[0];
      const media = tempMediaStore.get(token);

      if (!media || !fs.existsSync(media.filePath)) {
        res.writeHead(404);
        return res.end("Media Not Found or Expired");
      }

      res.writeHead(200, { "Content-Type": media.contentType });
      return fs.createReadStream(media.filePath).pipe(res);
    }

    // 2. 健康檢查路由
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({ status: "ok", service: "LuckyFamily Line Bot" }),
      );
    }

    // 3. Line Webhook 接收路由
    if (req.method === "POST" && req.url === "/line/webhook") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        // 驗證 X-Line-Signature (HMAC-SHA256)
        const signature = req.headers["x-line-signature"];
        const hash = crypto
          .createHmac("sha256", channelSecret)
          .update(body)
          .digest("base64");

        if (signature !== hash) {
          logger.warn("LineBot", "Webhook 簽章驗證失敗，已拒絕非法請求！");
          res.writeHead(401);
          return res.end("Invalid Signature");
        }

        // Line 規範：必須立即回傳 200 OK
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");

        try {
          const parsed = JSON.parse(body);
          if (Array.isArray(parsed.events)) {
            parsed.events.forEach((ev) => {
              handleLineEvent(ev, tgBot, loadedSkills).catch((err) => {
                logger.error("LineBot", "處理 Line 事件時發生異常", err);
              });
            });
          }
        } catch (err) {
          logger.error("LineBot", "解析 Line Webhook JSON 失敗", err);
        }
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  server.listen(port, () => {
    logger.info(
      "LineBot",
      `🟢 Line Bot Webhook Server 已成功啟動於 Port ${port} (路徑: /line/webhook)`,
    );
  });
}

module.exports = {
  startLineServer,
  pushToLineAdmins,
};
