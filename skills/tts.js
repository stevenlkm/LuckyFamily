const { execFile } = require("child_process");
const recordSkill = require("./record");
const logger = require("../utils/logger");

let lastSpokenText = null;

/**
 * 提取發送者身份與平台標籤
 */
function extractSenderMeta(msg) {
  const platform =
    msg.platform || (String(msg.chat.id).startsWith("U") ? "Line" : "Telegram");
  const userId = msg.from ? msg.from.id : msg.chat.id;
  const firstName =
    msg.from && msg.from.first_name ? msg.from.first_name : "Unknown";
  const username =
    msg.from && msg.from.username ? ` (@${msg.from.username})` : "";

  return {
    platform,
    userId,
    displayName: `${firstName}${username}`,
    summaryTag: `【${platform}】${firstName}${username} (ID: \`${userId}\`)`,
  };
}

/**
 * 自動查詢 `say -a '?'` 將中文/英文裝置名稱解析為純數字 AudioDeviceID，
 * 徹底避開 macOS 原生 `say -a` 傳入中文字串時觸發 NSTaggedPointerString 越界 Crash 的系統 Bug。
 */
function resolveAudioDevices(deviceList) {
  return new Promise((resolve) => {
    const needsLookup = deviceList.some((d) => d && !/^\d+$/.test(d));
    if (!needsLookup) {
      return resolve(deviceList);
    }

    execFile("say", ["-a", "?"], { timeout: 5000 }, (err, stdout, stderr) => {
      const output = `${stdout || ""}\n${stderr || ""}`;
      if (err && !output.trim()) {
        return resolve(deviceList);
      }

      // 解析每行格式，例如: "  72 Mac Studio喇叭" -> { id: "72", name: "Mac Studio喇叭" }
      const parsedDevices = [];
      output.split("\n").forEach((line) => {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (match) {
          parsedDevices.push({ id: match[1], name: match[2].trim() });
        }
      });

      const resolved = deviceList.map((target) => {
        if (!target || /^\d+$/.test(target)) return target;
        const found = parsedDevices.find(
          (d) =>
            d.name === target ||
            d.name.toLowerCase().includes(target.toLowerCase()),
        );
        return found ? found.id : target;
      });

      resolve(resolved);
    });
  });
}

/**
 * 執行單一音訊裝置的 say 播報
 */
function playSayOnDevice(device, voice, textToSay) {
  return new Promise((resolve, reject) => {
    const args = [];
    if (device) {
      args.push("-a", String(device));
    }
    args.push("-v", voice, textToSay);

    execFile("say", args, (error) => {
      if (error) {
        logger.warn(
          "TtsSkill",
          `裝置 [${device || "預設"}] 使用語音 ${voice} 失敗: ${error.message}`,
        );
        if (!device) {
          return execFile("say", [textToSay], (fallbackErr) => {
            if (fallbackErr) return reject(fallbackErr);
            resolve();
          });
        }
        return reject(error);
      }
      resolve();
    });
  });
}

/**
 * 核心廣播功能 (支援 TTS_AUDIO_DEVICES 多裝置同時並行播報，自動轉為數字 ID 防止中文裝置名 Crash)
 */
async function broadcastText(bot, msg, textToSay) {
  const chatId = msg.chat.id;
  const hasChinese = /[\u4e00-\u9fff]/.test(textToSay);
  const voice = hasChinese ? "Sin-Ji" : "Samantha";
  const senderMeta = extractSenderMeta(msg);

  const rawDevices = (
    process.env.TTS_AUDIO_DEVICES ||
    process.env.TTS_AUDIO_DEVICE ||
    ""
  ).trim();
  const rawList = rawDevices
    ? rawDevices
        .split(",")
        .map((d) => d.trim())
        .filter((d) => d.length > 0)
    : [""];

  const deviceList = await resolveAudioDevices(rawList);

  lastSpokenText = textToSay;
  const deviceLabel = rawDevices
    ? ` [目標裝置: ${rawList.join(" + ")} -> ID: ${deviceList.join(",")}]`
    : "";
  logger.task(
    chatId,
    "tts",
    `[${senderMeta.platform}] ${senderMeta.displayName} 執行 say 語音廣播${deviceLabel}: "${textToSay}"`,
  );

  // 並行向所有指定裝置發送 say 指令，實現 Mac Studio 喇叭 + Baby Room 同步廣播
  const results = await Promise.allSettled(
    deviceList.map((dev) => playSayOnDevice(dev, voice, textToSay)),
  );

  const anySuccess = results.some((r) => r.status === "fulfilled");

  if (!anySuccess) {
    try {
      await playSayOnDevice("", voice, textToSay);
    } catch (finalErr) {
      logger.error("TtsSkill", "say 指令徹底廣播失敗", finalErr);
      return bot.safeSendMessage(chatId, `❌ 廣播失敗: ${finalErr.message}`);
    }
  }

  const langName = hasChinese ? "廣東話" : "英文";
  logger.info("TtsSkill", `廣播 (${langName}) 成功完成: "${textToSay}"`);

  // 1. 回覆發起指令的原用戶
  await bot.safeSendMessage(
    chatId,
    `🔊 已在 Mac Studio 廣播 (${langName}): "${textToSay}"`,
  );

  // 2. 向其他 ALLOWED_TELEGRAM_IDS 彙報誰在哪個平台講了什麼 (排除發送者本人)
  if (typeof bot.broadcastToAllowedTelegramUsers === "function") {
    const auditReport =
      `📢 *語音廣播系統通知 (/say)*\n` +
      `• *平台來源*：${senderMeta.platform}\n` +
      `• *發送用戶*：${senderMeta.displayName} (\`${senderMeta.userId}\`)\n` +
      `• *廣播內容*：「${textToSay}」`;

    const excludeId = senderMeta.platform === "Telegram" ? chatId : null;
    bot
      .broadcastToAllowedTelegramUsers(
        auditReport,
        { parse_mode: "Markdown" },
        excludeId,
      )
      .catch((err) => {
        logger.error("TtsSkill", "發送 /say 審計通知至白名單用戶失敗", err);
      });
  }

  // 3. 非同步獨立連動現場錄音與 AI 分析
  recordSkill
    .startRecordTask(bot, msg, null, textToSay, senderMeta)
    .catch((err) => {
      logger.error("TtsSkill", "廣播後連動錄音發生非同步異常", err);
    });
}

module.exports = {
  name: "TTS Broadcast",
  description: "Mac 本地語音廣播",
  broadcastText,
  commands: [
    {
      cmd: "say",
      desc: "廣播語音並自動啟動現場錄音 (支援單行 `/say 內容` 或 分步輸入)",
      regex: /^\/(say|broadcast)(?:\s+(.+))?$/,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const textToSay = match[2] ? match[2].trim() : null;

        if (textToSay) {
          broadcastText(bot, msg, textToSay);
        } else {
          bot
            .safeSendMessage(chatId, "🗣️ 請輸入你想廣播嘅字句：", {
              reply_markup: {
                force_reply: true,
                selective: true,
              },
            })
            .then((sentMsg) => {
              const taskId = `reply_${sentMsg.message_id}`;

              const replyListener = (replyMsg) => {
                if (replyMsg.from.id !== msg.from.id) return;

                if (replyMsg.text) {
                  const trimmed = replyMsg.text.trim();

                  if (trimmed.startsWith("/")) {
                    bot.unregisterActiveTask(chatId, taskId);
                    return;
                  }

                  bot.unregisterActiveTask(chatId, taskId);
                  broadcastText(bot, replyMsg, trimmed);
                }
              };

              bot.onReplyToMessage(chatId, sentMsg.message_id, replyListener);

              bot.registerActiveTask(chatId, taskId, () => {
                bot.removeListener("message", replyListener);
                bot.safeSendMessage(chatId, "🛑 語音廣播對話已取消。");
              });
            });
        }
      },
    },
    {
      cmd: "repeat",
      desc: "重複廣播上一次嘅語句並啟動現場錄音 (別名: /rep)",
      regex: /^\/(repeat|rep)$/,
      handler: (bot, msg) => {
        const chatId = msg.chat.id;

        if (!lastSpokenText) {
          return bot.safeSendMessage(
            chatId,
            "⚠️ 目前沒有可重複嘅上一次廣播紀錄。",
          );
        }

        bot.safeSendMessage(
          chatId,
          `🔄 正在重複廣播上一次語句：\n"${lastSpokenText}"`,
        );
        broadcastText(bot, msg, lastSpokenText);
      },
    },
  ],
};
