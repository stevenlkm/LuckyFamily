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

function synthesizeSpeechFiles(voice, textToSay) {
  return new Promise((resolve, reject) => {
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tmpAiff = path.join(os.tmpdir(), `tts_${uid}.aiff`);
    const tmpMp3 = path.join(os.tmpdir(), `tts_${uid}.mp3`);

    const cleanup = () => {
      [tmpAiff, tmpMp3].forEach((f) => {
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

        execFile(
          "ffmpeg",
          [
            "-y",
            "-i",
            tmpAiff,
            "-ar",
            "44100",
            "-ac",
            "1",
            "-b:a",
            "128k",
            tmpMp3,
          ],
          (ffErr) => {
            if (ffErr) {
              return resolve({
                localPath: tmpAiff,
                castPath: null,
                contentType: "audio/mp4",
                langLabel,
                cleanup,
              });
            }
            resolve({
              localPath: tmpAiff,
              castPath: tmpMp3,
              contentType: "audio/mpeg",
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 核心廣播功能：先等 Google Cast 連線並進入 PLAYING 就緒狀態，再微調延遲觸發本機 afplay，實現雙端同步無疊聲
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

  const { localPath, castPath, contentType, langLabel, cleanup } = synthResult;
  const hasCastTargets = Boolean(
    googleCast && castPath && (process.env.GOOGLE_CAST_DEVICES || "").trim(),
  );

  try {
    let castResult = { broadcasted: 0 };

    if (hasCastTargets) {
      let resolveReadySignal;
      const readyBarrier = new Promise((resolve) => {
        resolveReadySignal = resolve;
      });

      const castPromise = googleCast
        .broadcastAudioToGoogleCast(castPath, contentType, () =>
          resolveReadySignal(),
        )
        .catch((err) => {
          logger.warn(
            "TtsSkill",
            `Google Cast 投射異常 (不影響本機播放): ${err.message}`,
          );
          resolveReadySignal();
          return { broadcasted: 0 };
        });

      // 等待 Cast 進入 PLAYING 信號
      await readyBarrier;

      // 補償 Google Cast 硬件 DAC 輸出緩衝延遲 (預設 250ms)，讓本機與遠端喇叭完全對齊開聲
      const syncDelayMs = parseInt(process.env.CAST_SYNC_DELAY_MS || "250", 10);
      if (syncDelayMs > 0) {
        await sleep(syncDelayMs);
      }

      const [, castSettled] = await Promise.allSettled([
        playLocalAudio(localPath),
        castPromise,
      ]);

      if (castSettled.status === "fulfilled" && castSettled.value) {
        castResult = castSettled.value;
      }
    } else {
      await playLocalAudio(localPath);
    }

    const castInfo =
      castResult.broadcasted > 0
        ? ` + Wi-Fi Cast (${castResult.devices.join(", ")})`
        : "";

    logger.info(
      "TtsSkill",
      `廣播 (${langLabel}${castInfo}) 成功完成: "${textToSay}"`,
    );

    await bot.safeSendMessage(
      chatId,
      `🔊 已廣播 (${langLabel}${castInfo}): "${textToSay}"`,
    );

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

    recordSkill
      .startRecordTask(bot, msg, null, textToSay, senderMeta)
      .catch((err) => {
        logger.error("TtsSkill", "廣播後連動錄音發生非同步異常", err);
      });
  } finally {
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
