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
 * 核心廣播功能 (播報成功後向其他 ALLOWED_TELEGRAM_IDS 彙報，並將發送者資訊傳遞給後續 AI 分析)
 */
function broadcastText(bot, msg, textToSay) {
  const chatId = msg.chat.id;
  const hasChinese = /[\u4e00-\u9fff]/.test(textToSay);
  const voice = hasChinese ? "Sin-Ji" : "Samantha";
  const senderMeta = extractSenderMeta(msg);

  lastSpokenText = textToSay;
  logger.task(
    chatId,
    "tts",
    `[${senderMeta.platform}] ${senderMeta.displayName} 執行 say 語音廣播: "${textToSay}"`,
  );

  const onBroadcastSuccess = async (langLabel) => {
    // 1. 回覆發起指令的原用戶
    await bot.safeSendMessage(
      chatId,
      `🔊 已在 Mac Studio 廣播 (${langLabel}): "${textToSay}"`,
    );

    // 2. 向其他 ALLOWED_TELEGRAM_IDS 彙報誰在哪個平台講了什麼 (若原發送者在 Telegram 則自動排除本人)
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

    // 3. 非同步獨立連動現場錄音與 AI 分析，並帶入 senderMeta 供 AI 分析完成後一併轉發給其他白名單用戶
    recordSkill
      .startRecordTask(bot, msg, 60, textToSay, senderMeta)
      .catch((err) => {
        logger.error("TtsSkill", "廣播後連動錄音發生非同步異常", err);
      });
  };

  execFile("say", ["-v", voice, textToSay], async (error) => {
    if (error) {
      logger.warn(
        "TtsSkill",
        `指定語音 ${voice} 廣播失敗，降級為預設語音: ${error.message}`,
      );
      return execFile("say", [textToSay], async (fallbackErr) => {
        if (fallbackErr) {
          logger.error("TtsSkill", "say 指令徹底廣播失敗", fallbackErr);
          return bot.safeSendMessage(
            chatId,
            `❌ 廣播失敗: ${fallbackErr.message}`,
          );
        }
        logger.info("TtsSkill", `廣播 (預設語音) 成功完成: "${textToSay}"`);
        await onBroadcastSuccess("預設語音");
      });
    }

    const langName = hasChinese ? "廣東話" : "英文";
    logger.info("TtsSkill", `廣播 (${langName}) 成功完成: "${textToSay}"`);
    await onBroadcastSuccess(langName);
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
