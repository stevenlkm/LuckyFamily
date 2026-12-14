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

// 個人化 Rich Menu 5步設定精靈狀態表: Map<userId, { step: number, selected: string[] }>
const menuWizardMap = new Map();

function isReplyOnlyMode() {
  return (process.env.LINE_REPLY_ONLY_MODE || "true").toLowerCase() === "true";
}

/**
 * 🛡️ 過渡狀態訊息過濾器：
 * 攔截「正在抓取...」、「正在執行...」等無意義過渡提示，避免消耗一次性 replyToken，
 * 讓珍貴的免費 Reply API 留給最終 CCTV 圖片或結果直接回傳！
 */
function isTransientStatusMessage(text) {
  if (!text) return false;
  const transientPrefixes = [
    "📸 正在抓取",
    "⏳ 正在擷取",
    "🔄 正在重複廣播",
    "🤖 正在執行 Ollama",
    "📅 正在讀取 Mac 行事曆",
    "🤖 已讀取到",
    "📤 錄音完成，正在傳送語音訊息",
    "🖨️ 正在發送列印任務",
  ];
  return transientPrefixes.some((prefix) => text.trim().startsWith(prefix));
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

async function sendLineMessages(userId, messages, replyState = null) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || !userId || !messages || messages.length === 0)
    return false;

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
  };

  if (
    replyState &&
    replyState.token &&
    !replyState.used &&
    Date.now() - replyState.timestamp < 55000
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

  if (isReplyOnlyMode()) {
    logger.info(
      "LineBot",
      `🛡️ [省額度模式] 已攔截 Line Push API [User:${userId}]，零消耗月度額度。`,
    );
    return false;
  }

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

    // ⚠️ 關鍵優化：靜默跳過中間過渡提示，保留唯一 replyToken 給真正的圖片/結果！
    if (isTransientStatusMessage(cleanText)) {
      logger.info("LineBot", `⏭️ [跳過過渡提示保留 Reply Quota]: ${cleanText}`);
      return { message_id: `line_skip_${Date.now()}`, chat: { id: chatId } };
    }

    const quickReply =
      options.quickReply || convertKeyboardToQuickReply(options.reply_markup);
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

    // 圖片 + Caption 打包在同一個 Reply Request 免費送出！
    const sent = await sendLineMessages(chatId, msgs, replyState);

    if (!sent && isReplyOnlyMode() && fs.existsSync(tmpImg)) {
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

    if (!sent && isReplyOnlyMode() && fs.existsSync(tmpAudio)) {
      const allowedTgIds = (process.env.ALLOWED_TELEGRAM_IDS || "")
        .split(",")
        .map((id) => Number(id.trim()))
        .filter((id) => !isNaN(id) && id > 0);

      for (const tgId of allowedTgIds) {
        tgBot
          .sendVoice(
            tgId,
            tmpAudio,
            {
              caption: `🎙️ [Line 請求轉發] ${stripMarkdown(options.caption || "現場環境錄音")}`,
            },
            {
              filename: path.basename(tmpAudio),
              contentType: "audio/mp4",
            },
          )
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
    // 靜默吞掉 callbackQuery 過渡通知，保留 replyToken 給後續真實圖片/開關結果！
    return;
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

/**
 * 取得所有可用指令清單 (支援排除已選指令，供 /help 與 /setmenu 共用)
 */
function getAvailableCommandItems(loadedSkills, excludeCmds = []) {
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
    setmenu: "🎨 /setmenu 自訂選單",
  };

  const excludeSet = new Set(
    excludeCmds.map((c) => c.replace(/^\//, "").toLowerCase()),
  );
  const items = [];
  const seen = new Set();

  loadedSkills.forEach((skill) => {
    if (!Array.isArray(skill.commands)) return;
    skill.commands.forEach((c) => {
      const baseCmd = c.cmd.split(" ")[0].toLowerCase();
      if (
        !seen.has(baseCmd) &&
        !excludeSet.has(baseCmd) &&
        cmdLabels[baseCmd]
      ) {
        seen.add(baseCmd);
        items.push({
          cmd: baseCmd,
          label: cmdLabels[baseCmd],
          desc: stripMarkdown(c.desc),
        });
      }
    });
  });

  if (!excludeSet.has("setmenu") && !seen.has("setmenu")) {
    items.push({
      cmd: "setmenu",
      label: cmdLabels.setmenu,
      desc: "自訂個人專屬六宮格選單 (第1至5格)",
    });
  }

  return items;
}

function buildAllCommandsKeyboard(loadedSkills, excludeCmds = []) {
  const items = getAvailableCommandItems(loadedSkills, excludeCmds);
  const buttons = items.map((it) => [
    {
      text: it.label,
      direct_cmd: `/${it.cmd}`,
    },
  ]);
  return { inline_keyboard: buttons };
}

/**
 * 發送 /setmenu 當前步驟的選擇列表 (自動排除已選過的指令)
 */
async function sendSetMenuStepPrompt(
  lineAdapter,
  userId,
  loadedSkills,
  stepNum,
  selectedCmds,
) {
  const positionNames = [
    "左上 (第 1 格)",
    "中上 (第 2 格)",
    "右上 (第 3 格)",
    "左下 (第 4 格)",
    "中下 (第 5 格)",
  ];
  const posLabel = positionNames[stepNum - 1] || `第 ${stepNum} 格`;

  // 排除已選指令及 setmenu 本身
  const excludeList = [...selectedCmds, "setmenu"];
  const availableItems = getAvailableCommandItems(loadedSkills, excludeList);

  let promptText = `🎨 自訂個人六宮格選單 (${stepNum} / 5)\n`;
  promptText += `📌 第 6 格 (右下) 固定為：HELP (/help)\n`;
  if (selectedCmds.length > 0) {
    promptText += `✅ 已選擇：${selectedCmds.map((c) => `/${c}`).join(" → ")}\n`;
  }
  promptText += `\n👇 請選擇【${posLabel}】要放置的指令（可直接點擊下方按鈕或輸入指令）：\n\n`;

  availableItems.forEach((it) => {
    promptText += `🔹 /${it.cmd} - ${it.desc}\n`;
  });
  promptText += `\n(輸入 /cancel 可隨時取消設定)`;

  const keyboardMarkup = buildAllCommandsKeyboard(loadedSkills, excludeList);
  await lineAdapter.safeSendMessage(userId, promptText.trim(), {
    reply_markup: keyboardMarkup,
  });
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

    if (data.startsWith("noop_")) {
      return;
    }

    const fakeQuery = {
      id: `line_cb_${Date.now()}`,
      message: { chat: { id: userId } },
      data: data,
    };

    if (data.startsWith("rm_page:")) {
      const targetPage = parseInt(data.slice("rm_page:".length), 10);
      if (!isNaN(targetPage)) {
        await lineRichMenu.switchDynamicMenuPage(userId, targetPage);
      }
      return;
    } else if (data.startsWith("devmenu_")) {
      const deviceId = data.replace("devmenu_", "");
      const deviceModule = require("../skills/device");
      await deviceModule.handleDeviceMenuSelect(lineAdapter, userId, deviceId);
      return;
    } else if (data.startsWith("cctv_")) {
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

    // 1. 優先檢查是否處於 /setmenu 5步設定精靈狀態
    if (msgType === "text" && menuWizardMap.has(userId)) {
      if (/^\/(cancel|stop)$/i.test(text)) {
        menuWizardMap.delete(userId);
        await lineAdapter.safeSendMessage(
          userId,
          "🛑 已取消個人化六宮格選單設定。",
        );
        return;
      }

      const wizard = menuWizardMap.get(userId);
      const chosenCmd = text.replace(/^\//, "").split(/\s+/)[0].toLowerCase();
      const validPool = getAvailableCommandItems(loadedSkills, [
        ...wizard.selected,
        "setmenu",
      ]).map((i) => i.cmd);

      if (!validPool.includes(chosenCmd)) {
        await lineAdapter.safeSendMessage(
          userId,
          `⚠️ 無效或重複的指令「${text}」，請從下方列表中選擇尚未使用的指令（或輸入 /cancel 取消）：`,
          {
            reply_markup: buildAllCommandsKeyboard(loadedSkills, [
              ...wizard.selected,
              "setmenu",
            ]),
          },
        );
        return;
      }

      wizard.selected.push(chosenCmd);

      if (wizard.selected.length < 5) {
        await sendSetMenuStepPrompt(
          lineAdapter,
          userId,
          loadedSkills,
          wizard.selected.length + 1,
          wizard.selected,
        );
      } else {
        menuWizardMap.delete(userId);
        try {
          const menuId = await lineRichMenu.buildUserCustomRichMenu(
            userId,
            wizard.selected,
          );
          const finalSix = [...wizard.selected, "help"]
            .map((c) => `/${c}`)
            .join(" | ");
          await lineAdapter.safeSendMessage(
            userId,
            `🎉 你的專屬個人化六宮格選單已建立並綁定成功！\n\n📋 選單配置：\n${finalSix}\n(Menu ID: ${menuId})\n\n💡 請按左上角「<」退出此聊天室再重新進入，底部就會即時顯示你的專屬選單！`,
          );
        } catch (err) {
          logger.error("LineRichMenu", "建立個人化 Rich Menu 失敗", err);
          await lineAdapter.safeSendMessage(
            userId,
            `❌ 建立個人化選單失敗: ${err.message}`,
          );
        }
      }
      return;
    }

    // 2. 檢查一般多輪對話等待狀態 (如 /google, /print)
    if (pendingReplyMap.has(userId)) {
      const listener = pendingReplyMap.get(userId);
      pendingReplyMap.delete(userId);
      listener(fakeMsg);
      if (!text.startsWith("/")) return;
    }

    // 3. 檢查 LINE /say 等待輸入廣播內容狀態
    if (msgType === "text") {
      const ttsSkill = loadedSkills.find(
        (s) => typeof s.consumePendingLineSay === "function",
      );
      if (ttsSkill && ttsSkill.consumePendingLineSay(lineAdapter, fakeMsg)) {
        return;
      }
    }

    if (msgType !== "text") return;

    if (/^\/myid$/i.test(text)) {
      await lineAdapter.safeSendMessage(
        userId,
        `🆔 你的 Line User ID：\n${userId}`,
      );
      return;
    }

    // 啟動 5 步個人化選單自訂精靈 (/setmenu)
    if (/^\/setmenu$/i.test(text)) {
      menuWizardMap.set(userId, { step: 1, selected: [] });
      await sendSetMenuStepPrompt(lineAdapter, userId, loadedSkills, 1, []);
      return;
    }

    // 強制刷新個人或預設選單 (/richmenu 或 /menu)
    if (/^\/(richmenu|menu)$/i.test(text)) {
      try {
        const menuId = await lineRichMenu.rebuildRichMenu(userId);
        await lineAdapter.safeSendMessage(
          userId,
          `✅ Line 六宮格圖文選單已刷新並綁定完成！\n(Menu ID: ${menuId})\n\n💡 輸入 /setmenu 可自訂個人專屬的 5 個按鈕配置。`,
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
      let helpMsg = `🏠 Mac Studio 家居遙控系統\n\n👇 請直接點擊下方按鈕選擇指令（輸入 /setmenu 可自訂底部選單）：\n\n`;
      loadedSkills.forEach((skill) => {
        helpMsg += `【${skill.description || skill.name}】\n`;
        skill.commands.forEach((c) => {
          helpMsg += `🔹 /${c.cmd} - ${stripMarkdown(c.desc)}\n`;
        });
        helpMsg += `\n`;
      });
      helpMsg += `🔹 /setmenu - 自訂個人專屬六宮格選單 (第1至5格)`;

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
