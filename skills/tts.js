const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const recordSkill = require("./record");
const logger = require("../utils/logger");

let googleCast = null;
try {
  googleCast = require("../utils/googleCast");
} catch (e) {
  logger.warn(
    "TtsSkill",
    "未載入 googleCast 模組（如未安裝 castv2-client 則僅使用本機廣播）",
  );
}

let lastSpokenText = null;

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
 * 利用 macOS 原生 `say -o` 生成 AIFF，並用 `afconvert` 轉碼為標準 AAC (.m4a)
 * 同時供本機 afplay 與 Wi-Fi Google Cast 設備完美解碼播放
 */
function synthesizeSpeechFiles(voice, textToSay) {
  return new Promise((resolve, reject) => {
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tmpAiff = path.join(os.tmpdir(), `tts_${uid}.aiff`);
    const tmpM4a = path.join(os.tmpdir(), `tts_${uid}.m4a`);

    const cleanup = () => {
      [tmpAiff, tmpM4a].forEach((f) => {
        if (fs.existsSync(f)) {
          try {
            fs.unlinkSync(f);
          } catch (e) {}
        }
      });
    };

    const runSynthesize = (useVoice, langLabel) => {
      const sayArgs = useVoice
        ? ["-v", useVoice, "-o", tmpAiff, textToSay]
        : ["-o", tmpAiff, textToSay];
      execFile("say", sayArgs, (sayErr) => {
        if (sayErr && useVoice) {
          return runSynthesize(null, "預設語音");
        }
        if (sayErr) {
          cleanup();
          return reject(sayErr);
        }

        // 轉碼為 AAC M4A (Google Cast 原生支援格式)
        execFile(
          "afconvert",
          ["-f", "m4af", "-d", "aac", tmpAiff, tmpM4a],
          (convErr) => {
            if (convErr) {
              // 若轉碼失敗仍保留 AIFF 供本機播放
              return resolve({
                localPath: tmpAiff,
                castPath: null,
                langLabel,
                cleanup,
              });
            }
            resolve({
              localPath: tmpAiff,
              castPath: tmpM4a,
              langLabel,
              cleanup,
            });
          },
        );
      });
    };

    runSynthesize(voice, voice === "Sin-Ji" ? "廣東話" : "英文");
  });
}

function playLocalAudio(filePath) {
  return new Promise((resolve, reject) => {
    execFile("afplay", [filePath], (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * 核心廣播功能：Mac Studio 本機喇叭 + Wi-Fi Google Cast (Baby Room) 雙通道並行播報
 */
async function broadcastText(bot, msg, textToSay) {
  const chatId = msg.chat.id;
  const hasChinese = /[\u4e00-\u9fff]/.test(textToSay);
  const voice = hasChinese ? "Sin-Ji" : "Samantha";
  const senderMeta = extractSenderMeta(msg);

  lastSpokenText = textToSay;
  logger.task(
    chatId,
    "tts",
    `[${senderMeta.platform}] ${senderMeta.displayName} 執行語音廣播: "${textToSay}"`,
  );

  let synthResult;
  try {
    synthResult = await synthesizeSpeechFiles(voice, textToSay);
  } catch (err) {
    logger.error("TtsSkill", "語音合成失敗", err);
    return bot.safeSendMessage(chatId, `❌ 廣播失敗: ${err.message}`);
  }

  const { localPath, castPath, langLabel, cleanup } = synthResult;

  try {
    // 並行執行：Mac Studio 本機喇叭播放 + Wi-Fi Google Cast 推播至 Baby Room
    const tasks = [playLocalAudio(localPath)];

    if (googleCast && castPath && process.env.GOOGLE_CAST_DEVICES) {
      tasks.push(
        googleCast
          .broadcastAudioToGoogleCast(castPath, "audio/mp4")
          .catch((err) => {
            logger.warn(
              "TtsSkill",
              `Google Cast 投射異常 (不影響本機播放): ${err.message}`,
            );
            return { broadcasted: 0 };
          }),
      );
    }

    const results = await Promise.allSettled(tasks);
    const castInfo =
      results[1] &&
      results[1].status === "fulfilled" &&
      results[1].value?.broadcasted > 0
        ? ` + Wi-Fi Cast (${results[1].value.devices.join(", ")})`
        : "";

    logger.info(
      "TtsSkill",
      `廣播 (${langLabel}${castInfo}) 成功完成: "${textToSay}"`,
    );

    // 1. 回覆發起指令的原用戶
    await bot.safeSendMessage(
      chatId,
      `🔊 已廣播 (${langLabel}${castInfo}): "${textToSay}"`,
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
  } finally {
    // 延遲 3 秒清理暫存音訊檔，確保 Google Cast 設備已完成串流讀取
    setTimeout(cleanup, 3000);
  }
}

module.exports = {
  name: "TTS Broadcast",
  description: "Mac 本地與 Google Cast 語音廣播",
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
