const { spawn, execFile, exec } = require("child_process");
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
let lastHeardSnippet = "(尚未收到聲音)";
let activeMicDevice = "偵測中...";
let latestMicPeak = "0.0000";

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

function stopWakeWordListener() {
  if (wakeProc) {
    try {
      wakeProc.kill("SIGKILL");
    } catch (e) {}
    wakeProc = null;
  }
  exec("pkill -f wakeword_bin", () => {});
}

function startWakeWordViaTerminalFallback(phrase, execInfo) {
  const signalFile = path.join(os.tmpdir(), `wake_signal_${Date.now()}.txt`);
  const fullCmd = `"${execInfo.cmd}" "${phrase}" > "${signalFile}" 2>&1`;
  const osaCmd = `osascript -e 'tell application "Terminal" to do script "${fullCmd.replace(/"/g, '\\"')}; exit"'`;

  logger.info(
    "WakeWordSkill",
    "🔄 切換為 Terminal 授權監聽模式以繞過 macOS 背景 TCC 限制...",
  );
  exec(osaCmd);

  const pollTimer = setInterval(() => {
    if (!isEnabled || isCapturingCommand) {
      clearInterval(pollTimer);
      try {
        if (fs.existsSync(signalFile)) fs.unlinkSync(signalFile);
      } catch (e) {}
      return;
    }

    if (fs.existsSync(signalFile)) {
      const content = fs.readFileSync(signalFile, "utf8");
      const lines = content.trim().split("\n");
      for (const line of lines.slice(-5)) {
        if (line.startsWith("MIC_DEVICE:"))
          activeMicDevice = line.replace("MIC_DEVICE:", "").trim();
        if (line.startsWith("PEAK:"))
          latestMicPeak = line.replace("PEAK:", "").trim();
        if (line.startsWith("HEARD:"))
          lastHeardSnippet = line.replace("HEARD:", "").trim();
      }

      if (content.includes("WAKE_DETECTED")) {
        clearInterval(pollTimer);
        try {
          fs.unlinkSync(signalFile);
        } catch (e) {}

        const now = Date.now();
        if (now - lastTriggerTime >= 10000) {
          lastTriggerTime = now;
          logger.info(
            "WakeWordSkill",
            `⚡ [Terminal模式] 偵測到喚醒詞！識別內容: ${lastHeardSnippet}`,
          );
          stopWakeWordListener();
          handleWakeWordTriggered();
        }
      }
    }
  }, 500);
}

function startWakeWordListener() {
  if (!isEnabled || isCapturingCommand || wakeProc) return;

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

  let tccDenied = false;
  wakeProc = spawn(execInfo.cmd, spawnArgs);

  wakeProc.stdout.on("data", (data) => {
    const lines = data.toString().trim().split("\n");
    for (const line of lines) {
      if (line.startsWith("MIC_DEVICE:")) {
        activeMicDevice = line.replace("MIC_DEVICE:", "").trim();
        logger.info(
          "WakeWordSkill",
          `🎤 當前使用咪高風裝置: [${activeMicDevice}]`,
        );
      } else if (line.startsWith("PEAK:")) {
        latestMicPeak = line.replace("PEAK:", "").trim();
      } else if (line.includes("LISTENING_STARTED")) {
        logger.info(
          "WakeWordSkill",
          `🟢 已進入全天候「${phrase}」語音待命狀態`,
        );
      } else if (line.startsWith("HEARD:")) {
        lastHeardSnippet = line.replace("HEARD:", "").trim();
        logger.info("WakeWordSkill", `🗣️ 實時聽寫: "${lastHeardSnippet}"`);
      } else if (line.includes("WAKE_DETECTED")) {
        const now = Date.now();
        if (now - lastTriggerTime < 10000) return;
        lastTriggerTime = now;

        logger.info("WakeWordSkill", `⚡ 偵測到喚醒詞呼叫！原始辨識: ${line}`);
        stopWakeWordListener();
        handleWakeWordTriggered();
        return;
      }
    }
  });

  wakeProc.stderr.on("data", (data) => {
    const errText = data.toString().trim();
    if (errText) {
      logger.error("WakeWordSkill", `喚醒詞監聽異常: ${errText}`);
      if (
        errText.includes("Speech Recognition permission denied") ||
        errText.includes("AudioEngine failed")
      ) {
        tccDenied = true;
      }
    }
  });

  wakeProc.on("close", () => {
    wakeProc = null;
    if (isEnabled && !isCapturingCommand) {
      if (tccDenied) {
        startWakeWordViaTerminalFallback(phrase, execInfo);
      } else {
        setTimeout(startWakeWordListener, 3000);
      }
    }
  });
}

/**
 * 聽到「Lucky AI」後：播放 icq-uh-oh.mp3 提示音 -> 智能人聲偵測錄音 -> 轉發錄音檔與 Ollama 分析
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
  const maxSeconds = parseInt(
    process.env.WAKEWORD_MAX_SECONDS ||
      process.env.WAKEWORD_RECORD_SECONDS ||
      "45",
    10,
  );
  const silenceStop = process.env.VAD_SILENCE_SECONDS || "2.2";
  const noSpeechTimeout = "6.0";
  const phrase = (process.env.WAKEWORD_PHRASE || "Lucky AI").trim();

  // 優先播放經典 ICQ "Uh-oh!" 提示音，若不存在則降級為 chime.mp3 或語音提示
  const icqSoundPath = path.join(
    __dirname,
    "..",
    "assets",
    "sounds",
    "icq-uh-oh.mp3",
  );
  const fallbackChimePath = path.join(
    __dirname,
    "..",
    "assets",
    "sounds",
    "chime.mp3",
  );

  if (fs.existsSync(icqSoundPath)) {
    execFile("afplay", [icqSoundPath], () => {});
  } else if (fs.existsSync(fallbackChimePath)) {
    execFile("afplay", [fallbackChimePath], () => {});
  } else {
    execFile("say", ["-v", "Sin-Ji", "喺度，請講"], () => {});
  }

  setTimeout(() => {
    const tmpFilePath = path.join(os.tmpdir(), `wake_${Date.now()}.m4a`);
    const recExec = getRecordExecutable();
    const spawnArgs = [
      ...recExec.args,
      tmpFilePath,
      String(maxSeconds),
      String(silenceStop),
      noSpeechTimeout,
    ];

    logger.task(
      primaryChatId,
      "wakeword-rec",
      `開始智能錄製喚醒詞後續語音 (最長 ${maxSeconds} 秒，講完靜音 ${silenceStop} 秒即停)...`,
    );

    execFile(
      recExec.cmd,
      spawnArgs,
      { timeout: (maxSeconds + 15) * 1000 },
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
            const stats = recordSkill.parseRecordStats(stdout);
            const fileStats = fs.statSync(tmpFilePath);
            const actualSecStr = stats.duration
              ? `${stats.duration} 秒`
              : `${maxSeconds} 秒`;

            if (!stats.hasSpeech && stats.reason === "NO_SPEECH") {
              logger.info(
                "WakeWordSkill",
                `喚醒後 ${noSpeechTimeout} 秒未偵測到說話，判定為環境誤觸發，已自動恢復監聽。`,
              );
              fs.unlinkSync(tmpFilePath);
            } else if (fileStats.size < 2048) {
              logger.warn("WakeWordSkill", "錄音體積過小，略過處理");
              fs.unlinkSync(tmpFilePath);
            } else {
              for (const targetId of allowedIds) {
                await globalBotRef
                  .sendVoice(targetId, tmpFilePath, {
                    caption: `🎙️ 【現場語音喚醒：${phrase}】用戶說話錄音 (${actualSecStr})`,
                  })
                  .catch((err) => {
                    logger.error(
                      "WakeWordSkill",
                      `傳送喚醒錄音至 [Chat:${targetId}] 失敗`,
                      err,
                    );
                  });
              }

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
          setTimeout(startWakeWordListener, 1200);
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
              ? "🎙️ 正在智能錄音處理中"
              : "🟡 待命重連中"
          : "🔴 已關閉";
        return bot.safeSendMessage(
          chatId,
          `👂 *語音喚醒監聽狀態*\n` +
            `• 喚醒詞：\`${phrase}\`\n` +
            `• 狀態：${statusStr}\n` +
            `• 使用咪高風：\`${activeMicDevice}\`\n` +
            `• 即時音量峰值：\`${latestMicPeak}\` (講嘢時應大於 0.02)\n` +
            `• 最近聽到聲音：\`${lastHeardSnippet}\`\n` +
            `• 智能錄音設定：講完靜音 ${process.env.VAD_SILENCE_SECONDS || 2.5} 秒自動結束 (最長 ${process.env.WAKEWORD_MAX_SECONDS || 45} 秒)`,
          { parse_mode: "Markdown" },
        );
      },
    },
  ],
};
