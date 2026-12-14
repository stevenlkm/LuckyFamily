const { execFile, execFileSync } = require("child_process");
const { Worker } = require("worker_threads");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("../utils/logger");

let isRecording = false;
let isAiProcessing = false;

const recordingQueue = [];
const aiQueue = [];

function getRecordExecutable() {
  const binPath = path.join(__dirname, "record_bin");
  const swiftPath = path.join(__dirname, "record.swift");

  if (fs.existsSync(swiftPath)) {
    const needCompile =
      !fs.existsSync(binPath) ||
      fs.statSync(swiftPath).mtimeMs > fs.statSync(binPath).mtimeMs;
    if (needCompile) {
      try {
        logger.info("RecordSkill", "🔨 正在自動編譯 record.swift -> record_bin...");
        execFileSync("swiftc", [swiftPath, "-o", binPath], {
          stdio: "pipe",
          timeout: 45000,
        });
      } catch (err) {
        logger.warn(
          "RecordSkill",
          `自動編譯 record.swift 失敗，改用現有執行檔或 swift 直譯: ${err.message}`,
        );
      }
    }
  }

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

/**
 * 解析 record_bin 輸出的智能錄音統計資訊
 */
function parseRecordStats(stdout) {
  const match = (stdout || "").match(
    /RECORD_DONE\|DURATION:([\d.]+)\|SPEECH:(true|false)\|REASON:([A-Z_]+)/,
  );
  if (!match) {
    return { duration: null, hasSpeech: true, reason: "COMPLETED" };
  }
  return {
    duration: parseFloat(match[1]),
    hasSpeech: match[2] === "true",
    reason: match[3],
  };
}

function processNextAiTask() {
  if (isAiProcessing || aiQueue.length === 0) return;

  isAiProcessing = true;
  const task = aiQueue.shift();
  const {
    bot,
    chatId,
    tmpFilePath,
    contextPrompt,
    senderMeta,
    onComplete,
    options = {},
  } = task;
  const conversationHistory = Array.isArray(options.conversationHistory)
    ? options.conversationHistory
    : [];
  const imagePaths = Array.isArray(options.imagePaths)
    ? options.imagePaths
    : [];
  const onError =
    typeof options.onError === "function" ? options.onError : null;

  const ollamaHost = process.env.OLLAMA_HOST || "http://localhost:11434";
  const baseOllamaModel = process.env.OLLAMA_MODEL || "gemma4:12b";
  const isVoiceReply =
    typeof onComplete === "function" ||
    (senderMeta && senderMeta.userId === "VoiceWakeWord");
  const replyMode = isVoiceReply ? "voice_reply" : "analysis";
  const ollamaModel = isVoiceReply
    ? (process.env.OLLAMA_VOICE_MODEL || "").trim() || baseOllamaModel
    : baseOllamaModel;
  const workerPath = path.join(__dirname, "aiWorker.js");

  logger.task(
    chatId,
    "ai",
    `啟動 Worker Thread 進行 Ollama (${ollamaModel}) 分析...`,
  );
  const remainingMsg =
    aiQueue.length > 0 ? ` (隊列剩餘 ${aiQueue.length} 個任務)` : "";
  bot.safeSendMessage(
    chatId,
    `🤖 正在執行 Ollama (\`${ollamaModel}\`) 對話脈絡分析${remainingMsg}...`,
    { parse_mode: "Markdown" },
  );

  const worker = new Worker(workerPath, {
    workerData: {
      filePath: tmpFilePath,
      ollamaHost,
      ollamaModel,
      contextPrompt,
      replyMode,
      conversationHistory,
      imagePaths,
    },
  });

  const finishTask = () => {
    if (fs.existsSync(tmpFilePath)) {
      try {
        fs.unlinkSync(tmpFilePath);
      } catch (e) {}
    }
    for (const imgPath of imagePaths) {
      if (imgPath && fs.existsSync(imgPath)) {
        try {
          fs.unlinkSync(imgPath);
        } catch (e) {}
      }
    }
    isAiProcessing = false;
    processNextAiTask();
  };

  worker.on("message", async (result) => {
    if (result.success) {
      logger.info("RecordSkill", `Ollama (${ollamaModel}) AI 分析成功完成`);
      const sourceLine = senderMeta
        ? `📌 *觸發來源*：${senderMeta.platform} - ${senderMeta.displayName}\n`
        : "";
      const contextLine = contextPrompt
        ? `🗣️ *廣播/喚醒語句*：「${contextPrompt}」\n`
        : "";

      const report = `🧠 *Ollama (${ollamaModel}) 對話分析報告*\n${sourceLine}${contextLine}\n${result.analysis}`;

      await bot.safeSendMessage(chatId, report, { parse_mode: "Markdown" });

      if (typeof bot.broadcastToAllowedTelegramUsers === "function") {
        const isOrigTelegram = senderMeta && senderMeta.platform === "Telegram";
        const excludeId = isOrigTelegram ? chatId : null;
        await bot.broadcastToAllowedTelegramUsers(
          report,
          { parse_mode: "Markdown" },
          excludeId,
        );
      }

      if (typeof onComplete === "function") {
        try {
          await onComplete(result);
        } catch (cbErr) {
          logger.error("RecordSkill", "AI 完成回調執行失敗", cbErr);
        }
      }
    } else {
      logger.error("RecordSkill", `AI 分析失敗: ${result.error}`);
      await bot.safeSendMessage(chatId, `⚠️ AI 分析失敗：\n${result.error}`);
      if (onError) {
        try {
          await onError(new Error(result.error));
        } catch (e) {}
      }
    }
    finishTask();
  });

  worker.on("error", async (err) => {
    logger.error("RecordSkill", "AI Worker 線程發生異常", err);
    bot.safeSendMessage(chatId, `❌ AI 線程發生錯誤: ${err.message}`);
    if (onError) {
      try {
        await onError(err);
      } catch (e) {}
    }
    finishTask();
  });
}

function enqueueAiTask(
  bot,
  chatId,
  tmpFilePath,
  contextPrompt,
  senderMeta = null,
  onComplete = null,
  options = {},
) {
  aiQueue.push({
    bot,
    chatId,
    tmpFilePath,
    contextPrompt,
    senderMeta,
    onComplete,
    options,
  });
  processNextAiTask();
}

function processNextRecordTask() {
  if (isRecording || recordingQueue.length === 0) return;

  const nextTask = recordingQueue.shift();
  executeRecord(
    nextTask.bot,
    nextTask.msg,
    nextTask.maxSeconds,
    nextTask.contextPrompt,
    nextTask.senderMeta,
  );
}

function executeRecord(bot, msg, maxSeconds, contextPrompt, senderMeta = null) {
  isRecording = true;
  const chatId = msg.chat.id;
  const tmpFilePath = path.join(os.tmpdir(), `rec_${Date.now()}.m4a`);
  const execInfo = getRecordExecutable();

  const silenceStop = process.env.VAD_SILENCE_SECONDS || "2.5";
  const noSpeechTimeout = process.env.VAD_NO_SPEECH_TIMEOUT || "8.0";
  const spawnArgs = [
    ...execInfo.args,
    tmpFilePath,
    String(maxSeconds),
    String(silenceStop),
    noSpeechTimeout,
  ];

  logger.task(
    chatId,
    "record",
    `開始智能人聲偵測錄音 (上限 ${maxSeconds} 秒，靜音 ${silenceStop} 秒自動結束)`,
  );
  bot.safeSendMessage(
    chatId,
    `🎙️ 正在智能聆聽現場聲音（講完停頓 ${silenceStop} 秒自動結束，最長 ${maxSeconds} 秒）...`,
  );

  const childProc = execFile(
    execInfo.cmd,
    spawnArgs,
    { timeout: (maxSeconds + 15) * 1000 },
    async (error, stdout, stderr) => {
      bot.unregisterActiveTask(chatId, "record");

      try {
        if (error) {
          const errMsg = (stderr || stdout || error.message).trim();
          logger.error("RecordSkill", `錄音腳本失敗: ${errMsg}`, error);
          if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);

          bot.safeSendMessage(
            chatId,
            `❌ 錄音失敗：\n\`${errMsg}\`\n\n💡 *排查指引*：請於 Mac 系統設定 -> 隱私權與安全性 -> 咪高風 確保「終端機.app」為開啟狀態。`,
            { parse_mode: "Markdown" },
          );
        } else if (!fs.existsSync(tmpFilePath)) {
          logger.error(
            "RecordSkill",
            `錄音腳本結束，但找不到輸出檔案: ${tmpFilePath}`,
          );
          bot.safeSendMessage(chatId, "❌ 錄音失敗：找不到錄音檔案。");
        } else {
          const stats = parseRecordStats(stdout);
          const fileStats = fs.statSync(tmpFilePath);
          const actualSecStr = stats.duration
            ? `${stats.duration} 秒`
            : `${maxSeconds} 秒`;
          logger.info(
            "RecordSkill",
            `智能錄音結束 (時長: ${actualSecStr}, 偵測到人聲: ${stats.hasSpeech}, 原因: ${stats.reason})`,
          );

          if (!stats.hasSpeech && stats.reason === "NO_SPEECH") {
            if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);
            bot.safeSendMessage(
              chatId,
              `🔇 現場連續 ${noSpeechTimeout} 秒未偵測到人聲說話，已自動提早結束錄音（省去無效 AI 分析）。`,
            );
          } else if (fileStats.size < 2048) {
            logger.warn("RecordSkill", "錄音檔案體積小於 2KB，判定為無效聲音");
            if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);
            bot.safeSendMessage(
              chatId,
              "❌ 錄音失敗：錄音檔案長度無效，請確認麥克風收音是否正常。",
            );
          } else {
            const reasonLabel =
              stats.reason === "SILENCE_AFTER_SPEECH"
                ? "講完自動停止"
                : "達到上限";
            await bot.safeSendMessage(
              chatId,
              `📤 錄音完成（共 ${actualSecStr}，${reasonLabel}），正在傳送語音...`,
            );

            await bot.sendVoice(
              chatId,
              tmpFilePath,
              {
                caption: `🎙️ Mac Studio 智能現場錄音 (${actualSecStr})`,
              },
              {
                filename: path.basename(tmpFilePath),
                contentType: "audio/mp4",
              },
            );

            enqueueAiTask(bot, chatId, tmpFilePath, contextPrompt, senderMeta);
          }
        }
      } catch (err) {
        logger.error("RecordSkill", "傳送語音訊息失敗", err);
        bot.safeSendMessage(chatId, `❌ 傳送錄音失敗: ${err.message}`);
        if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);
      } finally {
        isRecording = false;
        processNextRecordTask();
      }
    },
  );

  bot.registerActiveTask(chatId, "record", () => {
    try {
      if (childProc) childProc.kill("SIGKILL");
    } catch (e) {}
    if (fs.existsSync(tmpFilePath)) {
      try {
        fs.unlinkSync(tmpFilePath);
      } catch (e) {}
    }
    isRecording = false;
    recordingQueue.length = 0;
    aiQueue.length = 0;
    logger.warn(
      "RecordSkill",
      `用戶 [Chat:${chatId}] 取消了錄音與 AI 佇列任務`,
    );
    bot.safeSendMessage(chatId, "🛑 錄音與 AI 分析佇列任務已成功取消。");
  });
}

async function startRecordTask(
  bot,
  msg,
  durationSeconds = null,
  contextPrompt = null,
  senderMeta = null,
) {
  const maxSecs =
    durationSeconds || parseInt(process.env.RECORD_MAX_SECONDS || "60", 10);
  if (isRecording) {
    recordingQueue.push({
      bot,
      msg,
      maxSeconds: maxSecs,
      contextPrompt,
      senderMeta,
    });
    logger.info(
      "RecordSkill",
      `當前正在錄音，任務已加入佇列 (排隊數: ${recordingQueue.length})`,
    );
    return bot.safeSendMessage(
      msg.chat.id,
      `⏳ 已加入錄音排隊隊列（前面有 ${recordingQueue.length} 個錄音任務）...`,
    );
  }

  executeRecord(bot, msg, maxSecs, contextPrompt, senderMeta);
}

module.exports = {
  name: "Audio Record",
  description: "Mac 本地環境智能錄音",
  startRecordTask,
  enqueueAiTask,
  parseRecordStats,
  isRecordingActive: () => isRecording,
  commands: [
    {
      cmd: "record",
      desc: "智能偵測人聲錄音（講完自動停止，最長 60 秒）並觸發 Ollama AI 分析 (別名: /rec)",
      regex: /^\/(record|rec)$/,
      handler: async (bot, msg) => {
        const platform =
          msg.platform ||
          (String(msg.chat.id).startsWith("U") ? "Line" : "Telegram");
        const userId = msg.from ? msg.from.id : msg.chat.id;
        const firstName =
          msg.from && msg.from.first_name ? msg.from.first_name : "Unknown";
        const username =
          msg.from && msg.from.username ? ` (@${msg.from.username})` : "";
        const senderMeta = {
          platform,
          userId,
          displayName: `${firstName}${username}`,
        };

        await startRecordTask(bot, msg, null, null, senderMeta);
      },
    },
  ],
};
