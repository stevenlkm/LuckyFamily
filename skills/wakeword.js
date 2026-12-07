const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("../utils/logger");
const recordSkill = require("./record");

let wakeProc = null;
let isEnabled = false;
let isCapturingCommand = false;
let lastTriggerTime = 0;
let globalBotRef = null;

function getWakeWordExecutable() {
  const binPath = path.join(__dirname, "wakeword_bin");
  const swiftPath = path.join(__dirname, "wakeword.swift");

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

function getRecordExecutable() {
  const binPath = path.join(__dirname, "record_bin");
  const swiftPath = path.join(__dirname, "record.swift");

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

function getAllowedTelegramIds() {
  return (process.env.ALLOWED_TELEGRAM_IDS || "")
    .split(",")
    .map((id) => Number(id.trim()))
    .filter((id) => !isNaN(id) && id > 0);
}

/**
 * 停止背景喚醒詞監聽進程並釋放咪高風
 */
function stopWakeWordListener() {
  if (wakeProc) {
    try {
      wakeProc.kill("SIGKILL");
    } catch (e) {}
    wakeProc = null;
  }
}

/**
 * 啟動背景喚醒詞監聽守護進程
 */
function startWakeWordListener() {
  if (!isEnabled || isCapturingCommand || wakeProc) return;

  // 若手動 /record 正在進行中，延後 5 秒再檢查
  if (
    typeof recordSkill.isRecordingActive === "function" &&
    recordSkill.isRecordingActive()
  ) {
    setTimeout(startWakeWordListener, 5000);
    return;
  }

  const phrase = (process.env.WAKEWORD_PHRASE || "lucky ai").trim();
  const execInfo = getWakeWordExecutable();
  const spawnArgs = [...execInfo.args, phrase];

  logger.info(
    "WakeWordSkill",
    `👂 正在啟動背景喚醒詞監聽 (喚醒詞: "${phrase}")...`,
  );

  wakeProc = spawn(execInfo.cmd, spawnArgs);

  wakeProc.stdout.on("data", (data) => {
    const output = data.toString().trim();
    if (output.includes("LISTENING_STARTED")) {
      logger.info("WakeWordSkill", `🟢 已進入全天候「${phrase}」語音待命狀態`);
    } else if (output.includes("WAKE_DETECTED")) {
      const now = Date.now();
      // 15 秒冷卻防抖動，避免重複觸發
      if (now - lastTriggerTime < 15000) return;
      lastTriggerTime = now;

      logger.info("WakeWordSkill", `⚡ 偵測到喚醒詞呼叫！原始辨識: ${output}`);
      stopWakeWordListener();
      handleWakeWordTriggered();
    }
  });

  wakeProc.stderr.on("data", (data) => {
    const errText = data.toString().trim();
    if (errText) {
      logger.error("WakeWordSkill", `喚醒詞監聽異常: ${errText}`);
    }
  });

  wakeProc.on("close", (code) => {
    wakeProc = null;
    // 若非主動關閉且非正在錄音中，3 秒後自動重啟監聽守護
    if (isEnabled && !isCapturingCommand) {
      setTimeout(startWakeWordListener, 3000);
    }
  });
}

/**
 * 聽到「Lucky AI」後：播放提示音 -> 錄低用戶說話 -> 傳送錄音檔及 Ollama 分析給所有 ALLOWED_TELEGRAM_IDS
 */
function handleWakeWordTriggered() {
  if (!globalBotRef) return;
  isCapturingCommand = true;

  const allowedIds = getAllowedTelegramIds();
  if (allowedIds.length === 0) {
    logger.warn(
      "WakeWordSkill",
      "未設定 ALLOWED_TELEGRAM_IDS，無法發送喚醒詞錄音結果。",
    );
    isCapturingCommand = false;
    startWakeWordListener();
    return;
  }

  const primaryChatId = allowedIds[0];
  const durationSeconds = parseInt(
    process.env.WAKEWORD_RECORD_SECONDS || "15",
    10,
  );
  const phrase = (process.env.WAKEWORD_PHRASE || "Lucky AI").trim();

  // 1. 播放提示音 / 語音回應「喺度，請講」，提示現場用戶開始講嘢
  const chimePath = path.join(__dirname, "..", "assets", "sounds", "chime.mp3");
  if (fs.existsSync(chimePath)) {
    execFile("afplay", [chimePath], () => {});
  } else {
    execFile("say", ["-v", "Sin-Ji", "喺度，請講"], () => {});
  }

  // 2. 通知所有 ALLOWED_TELEGRAM_IDS 現場有人呼叫了 Lucky AI
  if (typeof globalBotRef.broadcastToAllowedTelegramUsers === "function") {
    globalBotRef
      .broadcastToAllowedTelegramUsers(
        `🎙️ *現場語音喚醒觸發 (「${phrase}」)*\n正在錄製現場用戶說話 (${durationSeconds} 秒)...`,
        { parse_mode: "Markdown" },
      )
      .catch(() => {});
  }

  // 延遲 1.2 秒等提示音播完先正式收音，避免錄入提示音本身
  setTimeout(() => {
    const tmpFilePath = path.join(os.tmpdir(), `wake_${Date.now()}.m4a`);
    const recExec = getRecordExecutable();
    const spawnArgs = [...recExec.args, tmpFilePath, String(durationSeconds)];

    logger.task(
      primaryChatId,
      "wakeword-rec",
      `開始錄製喚醒詞後續語音 (${durationSeconds} 秒)...`,
    );

    execFile(
      recExec.cmd,
      spawnArgs,
      { timeout: (durationSeconds + 15) * 1000 },
      async (error, stdout, stderr) => {
        try {
          if (error || !fs.existsSync(tmpFilePath)) {
            const errMsg = (
              stderr ||
              stdout ||
              error?.message ||
              "找不到錄音檔"
            ).trim();
            logger.error("WakeWordSkill", `喚醒後錄音失敗: ${errMsg}`);
            if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);
          } else {
            const stats = fs.statSync(tmpFilePath);
            if (stats.size < 2048) {
              logger.warn("WakeWordSkill", "錄音體積過小，略過處理");
              fs.unlinkSync(tmpFilePath);
            } else {
              // 3. 將錄音檔發送給所有 ALLOWED_TELEGRAM_IDS 用戶
              for (const targetId of allowedIds) {
                await globalBotRef
                  .sendVoice(targetId, tmpFilePath, {
                    caption: `🎙️ 【現場語音喚醒：${phrase}】用戶說話錄音 (${durationSeconds}秒)`,
                  })
                  .catch((err) => {
                    logger.error(
                      "WakeWordSkill",
                      `傳送喚醒錄音至 [Chat:${targetId}] 失敗`,
                      err,
                    );
                  });
              }

              // 4. 交由 Ollama AI 進行語音轉寫與對話分析，完成後會自動轉發給所有 ALLOWED_TELEGRAM_IDS
              const senderMeta = {
                platform: "Mac Studio 現場咪高風",
                userId: "VoiceWakeWord",
                displayName: `呼叫「${phrase}」`,
              };
              const contextPrompt = `現場家人剛剛呼叫了喚醒詞「${phrase}」並說出以下內容，請總結他們的說話內容、意圖或需要協助的事項`;

              recordSkill.enqueueAiTask(
                globalBotRef,
                primaryChatId,
                tmpFilePath,
                contextPrompt,
                senderMeta,
              );
            }
          }
        } finally {
          isCapturingCommand = false;
          // 5. 錄音完成並交棒給 AI Worker 後，立即恢復背景喚醒詞監聽
          setTimeout(startWakeWordListener, 1500);
        }
      },
    );
  }, 1200);
}

module.exports = {
  name: "Wake Word Listener",
  description: "「Lucky AI」現場語音喚醒監聽",
  init: (bot) => {
    globalBotRef = bot;
    isEnabled =
      (process.env.WAKEWORD_ENABLED || "true").toLowerCase() === "true";
    if (isEnabled) {
      // 延遲 3 秒啟動，確保主程式與其他 Skill 已就緒
      setTimeout(startWakeWordListener, 3000);
    }
  },
  commands: [
    {
      cmd: "wakeword",
      desc: "開關或查看「Lucky AI」現場語音喚醒監聽 (用法: `/wakeword on` 或 `/wakeword off`)",
      regex: /^\/(wakeword|wake)(?:\s+(on|off|status))?$/i,
      handler: async (bot, msg, match) => {
        globalBotRef = bot;
        const chatId = msg.chat.id;
        const action = match[2] ? match[2].toLowerCase() : "status";
        const phrase = (process.env.WAKEWORD_PHRASE || "lucky ai").trim();

        if (action === "on") {
          isEnabled = true;
          startWakeWordListener();
          return bot.safeSendMessage(
            chatId,
            `👂 已開啟「${phrase}」現場語音喚醒監聽！`,
          );
        }

        if (action === "off") {
          isEnabled = false;
          stopWakeWordListener();
          return bot.safeSendMessage(
            chatId,
            `🔇 已關閉「${phrase}」現場語音喚醒監聽。`,
          );
        }

        const statusStr = isEnabled
          ? wakeProc
            ? "🟢 正在監聽中"
            : isCapturingCommand
              ? "🎙️ 正在錄音處理中"
              : "🟡 待命重連中"
          : "🔴 已關閉";
        return bot.safeSendMessage(
          chatId,
          `👂 *語音喚醒監聽狀態*\n• 喚醒詞：\`${phrase}\`\n• 狀態：${statusStr}\n• 喚醒錄音長度：${process.env.WAKEWORD_RECORD_SECONDS || 15} 秒\n\n輸入 \`/wakeword on\` 或 \`/wakeword off\` 可隨時切換。`,
          { parse_mode: "Markdown" },
        );
      },
    },
  ],
};
