const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("./logger");
const lineRichMenu = require("./lineRichMenu");

const tempMediaStore = new Map();
const pendingReplyMap = new Map();
const lineProfileCache = new Map();

// 保留全域 Telegram Bot 參考，供省額度模式自動轉發後續媒體與報告
let globalTgBotRef = null;

/**
 * 檢查是否啟用省額度模式 (預設開啟 true，避免用爆每月 200 則 Push 額度)
 */
function isReplyOnlyMode() {
  return (process.env.LINE_REPLY_ONLY_MODE || "true").toLowerCase() === "true";
}

async function getLineUserDisplayName(userId) {
  if (!userId || !userId.startsWith("U")) return "Line User";
  if (lineProfileCache.has(userId)) return lineProfileCache.get(userId);

  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) return "Line User";

  try {
    const res = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const profile = await res.json();
      if (profile.displayName) {
        lineProfileCache.set(userId, profile.displayName);
        return profile.displayName;
      }
    }
  } catch (e) {}
  return "Line User";
}

function stripMarkdown(text) {
  if (!text) return "";
  return String(text)
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`{1,3}([\s\S]*?)`{1,3}/g, "$1");
}

function convertKeyboardToQuickReply(replyMarkup) {
  if (!replyMarkup || !Array.isArray(replyMarkup.inline_keyboard))
    return undefined;

  const items = [];
  replyMarkup.inline_keyboard.forEach((row) => {
    row.forEach((btn) => {
      if (items.length >= 13) return;

      if (btn.text && btn.direct_cmd) {
        items.push({
          type: "action",
          action: {
            type: "message",
            label: btn.text.substring(0, 20),
            text: btn.direct_cmd,
          },
        });
      } else if (btn.text && btn.callback_data) {
        items.push({
          type: "action",
          action: {
            type: "postback",
            label: btn.text.substring(0, 20),
            data: btn.callback_data,
            displayText: btn.text,
          },
        });
      }
    });
  });

  return items.length > 0 ? { items } : undefined;
}

function registerTempMedia(filePath, contentType) {
  const baseUrl = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (!baseUrl) return null;

  const token = crypto.randomBytes(16).toString("hex");
  tempMediaStore.set(token, {
    filePath,
    contentType,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });

  return `${baseUrl}/media/${token}`;
}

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
 * 呼叫 Line Messaging API 發送訊息
 * ⚠️ 當 LINE_REPLY_ONLY_MODE=true 時，嚴格只使用免費 Reply API，絕不呼叫會扣減 200 次額度的 Push API
 */
async function sendLineMessages(userId, messages, replyState = null) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || !userId || !messages || messages.length === 0)
    return false;

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
  };

  // 1. 優先使用免費 Reply API (不計入每月 200 則額度)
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
      if (res.ok) return true;
      const errText = await res.text();
      logger.warn("LineBot", `Reply API 失敗: ${errText}`);
    } catch (err) {
      logger.warn("LineBot", `Reply API 異常: ${err.message}`);
    }
  }

  // 2. 省額度防護：若已開啟 LINE_REPLY_ONLY_MODE，直接阻截 Push API 以保護 200 則月度額度
  if (isReplyOnlyMode()) {
    logger.info(
      "LineBot",
      `🛡️ [省額度模式] 已攔截 Line Push API [User:${userId}]，零消耗月度額度。`,
    );
    return false;
  }

  // 3. 非省額度模式下才使用 Push API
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
      return false;
    }
    return true;
  } catch (err) {
    logger.error("LineBot", `Push API 網絡異常 [User:${userId}]`, err);
    return false;
  }
}

/**
 * 主動推播通知給 Line 管理員 (省額度模式下自動跳過，避免扣減 200 次額度)
 */
async function pushToLineAdmins(text) {
  if (isReplyOnlyMode()) {
    logger.info(
      "LineBot",
      "🛡️ [省額度模式] 跳過主動推播至 Line 管理員 (已由 Telegram 接收)。",
    );
    return;
  }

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

function createLineBotAdapter(tgBot, replyState) {
  const adapter = Object.create(tgBot);

  adapter.safeSendMessage = async function (chatId, text, options = {}) {
    const cleanText = stripMarkdown(text);
    const quickReply = convertKeyboardToQuickReply(options.reply_markup);
    const msgPayload = { type: "text", text: cleanText };
    if (quickReply) msgPayload.quickReply = quickReply;

    await sendLineMessages(chatId, [msgPayload], replyState);
    return { message_id: `line_${Date.now()}`, chat: { id: chatId } };
  };

  adapter.sendMessage = adapter.safeSendMessage;

  adapter.sendPhoto = async function (chatId, photoInput, options = {}) {
    const tmpImg = path.join(os.tmpdir(), `line_img_${Date.now()}.jpg`);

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

    const sent = await sendLineMessages(chatId, msgs, replyState);

    // 若因省額度模式未能透過 Line Push 傳送圖片，自動將圖片轉發至 Telegram 白名單用戶
    if (
      !sent &&
      isReplyOnlyMode() &&
      typeof tgBot.broadcastToAllowedTelegramUsers === "function" &&
      fs.existsSync(tmpImg)
    ) {
      const allowedTgIds = (process.env.ALLOWED_TELEGRAM_IDS || "")
        .split(",")
        .map((id) => Number(id.trim()))
        .filter((id) => !isNaN(id) && id > 0);

      for (const tgId of allowedTgIds) {
        tgBot
          .sendPhoto(tgId, tmpImg, {
            caption: `📸 [Line 請求轉發] ${stripMarkdown(options.caption || "CCTV 截圖")}`,
          })
          .catch(() => {});
      }
    }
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

    const sent = await sendLineMessages(chatId, msgs, replyState);

    // 若因省額度模式攔截了 60 秒後的 Line Push 語音檔，自動將語音檔轉發至 Telegram 白名單用戶
    if (!sent && isReplyOnlyMode() && fs.existsSync(tmpAudio)) {
      const allowedTgIds = (process.env.ALLOWED_TELEGRAM_IDS || "")
        .split(",")
        .map((id) => Number(id.trim()))
        .filter((id) => !isNaN(id) && id > 0);

      for (const tgId of allowedTgIds) {
        tgBot
          .sendVoice(tgId, tmpAudio, {
            caption: `🎙️ [Line 請求轉發] ${stripMarkdown(options.caption || "現場環境錄音")}`,
          })
          .catch(() => {});
      }
    }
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
    for (const [k, v] of pendingReplyMap.entries()) {
      if (v === listener) pendingReplyMap.delete(k);
    }
  };

  return adapter;
}

function buildAllCommandsKeyboard(loadedSkills) {
  const cmdLabels = {
    say: "🗣️ /say 廣播",
    repeat: "🔄 /repeat 重播",
    cctv: "📹 /cctv 鏡頭",
    device: "🔌 /device 裝置",
    record: "🎙️ /record 錄音",
    calendar: "📅 /calendar 行事曆",
    chime: "🔔 /chime 門鈴",
    google: "🏠 /google 助理",
    print: "🖨️ /print 列印",
    system: "💻 /system 狀態",
    logs: "📜 /logs 日誌",
    stop: "🛑 /stop 中斷",
    richmenu: "🎨 /richmenu 選單",
  };

  const buttons = [];
  const seen = new Set();

  loadedSkills.forEach((skill) => {
    if (!Array.isArray(skill.commands)) return;
    skill.commands.forEach((c) => {
      const baseCmd = c.cmd.split(" ")[0].toLowerCase();
      if (!seen.has(baseCmd) && cmdLabels[baseCmd]) {
        seen.add(baseCmd);
        buttons.push([
          {
            text: cmdLabels[baseCmd],
            direct_cmd: `/${baseCmd}`,
          },
        ]);
      }
    });
  });

  buttons.push([{ text: cmdLabels.richmenu, direct_cmd: "/richmenu" }]);

  return { inline_keyboard: buttons };
}

async function handleLineEvent(event, tgBot, loadedSkills) {
  const userId =
    event.source &&
    (event.source.userId || event.source.groupId || event.source.roomId);
  if (!userId) return;

  logger.info(
    "LineBot",
    `📥 收到 Line 事件 (${event.type}) | 你的 Line User ID: ${userId}`,
  );

  const allowedLineIds = (process.env.ALLOWED_LINE_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(
      (id) =>
        id.length > 0 && !id.includes("your_") && !id.includes("U1234567890"),
    );

  const replyState = {
    userId,
    token: event.replyToken,
    timestamp: Date.now(),
    used: false,
  };

  if (event.type === "follow") {
    await sendLineMessages(
      userId,
      [
        {
          type: "text",
          text: `👋 歡迎使用 Lucky Family Agent！\n\n你的專屬 Line User ID 為：\n${userId}\n\n請點擊下方「🏠 家居遙控選單」即可一鍵控制所有家居設備！`,
        },
      ],
      replyState,
    );
    return;
  }

  if (allowedLineIds.length > 0 && !allowedLineIds.includes(userId)) {
    logger.warn("LineAuth", `拒絕存取未授權 Line 用戶 - UserID: ${userId}`);
    await sendLineMessages(
      userId,
      [
        {
          type: "text",
          text: `⛔ 存取被拒絕：你的 Line User ID 不在白名單內。\n\n請複製以下 ID 貼入 .env 的 ALLOWED_LINE_IDS：\n${userId}`,
        },
      ],
      replyState,
    );
    return;
  }

  const lineAdapter = createLineBotAdapter(tgBot, replyState);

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
    } else if (data.startsWith("cmd_")) {
      const targetCmd = data.replace("cmd_", "");
      event.type = "message";
      event.message = { type: "text", text: `/${targetCmd}` };
      return handleLineEvent(event, tgBot, loadedSkills);
    }
    return;
  }

  if (event.type === "message" && event.message) {
    const msgType = event.message.type;
    const text = msgType === "text" ? event.message.text.trim() : "";
    const displayName = await getLineUserDisplayName(userId);

    const fakeMsg = {
      chat: { id: userId },
      from: { id: userId, first_name: displayName },
      platform: "Line",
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

    if (pendingReplyMap.has(userId)) {
      const listener = pendingReplyMap.get(userId);
      pendingReplyMap.delete(userId);
      listener(fakeMsg);
      if (!text.startsWith("/")) return;
    }

    if (msgType !== "text") return;

    if (/^\/myid$/i.test(text)) {
      await lineAdapter.safeSendMessage(
        userId,
        `🆔 你的 Line User ID：\n${userId}`,
      );
      return;
    }

    if (/^\/(richmenu|menu)$/i.test(text)) {
      try {
        const menuId = await lineRichMenu.rebuildRichMenu(userId);
        await lineAdapter.safeSendMessage(
          userId,
          `✅ Line 六宮格圖文選單已更新並綁定完成！\n(Menu ID: ${menuId})\n\n💡 請退出聊天室再重新進入即可見到最新選單。`,
        );
      } catch (err) {
        logger.error("LineRichMenu", "重建 Rich Menu 失敗", err);
        await lineAdapter.safeSendMessage(
          userId,
          `❌ 更新圖文選單失敗: ${err.message}`,
        );
      }
      return;
    }

    if (/^\/(start|help)$/i.test(text)) {
      let helpMsg = `🏠 Mac Studio 家居遙控系統\n\n👇 請直接點擊下方按鈕選擇指令：\n\n`;
      loadedSkills.forEach((skill) => {
        helpMsg += `【${skill.description || skill.name}】\n`;
        skill.commands.forEach((c) => {
          helpMsg += `🔹 /${c.cmd} - ${stripMarkdown(c.desc)}\n`;
        });
        helpMsg += `\n`;
      });

      const keyboardMarkup = buildAllCommandsKeyboard(loadedSkills);
      await lineAdapter.safeSendMessage(userId, helpMsg.trim(), {
        reply_markup: keyboardMarkup,
      });
      return;
    }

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

function startLineServer(tgBot, loadedSkills) {
  globalTgBotRef = tgBot;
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

    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          status: "ok",
          service: "LuckyFamily Line Bot",
          replyOnlyMode: isReplyOnlyMode(),
        }),
      );
    }

    if (req.method === "POST" && req.url === "/line/webhook") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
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
    const modeLabel = isReplyOnlyMode()
      ? "🛡️ 省額度模式 (0 Push 消耗)"
      : "標準雙向推播模式";
    logger.info(
      "LineBot",
      `🟢 Line Bot Webhook Server 已啟動於 Port ${port} [${modeLabel}]`,
    );
    lineRichMenu.setupDefaultRichMenu();
  });
}

module.exports = {
  startLineServer,
  pushToLineAdmins,
};
