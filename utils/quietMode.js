const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const logger = require("./logger");
const redisClient = require("./redisClient");

const REDIS_MUTE_KEY = "luckyfamily:quiet_mode:manual_mute";
const MUTE_STATE_FILE = path.join(__dirname, "..", ".mute_state");

let manualMuted = false;

// 啟動時先同步讀取本地暫存檔作為即時初始狀態
try {
  if (fs.existsSync(MUTE_STATE_FILE)) {
    const raw = fs.readFileSync(MUTE_STATE_FILE, "utf8").trim();
    manualMuted = raw === "1" || raw.toLowerCase() === "true";
  }
} catch (e) {}

function writeLocalMuteFile(muted) {
  try {
    fs.writeFileSync(MUTE_STATE_FILE, muted ? "1" : "0", "utf8");
  } catch (err) {
    logger.warn("QuietMode", `寫入本地靜音狀態檔失敗: ${err.message}`);
  }
}

async function initQuietMode() {
  try {
    const val = await redisClient.get(REDIS_MUTE_KEY);
    if (val === "1" || val === "0") {
      manualMuted = val === "1";
      writeLocalMuteFile(manualMuted);
      logger.info(
        "QuietMode",
        `已從 Redis 載入手動靜音狀態: ${manualMuted ? "靜音中" : "正常"}`,
      );
    }
  } catch (err) {
    logger.warn(
      "QuietMode",
      `Redis 初始化靜音狀態失敗，沿用本地狀態 (${manualMuted}): ${err.message}`,
    );
  }
  return manualMuted;
}

function runOsascript(command) {
  return new Promise((resolve) => {
    exec(command, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || "").trim();
        logger.warn("QuietMode", `macOS 音量控制指令執行失敗: ${msg}`);
        return resolve({ ok: false, error: msg });
      }
      resolve({ ok: true, error: null });
    });
  });
}

async function setManualMute(muted) {
  manualMuted = Boolean(muted);
  writeLocalMuteFile(manualMuted);

  try {
    await redisClient.set(REDIS_MUTE_KEY, manualMuted ? "1" : "0", 0);
  } catch (err) {
    logger.warn(
      "QuietMode",
      `寫入 Redis 靜音狀態失敗（已保存至 .mute_state）: ${err.message}`,
    );
  }

  const osaCmd = manualMuted
    ? 'osascript -e "set volume output muted true"'
    : 'osascript -e "set volume output muted false" && osascript -e "set volume output volume 100"';

  const osaRes = await runOsascript(osaCmd);
  logger.info(
    "QuietMode",
    manualMuted
      ? "🔇 已啟用手動靜音模式 (Mac Studio 輸出已靜音)"
      : "🔊 已解除手動靜音模式 (Mac Studio 本機音量已設為 100%)",
  );
  return { manualMuted, macOsOk: osaRes.ok, macOsError: osaRes.error };
}

function parseTimeToMinutes(hhmm, fallback) {
  const raw = String(hhmm || "").trim();
  const target = raw || fallback;
  if (/^(off|none|false|disabled)$/i.test(target)) return null;
  const match = target.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return parseTimeToMinutes(fallback, "00:15");
  const h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    return parseTimeToMinutes(fallback, "00:15");
  }
  return h * 60 + m;
}

function getQuietHoursConfig() {
  const startStr = (process.env.QUIET_HOURS_START || "00:15").trim();
  const endStr = (process.env.QUIET_HOURS_END || "06:00").trim();
  return {
    startStr,
    endStr,
    startMins: parseTimeToMinutes(startStr, "00:15"),
    endMins: parseTimeToMinutes(endStr, "06:00"),
  };
}

function isInQuietHours(now = new Date()) {
  const { startMins, endMins } = getQuietHoursConfig();
  if (startMins === null || endMins === null || startMins === endMins) {
    return false;
  }
  const curMins = now.getHours() * 60 + now.getMinutes();
  if (startMins < endMins) {
    return curMins >= startMins && curMins < endMins;
  }
  return curMins >= startMins || curMins < endMins;
}

function isManualMuted() {
  return manualMuted;
}

function isQuietActive(now = new Date()) {
  return manualMuted || isInQuietHours(now);
}

function getQuietStatus(now = new Date()) {
  const { startStr, endStr } = getQuietHoursConfig();
  const inQuietHours = isInQuietHours(now);
  const active = manualMuted || inQuietHours;
  const reasons = [];
  if (manualMuted) reasons.push("手動靜音 (/mute)");
  if (inQuietHours) reasons.push(`每日勿擾時段 (${startStr}-${endStr})`);
  return {
    active,
    manualMuted,
    inQuietHours,
    start: startStr,
    end: endStr,
    reason: reasons.join(" + ") || "正常",
  };
}

module.exports = {
  initQuietMode,
  setManualMute,
  isManualMuted,
  isInQuietHours,
  isQuietActive,
  getQuietStatus,
};
