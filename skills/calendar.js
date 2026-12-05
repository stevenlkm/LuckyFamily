const { execFile } = require("child_process");
const { Worker } = require("worker_threads");
const fs = require("fs");
const path = require("path");
const logger = require("../utils/logger");

// 記錄已發送過臨近提醒的行程 Key (格式: "eventId_YYYY-MM-DD")，防止重複轟炸
const notifiedEvents = new Set();
let lastMorningBriefDate = null;
let schedulerStarted = false;

/**
 * 偵測優先使用編譯後的 calendar_bin 或 swift 腳本
 */
function getCalendarExecutable() {
  const binPath = path.join(__dirname, "calendar_bin");
  const swiftPath = path.join(__dirname, "calendar.swift");

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

/**
 * 呼叫原生 Swift/EventKit 讀取指定行事曆行程
 */
function fetchCalendarEvents(calendarName, hoursAhead = 24) {
  return new Promise((resolve, reject) => {
    const execInfo = getCalendarExecutable();
    const spawnArgs = [...execInfo.args, calendarName, String(hoursAhead)];

    execFile(
      execInfo.cmd,
      spawnArgs,
      { timeout: 15000 },
      (error, stdout, stderr) => {
        if (error) {
          const errMsg = (stderr || stdout || error.message).trim();
          return reject(new Error(errMsg));
        }

        try {
          const events = JSON.parse(stdout.trim());
          resolve(events);
        } catch (parseErr) {
          reject(new Error(`解析行事曆 JSON 失敗: ${parseErr.message}`));
        }
      },
    );
  });
}

/**
 * 啟動背景 Worker Thread 呼叫 Ollama 分析行程
 */
function runCalendarAiWorker(
  bot,
  chatId,
  mode,
  calendarName,
  events,
  triggerVoice = false,
) {
  const ollamaHost = process.env.OLLAMA_HOST || "http://localhost:11434";
  const ollamaModel = process.env.OLLAMA_MODEL || "gemma4:12b";
  const workerPath = path.join(__dirname, "calendarWorker.js");

  logger.task(
    chatId,
    "calendar-ai",
    `啟動 Worker Thread 分析行事曆 [${calendarName}] (模式: ${mode}, 行程數: ${events.length})`,
  );

  const worker = new Worker(workerPath, {
    workerData: {
      mode,
      calendarName,
      events,
      ollamaHost,
      ollamaModel,
    },
  });

  worker.on("message", async (result) => {
    if (result.success) {
      logger.info("CalendarSkill", `Ollama (${ollamaModel}) 行事曆分析完成`);
      const header =
        mode === "upcoming"
          ? `⏰ *Mac 行事曆智能時間提示 (${calendarName})*`
          : `📅 *Mac 行事曆【${calendarName}】AI 行程分析*`;

      await bot.safeSendMessage(chatId, `${header}\n\n${result.analysis}`, {
        parse_mode: "Markdown",
      });

      // 若設定開啟語音提示且為臨近行程提醒，透過 Mac 喇叭廣播簡短提示
      if (triggerVoice && mode === "upcoming" && events.length > 0) {
        const titles = events.map((e) => e.title).join("同埋");
        const remindMins = process.env.CALENDAR_REMIND_MINS || "30";
        const voiceText = `溫馨提示，仲有${remindMins}分鐘就係行事曆行程：${titles}`;
        execFile("say", ["-v", "Sin-Ji", voiceText], () => {});
      }
    } else {
      logger.error("CalendarSkill", `Ollama 行事曆分析失敗: ${result.error}`);
      await bot.safeSendMessage(
        chatId,
        `⚠️ 行事曆 AI 分析失敗：\n${result.error}`,
      );
    }
  });

  worker.on("error", (err) => {
    logger.error("CalendarSkill", "Calendar Worker 線程異常", err);
    bot.safeSendMessage(chatId, `❌ 行事曆 AI 線程發生錯誤: ${err.message}`);
  });
}

/**
 * 執行完整查詢與 AI 分析流程 (供手動 /calendar 及每日晨早簡報呼叫)
 */
async function checkAndAnalyzeCalendar(
  bot,
  chatId,
  customCalName = null,
  hoursAhead = 24,
) {
  const calendarName = customCalName || process.env.CALENDAR_NAME || "all";
  const ollamaModel = process.env.OLLAMA_MODEL || "gemma4:12b";

  try {
    await bot.safeSendMessage(
      chatId,
      `📅 正在讀取 Mac 行事曆【${calendarName}】未來 ${hoursAhead} 小時行程...`,
    );
    const events = await fetchCalendarEvents(calendarName, hoursAhead);

    if (!events || events.length === 0) {
      return bot.safeSendMessage(
        chatId,
        `✅ Mac 行事曆【${calendarName}】未來 ${hoursAhead} 小時內沒有任何預定行程。`,
      );
    }

    await bot.safeSendMessage(
      chatId,
      `🤖 已讀取到 ${events.length} 個行程，正交由 Ollama (\`${ollamaModel}\`) 進行智能時間分析...`,
      { parse_mode: "Markdown" },
    );
    runCalendarAiWorker(bot, chatId, "summary", calendarName, events, false);
  } catch (err) {
    logger.error("CalendarSkill", "讀取 Mac 行事曆失敗", err);
    bot.safeSendMessage(
      chatId,
      `❌ 讀取 Mac 行事曆失敗：\n\`${err.message}\``,
      { parse_mode: "Markdown" },
    );
  }
}

/**
 * 背景定時巡檢器 (每 60 秒檢查一次臨近行程與每日晨早簡報)
 */
function startBackgroundScheduler(bot) {
  if (schedulerStarted) return;
  schedulerStarted = true;

  // 預設發送給第一個管理員或允許用戶
  const targetIds = (
    process.env.ADMIN_TELEGRAM_IDS ||
    process.env.ALLOWED_TELEGRAM_IDS ||
    ""
  )
    .split(",")
    .map((id) => Number(id.trim()))
    .filter((id) => !isNaN(id) && id > 0);

  if (targetIds.length === 0) {
    logger.warn(
      "CalendarSkill",
      "未設定 ADMIN_TELEGRAM_IDS 或 ALLOWED_TELEGRAM_IDS，背景行事曆自動提示未啟動。",
    );
    return;
  }

  const primaryChatId = targetIds[0];
  logger.info(
    "CalendarSkill",
    `背景行事曆智能監控已啟動 (目標 ChatID: ${primaryChatId})`,
  );

  setInterval(async () => {
    const calendarName = process.env.CALENDAR_NAME || "all";
    const remindMins = parseInt(process.env.CALENDAR_REMIND_MINS || "30", 10);
    const morningBriefTime = (process.env.CALENDAR_MORNING_BRIEF || "").trim();
    const enableVoiceAlert =
      (process.env.CALENDAR_VOICE_ALERT || "false").toLowerCase() === "true";

    // 取得香港當前日期與 HH:MM 時間
    const now = new Date();
    const hkDateStr = now.toLocaleDateString("en-CA", {
      timeZone: "Asia/Hong_Kong",
    }); // YYYY-MM-DD
    const hkTimeStr = now.toLocaleTimeString("en-GB", {
      timeZone: "Asia/Hong_Kong",
      hour: "2-digit",
      minute: "2-digit",
    }); // HH:MM

    try {
      // 1. 檢查是否到達每日晨早簡報時間
      if (
        morningBriefTime &&
        hkTimeStr === morningBriefTime &&
        lastMorningBriefDate !== hkDateStr
      ) {
        lastMorningBriefDate = hkDateStr;
        logger.info("CalendarSkill", `觸發每日晨早行事曆簡報 (${hkTimeStr})`);
        await checkAndAnalyzeCalendar(bot, primaryChatId, calendarName, 24);
      }

      // 2. 輕量級巡檢未來 2 小時行程，檢查是否有需要提前 N 分鐘提醒的項目
      const events = await fetchCalendarEvents(calendarName, 2);
      const upcomingToNotify = [];

      events.forEach((ev) => {
        if (ev.isAllDay) return; // 全天事件由晨早簡報處理，不作倒數分鐘提醒

        const uniqueKey = `${ev.id}_${hkDateStr}`;
        // 當距離開始時間介乎 1 分鐘至 remindMins 分鐘之間，且尚未提醒過
        if (
          ev.minutesUntilStart > 0 &&
          ev.minutesUntilStart <= remindMins &&
          !notifiedEvents.has(uniqueKey)
        ) {
          notifiedEvents.add(uniqueKey);
          upcomingToNotify.push(ev);
        }
      });

      if (upcomingToNotify.length > 0) {
        logger.info(
          "CalendarSkill",
          `偵測到 ${upcomingToNotify.length} 個臨近行程，交由 Ollama 生成提醒`,
        );
        runCalendarAiWorker(
          bot,
          primaryChatId,
          "upcoming",
          calendarName,
          upcomingToNotify,
          enableVoiceAlert,
        );
      }
    } catch (err) {
      // 背景靜默記錄錯誤，避免每分鐘洗版 Telegram
      logger.error("CalendarSkill", "背景巡檢行事曆時發生異常", err.message);
    }
  }, 60 * 1000);
}

module.exports = {
  name: "Mac Calendar AI",
  description: "Mac 行事曆讀取與 Ollama 智能時間提醒",
  init: (bot) => {
    // 若主程式支援 init hook 則自動啟動排程
    startBackgroundScheduler(bot);
  },
  commands: [
    {
      cmd: "calendar",
      desc: "讀取指定 Mac 行事曆行程並由 Ollama AI 分析 (用法: `/calendar` 或 `/cal 行事曆名稱`)",
      regex: /^\/(calendar|cal)(?:\s+(.+))?$/,
      handler: async (bot, msg, match) => {
        // 確保排程器在首次呼叫時亦已啟動 (雙重保險)
        startBackgroundScheduler(bot);

        const chatId = msg.chat.id;
        const customCalName = match[2] ? match[2].trim() : null;
        await checkAndAnalyzeCalendar(bot, chatId, customCalName, 24);
      },
    },
  ],
};
