const { exec } = require("child_process");
const quietMode = require("../utils/quietMode");
const wakewordSkill = require("./wakeword");

const adminIds = (process.env.ADMIN_TELEGRAM_IDS || "")
  .split(",")
  .map((id) => Number(id.trim()))
  .filter((id) => !isNaN(id) && id > 0);

module.exports = {
  name: "System",
  description: "系統監控與 Shell 指令",
  commands: [
    {
      cmd: "ping",
      desc: "測試 Bot 連線狀態",
      handler: (bot, msg) => {
        bot.sendMessage(msg.chat.id, "🏓 Pong! Mac Studio 連線正常。");
      },
    },
    {
      cmd: "status",
      desc: "檢查 Mac Studio 運作狀態",
      handler: (bot, msg) => {
        exec("uptime", (error, stdout) => {
          if (error) {
            return bot.sendMessage(
              msg.chat.id,
              `❌ 取得狀態失敗: ${error.message}`,
            );
          }
          bot.sendMessage(
            msg.chat.id,
            `📊 *Mac Studio 運作狀態:* \n\`${stdout.trim()}\``,
            { parse_mode: "Markdown" },
          );
        });
      },
    },
    {
      cmd: "cmd <指令>",
      desc: "執行系統 Shell 指令 (僅限管理員)",
      regex: /\/cmd (.+)/,
      handler: (bot, msg, match) => {
        const userId = msg.from ? msg.from.id : null;

        // 檢查管理員權限
        if (adminIds.length > 0 && !adminIds.includes(userId)) {
          return bot.sendMessage(
            msg.chat.id,
            "⛔ 權限不足：`/cmd` 指令僅限系統管理員執行。",
            { parse_mode: "Markdown" },
          );
        }

        const command = match[1];
        bot.sendMessage(msg.chat.id, `⏳ 正在執行: \`${command}\`...`, {
          parse_mode: "Markdown",
        });

        const childProc = exec(
          command,
          { timeout: 15000 },
          (error, stdout, stderr) => {
            bot.unregisterActiveTask(msg.chat.id, "cmd");
            if (error) {
              return bot.sendMessage(
                msg.chat.id,
                `❌ *執行失敗:*\n\`\`\`\n${error.message}\n\`\`\``,
                { parse_mode: "Markdown" },
              );
            }
            const output = stdout || stderr || "指令執行完畢，無輸出。";
            bot.sendMessage(
              msg.chat.id,
              `✅ *執行結果:*\n\`\`\`\n${output.trim()}\n\`\`\``,
              { parse_mode: "Markdown" },
            );
          },
        );

        // 註冊至全局 Task Manager
        bot.registerActiveTask(msg.chat.id, "cmd", () => {
          childProc.kill();
          bot.sendMessage(msg.chat.id, "🛑 Shell 指令執行已被用戶中斷。");
        });
      },
    },
    {
      cmd: "mute",
      desc: "開啟手動靜音模式（本機靜音並暫停喚醒詞與喇叭播報）",
      regex: /^\/mute$/i,
      handler: async (bot, msg) => {
        const res = await quietMode.setManualMute(true);
        wakewordSkill.pauseForMute();
        const st = quietMode.getQuietStatus();
        const extraWarn = res.macOsOk
          ? ""
          : `\n⚠️ macOS 系統靜音指令失敗: ${res.macOsError}`;
        const send = bot.safeSendMessage
          ? bot.safeSendMessage.bind(bot)
          : bot.sendMessage.bind(bot);
        await send(
          msg.chat.id,
          `🔇 *已啟用手動靜音模式*\n• Mac Studio 輸出：已靜音\n• 語音喚醒與現場喇叭播報：已暫停\n• 每日預設勿擾時段：\`${st.start} - ${st.end}\`${extraWarn}`,
          { parse_mode: "Markdown" },
        );
      },
    },
    {
      cmd: "unmute",
      desc: "解除靜音模式（本機音量設為 100% 並恢復喚醒詞監聽）",
      regex: /^\/unmute$/i,
      handler: async (bot, msg) => {
        const res = await quietMode.setManualMute(false);
        wakewordSkill.resumeFromUnmute();
        const st = quietMode.getQuietStatus();
        const quietNote = st.inQuietHours
          ? `\n⏰ 提醒：目前仍處於每日預設勿擾時段 (\`${st.start} - ${st.end}\`)，喚醒詞與主動播報將繼續暫停至時段結束。`
          : "";
        const extraWarn = res.macOsOk
          ? ""
          : `\n⚠️ macOS 系統音量設定指令失敗: ${res.macOsError}`;
        const send = bot.safeSendMessage
          ? bot.safeSendMessage.bind(bot)
          : bot.sendMessage.bind(bot);
        await send(
          msg.chat.id,
          `🔊 *已解除手動靜音模式*\n• Mac Studio 本機音量：已設為 100%\n• 背景喚醒詞監聽：已恢復${quietNote}${extraWarn}`,
          { parse_mode: "Markdown" },
        );
      },
    },
  ],
};
