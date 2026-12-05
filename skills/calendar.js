const { execFile, exec } = require("child_process");
const { Worker } = require("worker_threads");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("../utils/logger");

const notifiedEvents = new Set();
let lastMorningBriefDate = null;
let schedulerStarted = false;

function getCalendarExecutable() {
  const binPath = path.join(__dirname, "calendar_bin");
  const swiftPath = path.join(__dirname, "calendar.swift");

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

/**
 * 呼叫原生 Swift/EventKit 讀取指定行事曆行程 (支援背景 PM2 自動借用 Terminal TCC 授權)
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
        const errMsg = (stderr || stdout || error?.message || "").trim();

        // 若 PM2 背景進程被 macOS TCC 阻截，自動透過 osascript 轉交已授權的 Terminal 讀取
        if (
          error &&
          (errMsg.includes("Calendar access is denied") ||
            errMsg.includes("Mach error 4099"))
        ) {
          const tmpJson = path.join(os.tmpdir(), `cal_${Date.now()}.json`);
          const fullCmd = `"${execInfo.cmd}" ${spawnArgs.map((a) => `"${a}"`).join(" ")} > "${tmpJson}" 2>&1`;
          const osaCmd = `osascript -e 'tell application "Terminal" to do script "${fullCmd.replace(/"/g, '\\"')}; exit"'`;

          exec(osaCmd, (osaErr) => {
            if (osaErr) return reject(new Error(errMsg));

            let waited = 0;
            const timer = setInterval(() => {
              waited += 500;
              if (fs.existsSync(tmpJson)) {
                const raw = fs.readFileSync(tmpJson, "utf8").trim();
                if (raw.startsWith("[")) {
                  clearInterval(timer);
                  try {
                    fs.unlinkSync(tmpJson);
                  } catch (e) {}
                  try {
                    return resolve(JSON.parse(raw));
                  } catch (e) {
                    return reject(
                      new Error(`解析行事曆 JSON 失敗: ${e.message}`),
                    );
                  }
                }
              }
              if (waited >= 10000) {
                clearInterval(timer);
                try {
                  if (fs.existsSync(tmpJson)) fs.unlinkSync(tmpJson);
                } catch (e) {}
                reject(new Error(errMsg));
              }
            }, 500);
          });
          return;
        }

        if (error) {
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

function startBackgroundScheduler(bot) {
  if (schedulerStarted) return;
  schedulerStarted = true;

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

    const now = new Date();
    const hkDateStr = now.toLocaleDateString("en-CA", {
      timeZone: "Asia/Hong_Kong",
    });
    const hkTimeStr = now.toLocaleTimeString("en-GB", {
      timeZone: "Asia/Hong_Kong",
      hour: "2-digit",
      minute: "2-digit",
    });

    try {
      if (
        morningBriefTime &&
        hkTimeStr === morningBriefTime &&
        lastMorningBriefDate !== hkDateStr
      ) {
        lastMorningBriefDate = hkDateStr;
        logger.info("CalendarSkill", `觸發每日晨早行事曆簡報 (${hkTimeStr})`);
        await checkAndAnalyzeCalendar(bot, primaryChatId, calendarName, 24);
      }

      const events = await fetchCalendarEvents(calendarName, 2);
      const upcomingToNotify = [];

      events.forEach((ev) => {
        if (ev.isAllDay) return;

        const uniqueKey = `${ev.id}_${hkDateStr}`;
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
      logger.error("CalendarSkill", "背景巡檢行事曆時發生異常", err.message);
    }
  }, 60 * 1000);
}

module.exports = {
  name: "Mac Calendar AI",
  description: "Mac 行事曆讀取與 Ollama 智能時間提醒",
  init: (bot) => {
    startBackgroundScheduler(bot);
  },
  commands: [
    {
      cmd: "calendar",
      desc: "讀取指定 Mac 行事曆行程並由 Ollama AI 分析 (用法: `/calendar` 或 `/cal 行事曆名稱`)",
      regex: /^\/(calendar|cal)(?:\s+(.+))?$/,
      handler: async (bot, msg, match) => {
        startBackgroundScheduler(bot);

        const chatId = msg.chat.id;
        const customCalName = match[2] ? match[2].trim() : null;
        await checkAndAnalyzeCalendar(bot, chatId, customCalName, 24);
      },
    },
  ],
};
