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

let lineRichMenu = null;
try {
  lineRichMenu = require("../utils/lineRichMenu");
} catch (e) {
  logger.warn("TtsSkill", "未載入 lineRichMenu 模組");
}

let lastSpokenText = null;
let lastSpokenMask = null;

// 記錄 LINE 用戶正在等待輸入廣播內容的分步狀態: Map<chatId, { mask, page, timer }>
const pendingLineSaySessions = new Map();

function isLinePlatform(msg) {
  if (!msg) return false;
  if (msg.platform && String(msg.platform).toLowerCase() === "line")
    return true;
  const cid = String(msg.chat?.id || "");
  return cid.startsWith("U") || cid.startsWith("C") || cid.startsWith("R");
}

function resolveTargetsByBitmask(mask) {
  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  const playLocal = (mask & 1) !== 0;
  const castDevices = [];
  const activeLabels = [];

  if (playLocal) {
    activeLabels.push("1:Mac Studio 本機");
  }

  for (const item of configuredCast) {
    if ((mask & item.bit) !== 0) {
      castDevices.push(item.name);
      activeLabels.push(`${item.bit}:${item.name}`);
    }
  }

  return {
    mask,
    playLocal,
    castDevices,
    activeLabels,
  };
}

/**
 * 建構 /say 動態六宮格選項清單：
 * - 格 1 永遠為 KEYBOARD (postback openKeyboard)
 * - 格 2..N 為所有已設定的 Google Cast 設備；若當前已選中該設備 (effectiveMask === item.bit)，該格自動反轉為 /say (切換回本機)
 * - 交由 lineRichMenu.setDynamicPagedRichMenu 依據分頁黃金法則自動排版 (第1頁4格+下頁+Cancel / 中間頁3格+上頁+下頁+Cancel / 最後頁最多4格+上頁+Cancel)
 */
function buildSayDynamicMenuItems(effectiveMask) {
  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  const items = [
    {
      title: "KEYBOARD",
      sub: "TYPE MESSAGE",
      icon: "kbd",
      activeHighlight: true,
      action: {
        type: "postback",
        label: "打開鍵盤輸入訊息",
        data: "action=open_say_keyboard",
        inputOption: "openKeyboard",
      },
    },
  ];

  for (const dev of configuredCast) {
    const isCurrentSelected = effectiveMask === dev.bit;
    const shortName = dev.name.toUpperCase().slice(0, 12);
    items.push({
      title: isCurrentSelected ? "/SAY" : `/SAY${dev.bit}`,
      sub: isCurrentSelected ? "LOCAL MAC" : shortName,
      icon: "say",
      command: isCurrentSelected ? "/say" : `/say${dev.bit}`,
      action: {
        type: "message",
        label: isCurrentSelected ? "/say" : `/say${dev.bit}`,
        text: isCurrentSelected ? "/say" : `/say${dev.bit}`,
      },
    });
  }

  return items;
}

/**
 * 生成設備編號速查表與詳細說明 (區分 Telegram Markdown 與 LINE 乾淨視覺排版)
 */
function buildBitmaskHelpText(isLine = false) {
  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  if (isLine) {
    const lines = [
      "📋 【基本發聲設備編號】",
      "• 1：Mac Studio 本機 (預設 /say)",
      ...configuredCast.map((d) => `• ${d.bit}：${d.name} (/say${d.bit})`),
      "",
      "──────────────",
      "💡 數字疊加組合與操作說明：",
      "• /say 內容 → 僅本機 (1)",
      "• /say2 內容 → 僅 Baby Room (2)",
      "• /say3 內容 → 本機 + Baby Room (1+2)",
      "• /say5 內容 → 本機 + Master Room (1+4)",
      "• /say6 內容 → Baby + Master Room (2+4)",
      "",
      "⌨️ 點選下方「KEYBOARD」開啟鍵盤，或直接輸入廣播字句：",
    ];
    return lines.join("\n");
  }

  const lines = [
    "🎛️ *語音廣播 Bitmask 設備編號表*",
    "• `1`：Mac Studio 本機喇叭 _(預設 `/say`)_",
    ...configuredCast.map(
      (d) => `• \`${d.bit}\`：${d.name} _(\`/say${d.bit} 內容\`)_`,
    ),
    "",
    "💡 *疊加組合範例*：",
    "• `/say 內容` → 僅本機 (`1`)",
    "• `/say2 內容` → 僅 Baby Room (`2`)",
    "• `/say3 內容` → 本機 + Baby Room (`1+2=3`)",
    "• `/say5 內容` → 本機 + Master Room (`1+4=5`)",
    "• `/say6 內容` → Baby Room + Master Room (`2+4=6`)",
  ];
  return lines.join("\n");
}

function extractSenderMeta(msg) {
  const platform = msg.platform || (isLinePlatform(msg) ? "Line" : "Telegram");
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

function synthesizeSpeechFiles(voice, textToSay, rate = null) {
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
      const sayArgs = [];
      if (useVoice) sayArgs.push("-v", useVoice);
      if (rate) sayArgs.push("-r", String(rate));
      sayArgs.push("-o", tmpAiff, textToSay);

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

async function broadcastText(bot, msg, textToSay, customMask = null) {
  const chatId = msg.chat.id;
  const lineMode = isLinePlatform(msg);
  const defaultMask = parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
  const targetMask =
    customMask !== null && !isNaN(customMask) ? customMask : defaultMask;

  if (targetMask <= 0) {
    return bot.safeSendMessage(
      chatId,
      buildBitmaskHelpText(lineMode),
      lineMode ? { inputOption: "openKeyboard" } : { parse_mode: "Markdown" },
    );
  }

  const { playLocal, castDevices, activeLabels } =
    resolveTargetsByBitmask(targetMask);

  if (!playLocal && castDevices.length === 0) {
    const warnMsg = lineMode
      ? `⚠️ 編號 ${targetMask} 沒有對應任何已設定的發聲裝置。\n\n${buildBitmaskHelpText(true)}`
      : `⚠️ 編號 \`${targetMask}\` 沒有對應任何已設定的發聲裝置。\n\n${buildBitmaskHelpText(false)}`;
    return bot.safeSendMessage(
      chatId,
      warnMsg,
      lineMode ? { inputOption: "openKeyboard" } : { parse_mode: "Markdown" },
    );
  }

  const hasChinese = /[\u4e00-\u9fff]/.test(textToSay);
  const voice = hasChinese ? "Sin-Ji" : "Samantha";
  const speechRate = hasChinese
    ? process.env.TTS_ZH_RATE
      ? parseInt(process.env.TTS_ZH_RATE, 10)
      : null
    : parseInt(process.env.TTS_EN_RATE || "145", 10);
  const senderMeta = extractSenderMeta(msg);

  lastSpokenText = textToSay;
  lastSpokenMask = targetMask;

  logger.task(
    chatId,
    "tts",
    `[${senderMeta.platform}] ${senderMeta.displayName} 執行 Bitmask=${targetMask} [${activeLabels.join(" + ")}] 廣播: "${textToSay}"`,
  );

  let synthResult;
  try {
    synthResult = await synthesizeSpeechFiles(voice, textToSay, speechRate);
  } catch (err) {
    logger.error("TtsSkill", "語音合成失敗", err);
    return bot.safeSendMessage(chatId, `❌ 廣播失敗: ${err.message}`);
  }

  const { localPath, castPath, contentType, langLabel, cleanup } = synthResult;
  const hasCastTargets = Boolean(
    googleCast && castPath && castDevices.length > 0,
  );

  try {
    let castResult = { broadcasted: 0 };

    if (hasCastTargets && playLocal) {
      let resolveReadySignal;
      const readyBarrier = new Promise((resolve) => {
        resolveReadySignal = resolve;
      });

      const castPromise = googleCast
        .broadcastAudioToGoogleCast(
          castPath,
          contentType,
          () => resolveReadySignal(),
          castDevices,
        )
        .catch((err) => {
          logger.warn(
            "TtsSkill",
            `Google Cast 投射異常 (不影響本機播放): ${err.message}`,
          );
          resolveReadySignal();
          return { broadcasted: 0 };
        });

      await readyBarrier;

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
    } else if (hasCastTargets && !playLocal) {
      castResult = await googleCast
        .broadcastAudioToGoogleCast(castPath, contentType, null, castDevices)
        .catch((err) => {
          logger.warn("TtsSkill", `指定房間 Cast 投射異常: ${err.message}`);
          return { broadcasted: 0 };
        });
    } else if (playLocal) {
      await playLocalAudio(localPath);
    }

    const targetSummary = activeLabels.join(" + ");
    logger.info(
      "TtsSkill",
      `廣播 (${langLabel} | Mask:${targetMask} [${targetSummary}]) 成功完成: "${textToSay}"`,
    );

    await bot.safeSendMessage(
      chatId,
      `🔊 已廣播 (${langLabel} | [${targetSummary}]): "${textToSay}"`,
    );

    if (typeof bot.broadcastToAllowedTelegramUsers === "function") {
      const auditReport =
        `📢 *語音廣播系統通知 (/say${targetMask === 1 ? "" : targetMask})*\n` +
        `• *平台來源*：${senderMeta.platform}\n` +
        `• *發送用戶*：${senderMeta.displayName} (\`${senderMeta.userId}\`)\n` +
        `• *發聲裝置*：\`${targetSummary}\`\n` +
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

/**
 * 處理 LINE 平台分步輸入與動態分頁六宮格控制台：
 * - 自動將對應選中的裝置按鈕反轉為 /say (本機)
 * - 嚴格遵循分頁黃金法則 (4 -> 3 -> 4 + CANCEL)
 */
async function promptLineInteractiveSay(
  bot,
  msg,
  maskParam,
  page = 0,
  isPageFlipOnly = false,
) {
  const chatId = msg.chat.id;
  const effectiveMask =
    maskParam !== null
      ? maskParam
      : parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
  const { activeLabels } = resolveTargetsByBitmask(effectiveMask);
  const targetDesc = activeLabels.join(" + ") || `編號 ${effectiveMask}`;

  const prev = pendingLineSaySessions.get(chatId);
  if (prev && prev.timer) clearTimeout(prev.timer);

  const menuItems = buildSayDynamicMenuItems(effectiveMask);
  let pageInfo = { currentPage: 0, totalPages: 1 };

  if (
    lineRichMenu &&
    typeof lineRichMenu.setDynamicPagedRichMenu === "function"
  ) {
    const res = await lineRichMenu.setDynamicPagedRichMenu(
      chatId,
      menuItems,
      page,
      "/say_p",
      `📢 廣播: ${targetDesc}`,
    );
    if (res && res.ok) {
      pageInfo = res;
    }
  }

  const pageTag =
    pageInfo.totalPages > 1
      ? ` (第 ${pageInfo.currentPage + 1}/${pageInfo.totalPages} 頁)`
      : "";

  if (isPageFlipOnly) {
    await bot.safeSendMessage(
      chatId,
      `📄 已切換廣播選單${pageTag}｜目前目標：${targetDesc}\n⌨️ 請直接輸入廣播字句或點選下方按鈕：`,
      { inputOption: "openKeyboard" },
    );
  } else {
    const promptText =
      `📢 【語音廣播模式】目前目標：${targetDesc}${pageTag}\n` +
      `──────────────\n` +
      `${buildBitmaskHelpText(true)}`;

    await bot.safeSendMessage(chatId, promptText, {
      inputOption: "openKeyboard",
    });
  }

  const expireTimer = setTimeout(() => {
    pendingLineSaySessions.delete(chatId);
    if (
      lineRichMenu &&
      typeof lineRichMenu.restoreDefaultRichMenu === "function"
    ) {
      lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
    }
  }, 90000);

  pendingLineSaySessions.set(chatId, {
    mask: effectiveMask,
    page: pageInfo.currentPage,
    timer: expireTimer,
  });
}

function clearPendingLineSay(chatId) {
  const session = pendingLineSaySessions.get(chatId);
  if (session) {
    if (session.timer) clearTimeout(session.timer);
    pendingLineSaySessions.delete(chatId);
    return true;
  }
  return false;
}

module.exports = {
  name: "TTS Broadcast",
  description: "Mac 本地與 Google Cast Bitmask 分區語音廣播",
  broadcastText,
  clearPendingLineSay,
  consumePendingLineSay: (bot, msg) => {
    if (!isLinePlatform(msg) || !msg.text) return false;
    const chatId = msg.chat.id;
    const session = pendingLineSaySessions.get(chatId);
    if (!session) return false;

    const trimmed = msg.text.trim();
    if (!trimmed) return false;

    // 若用戶輸入 / 指令 (例如 /say2、/say4、/say_p1、/CANCEL)，交回指令系統處理
    if (trimmed.startsWith("/")) {
      return false;
    }

    clearTimeout(session.timer);
    pendingLineSaySessions.delete(chatId);

    broadcastText(bot, msg, trimmed, session.mask).finally(() => {
      if (
        lineRichMenu &&
        typeof lineRichMenu.restoreDefaultRichMenu === "function"
      ) {
        lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
      }
    });
    return true;
  },
  commands: [
    {
      cmd: "say_page",
      desc: "切換語音廣播動態選單分頁",
      regex: /^\/say_p(\d+)$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const targetPage = parseInt(match[1], 10) || 0;
        const session = pendingLineSaySessions.get(chatId);
        const currentMask = session
          ? session.mask
          : parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
        promptLineInteractiveSay(bot, msg, currentMask, targetPage, true);
      },
    },
    {
      cmd: "say",
      desc: "Bitmask 語音廣播 (`/say 內容` 僅本機，`/say2` Baby Room，`/say3` 本機+Baby，`/say0` 查編號表)",
      regex: /^\/(say|broadcast)(\d+)?(?:\s+(.+))?$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const lineMode = isLinePlatform(msg);
        const maskParam =
          match[2] !== undefined ? parseInt(match[2], 10) : null;
        const textToSay = match[3] ? match[3].trim() : null;

        if (maskParam === 0) {
          return bot.safeSendMessage(
            chatId,
            buildBitmaskHelpText(lineMode),
            lineMode
              ? { inputOption: "openKeyboard" }
              : { parse_mode: "Markdown" },
          );
        }

        if (textToSay) {
          clearPendingLineSay(chatId);
          broadcastText(bot, msg, textToSay, maskParam).finally(() => {
            if (
              lineMode &&
              lineRichMenu &&
              typeof lineRichMenu.restoreDefaultRichMenu === "function"
            ) {
              lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
            }
          });
        } else if (lineMode) {
          const prevSession = pendingLineSaySessions.get(chatId);
          const keepPage = prevSession ? prevSession.page : 0;
          promptLineInteractiveSay(bot, msg, maskParam, keepPage, false);
        } else {
          const effectiveMask =
            maskParam !== null
              ? maskParam
              : parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
          const targetDesc =
            resolveTargetsByBitmask(effectiveMask).activeLabels.join(" + ") ||
            `編號 ${effectiveMask}`;

          bot
            .safeSendMessage(
              chatId,
              `🗣️ 請輸入你想廣播嘅字句（目標：\`${targetDesc}\`）：\n\n${buildBitmaskHelpText(false)}`,
              {
                parse_mode: "Markdown",
                reply_markup: {
                  force_reply: true,
                  selective: true,
                },
              },
            )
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
                  broadcastText(bot, replyMsg, trimmed, maskParam);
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
      desc: "重複廣播上一次嘅語句與相同房間組合並啟動現場錄音 (別名: /rep)",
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
        broadcastText(bot, msg, lastSpokenText, lastSpokenMask);
      },
    },
  ],
};
