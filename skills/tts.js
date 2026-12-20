const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const recordSkill = require("./record");
const logger = require("../utils/logger");
const quietMode = require("../utils/quietMode");
const lineRichMenu = require("../utils/lineRichMenu");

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
let lastSpokenMask = null;

// 記錄 LINE 用戶正在等待輸入廣播內容的分步狀態: Map<chatId, { mask, timer }>
const pendingLineSaySessions = new Map();

function isLinePlatform(msg) {
  if (!msg) return false;
  if (msg.platform && String(msg.platform).toLowerCase() === "line")
    return true;
  const cid = String(msg.chat?.id || "");
  return cid.startsWith("U") || cid.startsWith("C") || cid.startsWith("R");
}

/**
 * 根據 Bitmask 數值計算要發聲的裝置清單
 * bit 1 = Mac Studio 本機
 * bit 2, 4, 8, 16... = .env GOOGLE_CAST_DEVICES 中定義的設備
 */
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
 * 生成設備編號速查表 (區分 Telegram Markdown 與 LINE 乾淨視覺排版)
 */
function buildBitmaskHelpText(isLine = false) {
  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  if (isLine) {
    const lines = [
      "📢 【語音廣播設備清單】",
      "1 ▸ Mac Studio 本機 (預設 /say)",
      ...configuredCast.map((d) => `${d.bit} ▸ ${d.name} (/say${d.bit})`),
      "",
      "──────────────",
      "💡 數字疊加組合用法：",
      "• /say 內容 → 僅本機 (1)",
      "• /say2 內容 → 僅 Baby Room (2)",
      "• /say3 內容 → 本機 + Baby (1+2)",
      "• /say5 內容 → 本機 + Master (1+4)",
      "• /say6 內容 → Baby + Master (2+4)",
      "",
      "⌨️ 請直接輸入你想廣播嘅字句：",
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

/**
 * 建構 LINE 專屬 Quick Reply 快捷設備按鈕 (方便點選切換不同房間目標)
 */
function buildLineQuickReplyItems() {
  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  const items = [
    {
      type: "action",
      action: { type: "message", label: "1:本機喇叭", text: "/say1" },
    },
  ];

  for (const d of configuredCast.slice(0, 4)) {
    items.push({
      type: "action",
      action: {
        type: "message",
        label: `${d.bit}:${d.name}`,
        text: `/say${d.bit}`,
      },
    });
  }

  if (configuredCast.length > 0) {
    const firstBit = configuredCast[0].bit;
    items.push({
      type: "action",
      action: {
        type: "message",
        label: `${1 + firstBit}:本機+${configuredCast[0].name}`,
        text: `/say${1 + firstBit}`,
      },
    });
  }

  return { items };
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

function synthesizeSayAiff(voice, textToSay, rate = null, outPath) {
  return new Promise((resolve, reject) => {
    const runSay = (useVoice) => {
      const sayArgs = [];
      if (useVoice) sayArgs.push("-v", useVoice);
      if (rate && !isNaN(rate) && rate > 0) sayArgs.push("-r", String(rate));
      sayArgs.push("-o", outPath, textToSay);

      execFile("say", sayArgs, (sayErr) => {
        if (sayErr && useVoice) {
          return runSay(null);
        }
        if (sayErr) return reject(sayErr);
        resolve(outPath);
      });
    };
    runSay(voice);
  });
}

function synthesizeBilingualCastMp3(zhAiff, enAiff, outMp3, pauseSec = 0.4) {
  return new Promise((resolve) => {
    const inputs = [];
    if (zhAiff) inputs.push("-i", zhAiff);
    if (enAiff) inputs.push("-i", enAiff);

    let ffArgs;
    if (zhAiff && enAiff) {
      ffArgs = [
        "-y",
        ...inputs,
        "-f",
        "lavfi",
        "-t",
        String(pauseSec),
        "-i",
        "anullsrc=r=44100:cl=mono",
        "-filter_complex",
        "[0:a]aresample=44100,aformat=channel_layouts=mono[a0];[1:a]aresample=44100,aformat=channel_layouts=mono[a1];[a0][2:a][a1]concat=n=3:v=0:a=1[out]",
        "-map",
        "[out]",
        "-ar",
        "44100",
        "-ac",
        "1",
        "-b:a",
        "128k",
        outMp3,
      ];
    } else {
      ffArgs = [
        "-y",
        ...inputs,
        "-ar",
        "44100",
        "-ac",
        "1",
        "-b:a",
        "128k",
        outMp3,
      ];
    }

    execFile("ffmpeg", ffArgs, (ffErr) => {
      if (ffErr) {
        logger.warn("TtsSkill", `雙語 Cast 音訊合併失敗: ${ffErr.message}`);
        return resolve(null);
      }
      resolve(outMp3);
    });
  });
}

/**
 * 雙語語音播報：先廣東話 (Sin-Ji)、停頓 0.4 秒後再讀英文 (Samantha)，支援本機與 Google Cast
 */
async function speakBilingual(zhText, enText, options = {}) {
  if (quietMode.isQuietActive()) {
    const st = quietMode.getQuietStatus();
    logger.info(
      "TtsSkill",
      `[QUIET_MODE] ${st.reason}中，已跳過雙語現場喇叭播報`,
    );
    return;
  }
  const cleanZh = String(zhText || "").trim();
  const cleanEn = String(enText || "").trim();
  if (!cleanZh && !cleanEn) return;

  const pauseMs = options.pauseMs !== undefined ? options.pauseMs : 400;
  const defaultMask = parseInt(
    process.env.CALENDAR_VOICE_MASK || process.env.DEFAULT_SAY_MASK || "1",
    10,
  );
  const targetMask =
    options.mask !== undefined && options.mask !== null && !isNaN(options.mask)
      ? options.mask
      : defaultMask;

  const { playLocal, castDevices } = resolveTargetsByBitmask(targetMask);
  if (!playLocal && castDevices.length === 0) return;

  const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const zhAiff = cleanZh ? path.join(os.tmpdir(), `bi_zh_${uid}.aiff`) : null;
  const enAiff = cleanEn ? path.join(os.tmpdir(), `bi_en_${uid}.aiff`) : null;
  const castMp3 = path.join(os.tmpdir(), `bi_cast_${uid}.mp3`);

  const cleanup = () => {
    [zhAiff, enAiff, castMp3].forEach((f) => {
      if (f && fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch (e) {}
      }
    });
  };

  try {
    const zhRate = process.env.TTS_ZH_RATE
      ? parseInt(process.env.TTS_ZH_RATE, 10)
      : null;
    const enRate = parseInt(process.env.TTS_EN_RATE || "145", 10);

    if (zhAiff) {
      await synthesizeSayAiff("Sin-Ji", cleanZh, zhRate, zhAiff);
    }
    if (enAiff) {
      await synthesizeSayAiff("Samantha", cleanEn, enRate, enAiff);
    }

    let finalCastPath = null;
    if (googleCast && castDevices.length > 0) {
      finalCastPath = await synthesizeBilingualCastMp3(
        zhAiff,
        enAiff,
        castMp3,
        pauseMs / 1000,
      );
    }

    const playLocalSequential = async () => {
      if (zhAiff) await playLocalAudio(zhAiff);
      if (zhAiff && enAiff && pauseMs > 0) await sleep(pauseMs);
      if (enAiff) await playLocalAudio(enAiff);
    };

    const hasCastTargets = Boolean(
      googleCast && finalCastPath && castDevices.length > 0,
    );

    if (hasCastTargets && playLocal) {
      let resolveReadySignal;
      const readyBarrier = new Promise((resolve) => {
        resolveReadySignal = resolve;
      });

      const castPromise = googleCast
        .broadcastAudioToGoogleCast(
          finalCastPath,
          "audio/mpeg",
          () => resolveReadySignal(),
          castDevices,
        )
        .catch((err) => {
          logger.warn("TtsSkill", `雙語 Google Cast 投射異常: ${err.message}`);
          resolveReadySignal();
          return { broadcasted: 0 };
        });

      await readyBarrier;
      const syncDelayMs = parseInt(process.env.CAST_SYNC_DELAY_MS || "250", 10);
      if (syncDelayMs > 0) await sleep(syncDelayMs);

      await Promise.allSettled([playLocalSequential(), castPromise]);
    } else if (hasCastTargets && !playLocal) {
      await googleCast
        .broadcastAudioToGoogleCast(finalCastPath, "audio/mpeg", null, castDevices)
        .catch((err) => {
          logger.warn("TtsSkill", `雙語指定房間 Cast 投射異常: ${err.message}`);
        });
    } else if (playLocal) {
      await playLocalSequential();
    }
  } finally {
    setTimeout(cleanup, 3000);
  }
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
      lineMode
        ? {
            quickReply: buildLineQuickReplyItems(),
          }
        : { parse_mode: "Markdown" },
    );
  }

  const { playLocal, castDevices, activeLabels } =
    resolveTargetsByBitmask(targetMask);

  if (quietMode.isQuietActive()) {
    const st = quietMode.getQuietStatus();
    logger.info(
      "TtsSkill",
      `[QUIET_MODE] ${st.reason}中，已跳過現場喇叭播報: "${textToSay}"`,
    );
    return bot.safeSendMessage(
      chatId,
      `🔇 目前處於${st.reason}，已跳過現場喇叭播報（僅保留文字通知）："${textToSay}"`,
    );
  }

  if (!playLocal && castDevices.length === 0) {
    const warnMsg = lineMode
      ? `⚠️ 編號 ${targetMask} 沒有對應任何已設定的發聲裝置。\n\n${buildBitmaskHelpText(true)}`
      : `⚠️ 編號 \`${targetMask}\` 沒有對應任何已設定的發聲裝置。\n\n${buildBitmaskHelpText(false)}`;
    return bot.safeSendMessage(
      chatId,
      warnMsg,
      lineMode
        ? {
            quickReply: buildLineQuickReplyItems(),
          }
        : { parse_mode: "Markdown" },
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

function clearPendingLineSay(chatId) {
  const prev = pendingLineSaySessions.get(chatId);
  if (!prev) return false;
  if (prev.timer) clearTimeout(prev.timer);
  pendingLineSaySessions.delete(chatId);
  return true;
}

/**
 * 處理 LINE 平台分步輸入廣播內容 (切換動態六宮格選單並等待文字輸入)
 */
async function promptLineInteractiveSay(bot, msg, maskParam) {
  const chatId = msg.chat.id;
  const effectiveMask =
    maskParam !== null
      ? maskParam
      : parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
  const { activeLabels } = resolveTargetsByBitmask(effectiveMask);
  const targetDesc = activeLabels.join(" + ") || `編號 ${effectiveMask}`;

  clearPendingLineSay(chatId);

  const configuredCast =
    googleCast && typeof googleCast.parseConfiguredCastDevices === "function"
      ? googleCast.parseConfiguredCastDevices()
      : [];

  // 動態排除與順序替換：若從 /sayX (X !== 1) 進入，排除 /sayX 並排入 /say
  const candidates = [];
  if (maskParam !== null && maskParam !== 1) {
    candidates.push({ bit: 1, cmd: "/say", name: "MAC STUDIO" });
    for (const d of configuredCast) {
      if (d.bit !== maskParam) {
        candidates.push({ bit: d.bit, cmd: `/say${d.bit}`, name: d.name });
      }
    }
  } else {
    for (const d of configuredCast) {
      candidates.push({ bit: d.bit, cmd: `/say${d.bit}`, name: d.name });
    }
  }

  const keyboardOption = {
    title: "KEYBOARD",
    sub: "OPEN KEYBOARD",
    icon: "say",
    action: {
      type: "postback",
      label: "打開鍵盤輸入訊息",
      data: "noop_open_keyboard",
      inputOption: "openKeyboard",
    },
  };

  const targetOptions = candidates.map((c) => ({
    title: c.cmd.toUpperCase(),
    sub: lineRichMenu.sanitizeAscii(c.name, 16) || `BIT ${c.bit}`,
    icon: "say",
    action: {
      type: "message",
      label: c.cmd,
      text: c.cmd,
    },
  }));

  const baseOptions = [keyboardOption, ...targetOptions];
  const helpOption = {
    title: "HELP",
    sub: "BITMASK GUIDE",
    icon: "help",
    action: { type: "message", label: "HELP", text: "/say0" },
  };

  if (baseOptions.length <= 4) {
    await lineRichMenu.showDynamicPaginatedMenu(chatId, baseOptions, {
      chatBarText: "🗣️ 語音廣播選單",
      singlePageSlot5: {
        title: "CANCEL",
        sub: "BACK TO MENU",
        icon: "stop",
        action: { type: "message", label: "CANCEL", text: "/cancel" },
      },
      singlePageSlot6: helpOption,
    });
  } else {
    await lineRichMenu.showDynamicPaginatedMenu(
      chatId,
      [...baseOptions, helpOption],
      {
        forcePaginate: true,
        chatBarText: "🗣️ 語音廣播選單",
      },
    );
  }

  const promptText =
    `📢 【語音廣播】目標：${targetDesc}\n` +
    `──────────────\n` +
    `${buildBitmaskHelpText(true)}`;

  await bot.safeSendMessage(chatId, promptText, {
    quickReply: buildLineQuickReplyItems(),
  });

  // 註冊 60 秒內接收用戶下一條文字訊息作為廣播內容
  const expireTimer = setTimeout(() => {
    pendingLineSaySessions.delete(chatId);
    if (lineRichMenu.hasDynamicMenu(chatId)) {
      lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
    }
  }, 60000);

  pendingLineSaySessions.set(chatId, {
    mask: effectiveMask,
    timer: expireTimer,
  });
}

module.exports = {
  name: "TTS Broadcast",
  description: "Mac 本地與 Google Cast Bitmask 分區語音廣播",
  broadcastText,
  speakBilingual,
  clearPendingLineSay,
  /**
   * 供主訊息路由在非指令文字訊息時檢查是否處於 LINE /say 等待輸入狀態
   */
  consumePendingLineSay: (bot, msg) => {
    if (!isLinePlatform(msg) || !msg.text) return false;
    const chatId = msg.chat.id;
    const session = pendingLineSaySessions.get(chatId);
    if (!session) return false;

    const trimmed = msg.text.trim();
    if (!trimmed || trimmed.startsWith("/")) {
      if (!/^\/say0$/i.test(trimmed)) {
        clearPendingLineSay(chatId);
      }
      return false;
    }

    clearPendingLineSay(chatId);
    if (lineRichMenu.hasDynamicMenu(chatId)) {
      lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
    }
    broadcastText(bot, msg, trimmed, session.mask);
    return true;
  },
  commands: [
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

        // 輸入 /say0 顯示 Bitmask 編號速查表
        if (maskParam === 0) {
          return bot.safeSendMessage(
            chatId,
            buildBitmaskHelpText(lineMode),
            lineMode
              ? {
                  quickReply: buildLineQuickReplyItems(),
                }
              : { parse_mode: "Markdown" },
          );
        }

        if (textToSay) {
          // 清除可能殘留的等待狀態並還原預設選單
          clearPendingLineSay(chatId);
          if (lineMode && lineRichMenu.hasDynamicMenu(chatId)) {
            lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
          }
          broadcastText(bot, msg, textToSay, maskParam);
        } else if (lineMode) {
          // LINE 平台分步輸入：列出精簡設備表 + 詳細說明，並自動跳轉回正常系統 Keyboard
          promptLineInteractiveSay(bot, msg, maskParam);
        } else {
          // Telegram 平台維持原有 force_reply 與設備表提示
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
      desc: "重複廣播上一次語句並啟動現場錄音，支援 1/2/4/8/16 房間組合（如 `/repeat8`、`/repeat 8`、`/rep8`，不帶數字套用 DEFAULT_SAY_MASK，別名: /rep）",
      regex: /^\/(repeat|rep)(?:\s*(\d+))?\s*$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const lineMode = isLinePlatform(msg);
        const maskParam =
          match && match[2] !== undefined ? parseInt(match[2], 10) : null;

        if (maskParam === 0) {
          return bot.safeSendMessage(
            chatId,
            buildBitmaskHelpText(lineMode),
            lineMode
              ? { quickReply: buildLineQuickReplyItems() }
              : { parse_mode: "Markdown" },
          );
        }

        if (!lastSpokenText) {
          return bot.safeSendMessage(
            chatId,
            "⚠️ 目前沒有可重複嘅上一次廣播紀錄。\n💡 用法：`/repeat` 或 `/repeat<組合>`（如 `/repeat8`、`/repeat 8`、`/rep8`）",
            lineMode ? {} : { parse_mode: "Markdown" },
          );
        }

        const defaultMask = parseInt(process.env.DEFAULT_SAY_MASK || "1", 10);
        const effectiveMask =
          maskParam !== null && !isNaN(maskParam) ? maskParam : defaultMask;
        const { playLocal, castDevices, activeLabels } =
          resolveTargetsByBitmask(effectiveMask);

        if (playLocal || castDevices.length > 0) {
          const targetDesc =
            activeLabels.join(" + ") || `編號 ${effectiveMask}`;
          bot.safeSendMessage(
            chatId,
            `🔄 正在重複廣播上一次語句（目標：${targetDesc}）：\n"${lastSpokenText}"`,
          );
        }
        broadcastText(bot, msg, lastSpokenText, effectiveMask);
      },
    },
  ],
};
