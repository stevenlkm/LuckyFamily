const logger = require("../utils/logger");

let lineRichMenu = null;
try {
  lineRichMenu = require("../utils/lineRichMenu");
} catch (e) {}

let ttsSkill = null;
try {
  ttsSkill = require("./tts");
} catch (e) {}

function isLinePlatform(msg) {
  if (!msg) return false;
  if (msg.platform && String(msg.platform).toLowerCase() === "line")
    return true;
  const cid = String(msg.chat?.id || "");
  return cid.startsWith("U") || cid.startsWith("C") || cid.startsWith("R");
}

module.exports = {
  name: "Cancel Tasks",
  description: "取消進行中的互動任務並還原 LINE 預設主選單",
  commands: [
    {
      cmd: "cancel",
      desc: "取消當前所有進行中的任務與動態選單",
      regex: /^\/(cancel|stop)$/i,
      handler: async (bot, msg) => {
        const chatId = msg.chat.id;
        const lineMode = isLinePlatform(msg);

        // 1. 清除進行中的 TTS 分步輸入狀態
        if (ttsSkill && typeof ttsSkill.clearPendingLineSay === "function") {
          ttsSkill.clearPendingLineSay(chatId);
        }

        // 2. 清除通用任務註冊表
        if (typeof bot.cancelAllActiveTasks === "function") {
          bot.cancelAllActiveTasks(chatId);
        }

        // 3. 若為 LINE 平台，立即還原預設主選單
        if (
          lineMode &&
          lineRichMenu &&
          typeof lineRichMenu.restoreDefaultRichMenu === "function"
        ) {
          await lineRichMenu.restoreDefaultRichMenu(chatId);
        }

        logger.info(
          "CancelSkill",
          `用戶 [${chatId}] 執行 /CANCEL，已清除互動狀態並還原選單`,
        );
        return bot.safeSendMessage(chatId, "🛑 已取消操作並還原主選單。");
      },
    },
  ],
};
