const { spawn, execFile, execFileSync, exec } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("../utils/logger");
const quietMode = require("../utils/quietMode");
const recordSkill = require("./record");
const cctvSkill = require("./cctv");

let wakeProc = null;
let isEnabled = false;
let isCapturingCommand = false;
let isSpeakingReply = false;
let capturingLockSince = 0;
let speakingLockSince = 0;
let lastTriggerTime = 0;
let lastHeartbeatAt = 0;
let heartbeatWatchdogTimer = null;
let processRotateTimer = null;
let stateWatchdogTimer = null;
let lastFillerIndex = -1;
let globalBotRef = null;
let lastHeardSnippet = "(尚未收到聲音)";
let activeMicDevice = "偵測中...";
let latestMicPeak = "0.0000";
let lastHeardStage = "PARTIAL";
let pendingWakeCommand = "";

const WAKE_ACK_PHRASES = ["喺度", "講啦", "聽緊"];

const NATURAL_FILLER_REPLIES = [
  "收到，我一陣覆你",
  "明白晒，等我諗一諗先",
  "好呀，我幫你睇睇，轉頭覆你",
  "收到你，等我處理下先",
  "無問題，我即刻幫你查下",
  "聽清楚晒，陣間話你知",
  "好嘅，畀少少時間我整理下",
  "收到，我而家幫你跟進",
  "明白，睇完即刻覆你",
  "收到晒，等我分析下先",
  "好，我記低咗，即刻幫你搞掂",
  "明白晒，我查清楚就話你知",
];

function isVoiceReplyEnabled() {
  return (
    (process.env.WAKEWORD_VOICE_REPLY || "true").trim().toLowerCase() !==
    "false"
  );
}

function isFollowUpEnabled() {
  return (
    (process.env.WAKEWORD_FOLLOWUP_ENABLED || "true").trim().toLowerCase() !==
    "false"
  );
}

function getFollowUpTimeout() {
  const parsed = parseFloat(process.env.WAKEWORD_FOLLOWUP_TIMEOUT || "5.0");
  return String(Number.isFinite(parsed) && parsed > 0 ? parsed : 5.0);
}

function getFollowUpMaxTurns() {
  const parsed = parseInt(process.env.WAKEWORD_FOLLOWUP_MAX_TURNS || "5", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

function isCctvVisualEnabled() {
  return (
    (process.env.WAKEWORD_CCTV_ENABLED || "true").trim().toLowerCase() !==
    "false"
  );
}

function getCctvStreamKeys() {
  const raw = (
    process.env.WAKEWORD_CCTV_STREAMS ||
    process.env.WAKEWORD_CCTV_STREAM ||
    "stream2,stream7"
  ).trim();
  const keys = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return keys.length > 0 ? keys : ["stream2", "stream7"];
}

function getHwBufferMs() {
  const parsed = parseInt(process.env.WAKEWORD_HW_BUFFER_MS || "80", 10);
  return Number.isFinite(parsed) && parsed >= 20 ? parsed : 80;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickRandomFiller() {
  let idx = Math.floor(Math.random() * NATURAL_FILLER_REPLIES.length);
  if (NATURAL_FILLER_REPLIES.length > 1 && idx === lastFillerIndex) {
    idx = (idx + 1 + Math.floor(Math.random() * (NATURAL_FILLER_REPLIES.length - 1))) % NATURAL_FILLER_REPLIES.length;
  }
  lastFillerIndex = idx;
  return NATURAL_FILLER_REPLIES[idx];
}

function setCapturingLock(locked) {
  isCapturingCommand = locked;
  capturingLockSince = locked ? Date.now() : 0;
}

function setSpeakingLock(locked) {
  isSpeakingReply = locked;
  speakingLockSince = locked ? Date.now() : 0;
}

function getLockBlockReason() {
  if (!isEnabled) return "isEnabled=false";
  if (isCapturingCommand) return "isCapturingCommand=true";
  if (isSpeakingReply) return "isSpeakingReply=true";
  return "";
}

function speakLocal(text, timeoutMs = null) {
  if (quietMode.isQuietActive()) {
    logger.info("WakeWordSkill", "[QUIET_MODE] 靜音模式/時段中，已跳過本機語音回覆");
    return Promise.resolve();
  }
  const cleanText = String(text || "").trim();
  if (!cleanText) return Promise.resolve();

  const maxWaitMs =
    timeoutMs ||
    Math.max(
      3000,
      parseInt(process.env.WAKEWORD_SAY_TIMEOUT_MS || "15000", 10) || 15000,
    );

  const hasChinese = /[\u4e00-\u9fff]/.test(cleanText);
  const voice = hasChinese ? "Sin-Ji" : "Samantha";
  const rate = hasChinese
    ? process.env.TTS_ZH_RATE
      ? parseInt(process.env.TTS_ZH_RATE, 10)
      : null
    : parseInt(process.env.TTS_EN_RATE || "145", 10);

  const args = ["-v", voice];
  if (rate && !isNaN(rate) && rate > 0) {
    args.push("-r", String(rate));
  }
  args.push(cleanText);

  return new Promise((resolve) => {
    let settled = false;
    let child = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve();
    };

    const hardTimer = setTimeout(() => {
      if (settled) return;
      logger.warn(
        "WakeWordSkill",
        `⚠️ 本機語音播放 (say) 超過 ${maxWaitMs}ms 未結束，強制 SIGKILL 釋放鎖`,
      );
      try {
        if (child) child.kill("SIGKILL");
      } catch (e) {}
      finish();
    }, maxWaitMs);

    child = execFile(
      "say",
      args,
      { timeout: maxWaitMs, killSignal: "SIGKILL" },
      (err) => {
        if (err && !settled) {
          logger.warn("WakeWordSkill", `本機語音播放失敗: ${err.message}`);
        }
        finish();
      },
    );
  });
}

function extractSpokenReply(analysisText) {
  let text = String(analysisText || "").trim();
  if (!text) return "";

  // 防呆解析 1：若模型仍輸出「建議回應/下一步行動」，優先截取該區塊
  const suggestMatch = text.match(
    /(?:💡\s*)?\*{0,2}(?:建議回應(?:\/下一步行動)?|建議回覆)\*{0,2}[：:]\s*([\s\S]*)$/i,
  );
  if (suggestMatch && suggestMatch[1] && suggestMatch[1].trim()) {
    text = suggestMatch[1].trim();
  }

  // 防呆解析 2：若包含 1. xxx / 2. xxx 清單，只截取第 1 個建議並去除引號與前綴
  const firstOptionMatch = text.match(
    /(?:^|\n)\s*1[\.、\)]\s*([\s\S]+?)(?=\n\s*2[\.、\)]|\n\s*$|$)/,
  );
  if (firstOptionMatch && firstOptionMatch[1]) {
    let firstOpt = firstOptionMatch[1].trim();
    const quotedMatch = firstOpt.match(/[「"“]([^」"”]{2,})[」"”]/);
    if (quotedMatch && quotedMatch[1]) {
      firstOpt = quotedMatch[1].trim();
    } else {
      firstOpt = firstOpt.replace(/^[^：:\n]{1,12}[：:]\s*/, "").trim();
    }
    if (firstOpt) {
      text = firstOpt;
    }
  }

  // 移除殘留報告標題、Markdown 標記與 Emoji
  text = text
    .replace(/🗣️\s*\*{0,2}對話總結[^：\n]*[：:]\*{0,2}\s*/g, "")
    .replace(/💡\s*\*{0,2}建議回應\/?下一步行動[^：\n]*[：:]\*{0,2}\s*/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>~|「」]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, "")
    .replace(/\r?\n+/g, "。")
    .replace(/\s{2,}/g, " ")
    .replace(/。+/g, "。")
    .trim();

  const maxChars = 220;
  if (text.length > maxChars) {
    const sliced = text.slice(0, maxChars);
    const lastPunct = Math.max(
      sliced.lastIndexOf("。"),
      sliced.lastIndexOf("！"),
      sliced.lastIndexOf("？"),
      sliced.lastIndexOf(". "),
    );
    text = lastPunct > 60 ? sliced.slice(0, lastPunct + 1) : `${sliced}...`;
  }
  return text;
}

const LUCKY_VARIANTS = [
  "lucky",
  "locky",
  "loki",
  "looky",
  "laki",
  "la ki",
  "la key",
  "樂奇",
  "拉奇",
  "六奇",
  "勒奇",
  "落奇",
  "樂其",
  "拉其",
  "六其",
  "阿奇",
];

const AI_VARIANTS = [
  "a.i.",
  "a.i",
  "a i",
  "ai",
  "a.1.",
  "a.1",
  "a 1",
  "a1",
  "eye",
  "ay",
  "ei",
  "愛",
  "哀",
  "唉",
  "哎",
  "挨",
  "艾",
];

function isRequireAIEnabled() {
  return true;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isASCIIWord(str) {
  return /^[a-z0-9\s.]+$/i.test(str);
}

function buildPartPattern(part, boundaryStart, boundaryEnd) {
  const escaped = escapeRegExp(part);
  const prefix = boundaryStart && isASCIIWord(part) ? "(?<![a-z0-9])" : "";
  const suffix = boundaryEnd && isASCIIWord(part) ? "(?![a-z0-9])" : "";
  return `${prefix}${escaped}${suffix}`;
}

function buildWakeRegexes(phrase = "lucky ai") {
  const extra = (process.env.WAKEWORD_EXTRA_VARIANTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => Boolean(s) && s !== "lucky");

  const luckyGroup = [...LUCKY_VARIANTS]
    .sort((a, b) => b.length - a.length)
    .map((p) => buildPartPattern(p, true, false))
    .join("|");
  const aiGroup = [...AI_VARIANTS]
    .sort((a, b) => b.length - a.length)
    .map((p) => buildPartPattern(p, false, true))
    .join("|");

  const regexes = [
    /\blucky\s*(?:a\s*\.?\s*i\.?|a\.?1\.?)\b/i,
    new RegExp(`(?:${luckyGroup})[\\s\\p{P}]*(?:${aiGroup})`, "iu"),
  ];

  const customList = [...extra];
  const normPhrase = String(phrase || "").trim().toLowerCase();
  if (normPhrase && normPhrase !== "lucky ai" && normPhrase !== "lucky") {
    customList.push(normPhrase);
  }
  for (const custom of customList.sort((a, b) => b.length - a.length)) {
    regexes.push(new RegExp(buildPartPattern(custom, true, true), "iu"));
  }

  return regexes;
}

function extractWakeCommand(text, phrase = "lucky ai") {
  const raw = String(text || "");
  if (!raw.trim()) return { matched: false, command: "" };

  const regexes = buildWakeRegexes(phrase);
  for (const regex of regexes) {
    const match = regex.exec(raw);
    if (match) {
      const after = raw.slice(match.index + match[0].length);
      const command = after.replace(/^[\s\p{P}]+/u, "").trim();
      return { matched: true, command };
    }
  }
  return { matched: false, command: "" };
}

function matchesWakeWord(text, phrase) {
  return extractWakeCommand(text, phrase).matched;
}

function getSwiftExecutable(binName, swiftName) {
  const binPath = path.join(__dirname, binName);
  const swiftPath = path.join(__dirname, swiftName);

  if (fs.existsSync(swiftPath)) {
    const needCompile =
      !fs.existsSync(binPath) ||
      fs.statSync(swiftPath).mtimeMs > fs.statSync(binPath).mtimeMs;
    if (needCompile) {
      try {
        logger.info("WakeWordSkill", `🔨 正在自動編譯 ${swiftName} -> ${binName}...`);
        execFileSync("swiftc", [swiftPath, "-o", binPath], {
          stdio: "pipe",
          timeout: 45000,
        });
      } catch (err) {
        logger.warn(
          "WakeWordSkill",
          `自動編譯 ${swiftName} 失敗，改用現有執行檔或 swift 直譯: ${err.message}`,
        );
      }
    }
  }

  if (fs.existsSync(binPath)) {
    return { cmd: binPath, args: [] };
  }
  return { cmd: "swift", args: [swiftPath] };
}

function getWakeWordExecutable() {
  return getSwiftExecutable("wakeword_bin", "wakeword.swift");
}

function getRecordExecutable() {
  return getSwiftExecutable("record_bin", "record.swift");
}

function getAllowedTelegramIds() {
  return (process.env.ALLOWED_TELEGRAM_IDS || "")
    .split(",")
    .map((id) => Number(id.trim()))
    .filter((id) => !isNaN(id) && id > 0);
}

function clearHeartbeatWatchdog() {
  if (heartbeatWatchdogTimer) {
    clearInterval(heartbeatWatchdogTimer);
    heartbeatWatchdogTimer = null;
  }
}

function clearProcessRotateTimer() {
  if (processRotateTimer) {
    clearTimeout(processRotateTimer);
    processRotateTimer = null;
  }
}

function clearStateLockWatchdog() {
  if (stateWatchdogTimer) {
    clearInterval(stateWatchdogTimer);
    stateWatchdogTimer = null;
  }
}

function resetStuckStateLocks(source = "WATCHDOG") {
  const lockTimeoutMs = Math.max(
    15000,
    parseInt(process.env.WAKEWORD_STATE_LOCK_TIMEOUT_MS || "60000", 10) ||
      60000,
  );
  const now = Date.now();
  const stuckCapturing =
    isCapturingCommand &&
    capturingLockSince > 0 &&
    now - capturingLockSince > lockTimeoutMs;
  const stuckSpeaking =
    isSpeakingReply &&
    speakingLockSince > 0 &&
    now - speakingLockSince > lockTimeoutMs;

  if (!stuckCapturing && !stuckSpeaking) return false;

  const reasons = [];
  if (stuckCapturing) {
    reasons.push(
      `isCapturingCommand=true (${Math.round((now - capturingLockSince) / 1000)}s)`,
    );
  }
  if (stuckSpeaking) {
    reasons.push(
      `isSpeakingReply=true (${Math.round((now - speakingLockSince) / 1000)}s)`,
    );
  }

  logger.warn(
    "WakeWordSkill",
    `⚠️ [STATE_RESET][${source}] 狀態鎖定超過 ${Math.round(lockTimeoutMs / 1000)}s 未釋放 (${reasons.join(", ")})，強制重置所有狀態旗標並重建監聽進程`,
  );
  setCapturingLock(false);
  setSpeakingLock(false);
  pendingWakeCommand = "";
  stopWakeWordListener(true);
  if (isEnabled) {
    setTimeout(startWakeWordListener, 150);
  }
  return true;
}

function startStateLockWatchdog() {
  clearStateLockWatchdog();
  stateWatchdogTimer = setInterval(() => {
    if (!isEnabled || quietMode.isManualMuted()) return;
    if (resetStuckStateLocks("WATCHDOG_10S")) return;

    if (
      !isCapturingCommand &&
      !isSpeakingReply &&
      !wakeProc &&
      !(
        typeof recordSkill.isRecordingActive === "function" &&
        recordSkill.isRecordingActive()
      )
    ) {
      logger.warn(
        "WakeWordSkill",
        "🔄 [STATE_RESET][WATCHDOG_10S] 偵測到待機狀態下監聽進程缺失，自動重建 wakeword_bin...",
      );
      startWakeWordListener();
    }
  }, 10000);
}

function killWakeProc(proc) {
  if (!proc) return;
  try {
    if (proc.pid) {
      process.kill(-proc.pid, "SIGKILL");
    }
  } catch (e) {
    try {
      proc.kill("SIGKILL");
    } catch (e2) {}
  }
}

function stopWakeWordListener(cleanupOrphans = false) {
  clearHeartbeatWatchdog();
  clearProcessRotateTimer();
  if (wakeProc) {
    const proc = wakeProc;
    wakeProc = null;
    killWakeProc(proc);
  }
  if (cleanupOrphans) {
    exec("pkill -f wakeword_bin", () => {});
  }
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

      const wakeMatch =
        lastHeardSnippet !== "(尚未收到聲音)"
          ? extractWakeCommand(lastHeardSnippet, phrase)
          : { matched: false, command: "" };
      const detectedByJs = !content.includes("WAKE_DETECTED") && wakeMatch.matched;

      if (content.includes("WAKE_DETECTED") || detectedByJs) {
        clearInterval(pollTimer);
        try {
          fs.unlinkSync(signalFile);
        } catch (e) {}

        const cmdLine = lines.find((l) => l.startsWith("WAKE_COMMAND:"));
        const extractedCmd = cmdLine
          ? cmdLine.replace("WAKE_COMMAND:", "").trim()
          : wakeMatch.command;

        if (quietMode.isQuietActive()) {
          logger.info(
            "WakeWordSkill",
            "[QUIET_MODE] 靜音模式/時段中，已忽略喚醒詞",
          );
          return;
        }
        const blockReason = getLockBlockReason();
        if (blockReason) {
          logger.info(
            "WakeWordSkill",
            `[DEBUG] 忽略喚醒詞，原因: ${blockReason}`,
          );
          return;
        }
        const cooldownMs = parseInt(
          process.env.WAKEWORD_COOLDOWN_MS || "5000",
          10,
        );
        const now = Date.now();
        if (now - lastTriggerTime >= cooldownMs) {
          lastTriggerTime = now;
          logger.info(
            "WakeWordSkill",
            `⚡ [Terminal模式] 偵測到喚醒詞！識別內容: ${lastHeardSnippet}`,
          );
          stopWakeWordListener();
          handleWakeWordTriggered(extractedCmd);
        } else {
          logger.info(
            "WakeWordSkill",
            `[DEBUG] 忽略喚醒詞，原因: cooldown (${now - lastTriggerTime}ms < ${cooldownMs}ms)`,
          );
        }
      }
    }
  }, 500);
}

function startWakeWordListener() {
  if (
    !isEnabled ||
    quietMode.isManualMuted() ||
    isCapturingCommand ||
    isSpeakingReply ||
    wakeProc
  ) {
    return;
  }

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
  lastHeartbeatAt = Date.now();
  const useCaffeinate = process.platform === "darwin";
  const spawnCmd = useCaffeinate ? "caffeinate" : execInfo.cmd;
  const finalArgs = useCaffeinate
    ? ["-i", "-s", "-m", execInfo.cmd, ...spawnArgs]
    : spawnArgs;
  const proc = spawn(spawnCmd, finalArgs, { detached: true });
  wakeProc = proc;

  clearHeartbeatWatchdog();
  clearProcessRotateTimer();

  const watchdogMs = Math.max(
    15000,
    parseInt(process.env.WAKEWORD_WATCHDOG_MS || "25000", 10) || 25000,
  );
  heartbeatWatchdogTimer = setInterval(() => {
    if (!isEnabled || isCapturingCommand || isSpeakingReply || wakeProc !== proc)
      return;
    if (Date.now() - lastHeartbeatAt > watchdogMs) {
      logger.warn(
        "WakeWordSkill",
        `⚠️ [WATCHDOG_RESPAWN] 喚醒監聽進程超過 ${watchdogMs}ms 無 stdout 輸出，強制 kill 重啟 wakeword_bin...`,
      );
      stopWakeWordListener();
      setTimeout(startWakeWordListener, 50);
    }
  }, 5000);

  const rotateMs = Math.max(
    30000,
    parseInt(process.env.WAKEWORD_PROCESS_ROTATE_MS || "120000", 10) || 120000,
  );
  processRotateTimer = setTimeout(() => {
    if (resetStuckStateLocks("PROCESS_ROTATE")) return;
    if (!isEnabled || isCapturingCommand || isSpeakingReply || wakeProc !== proc)
      return;
    logger.info(
      "WakeWordSkill",
      `🔄 定期進程輪替 (Idle 待機滿 ${Math.round(rotateMs / 1000)}s)，無縫重建全新 wakeword_bin 進程...`,
    );
    stopWakeWordListener();
    setTimeout(startWakeWordListener, 30);
  }, rotateMs);

  proc.stdout.on("data", (data) => {
    if (wakeProc !== proc) return;
    lastHeartbeatAt = Date.now();
    const lines = data.toString().trim().split(/\r?\n/);
    for (const line of lines) {
      if (line === "HEARTBEAT" || line.startsWith("HEARTBEAT:")) {
        continue;
      } else if (line === "WATCHDOG_RESTART") {
        logger.warn(
          "WakeWordSkill",
          "🔄 Swift 音訊流看門狗偵測到麥克風無輸出，已自動重建音訊管線",
        );
      } else if (line.startsWith("MIC_DEVICE:")) {
        activeMicDevice = line.replace("MIC_DEVICE:", "").trim();
        logger.info(
          "WakeWordSkill",
          `🎤 當前使用咪高風裝置: [${activeMicDevice}]`,
        );
      } else if (line.startsWith("PEAK:")) {
        latestMicPeak = line.replace("PEAK:", "").trim();
      } else if (line.startsWith("RECOGNITION_MODE:")) {
        const mode = line.replace("RECOGNITION_MODE:", "").trim();
        logger.info("WakeWordSkill", `🧠 語音辨識引擎模式: ${mode}`);
      } else if (line.includes("LISTENING_STARTED")) {
        logger.info(
          "WakeWordSkill",
          `🟢 已進入全天候「${phrase}」語音待命狀態`,
        );
      } else if (line.startsWith("HEARD_STAGE:")) {
        lastHeardStage = line.replace("HEARD_STAGE:", "").trim() || "PARTIAL";
      } else if (line.startsWith("WAKE_COMMAND:")) {
        pendingWakeCommand = line.replace("WAKE_COMMAND:", "").trim();
      } else if (line.startsWith("HEARD:")) {
        lastHeardSnippet = line.replace("HEARD:", "").trim();
        logger.info(
          "WakeWordSkill",
          `🗣️ 實時聽寫 [${lastHeardStage}]: "${lastHeardSnippet}"`,
        );
        const wakeMatch = extractWakeCommand(lastHeardSnippet, phrase);
        if (wakeMatch.matched) {
          if (quietMode.isQuietActive()) {
            logger.info(
              "WakeWordSkill",
              "[QUIET_MODE] 靜音模式/時段中，已忽略喚醒詞",
            );
            continue;
          }
          const blockReason = getLockBlockReason();
          if (blockReason) {
            logger.info(
              "WakeWordSkill",
              `[DEBUG] 忽略喚醒詞，原因: ${blockReason}`,
            );
            continue;
          }
          const cooldownMs = parseInt(
            process.env.WAKEWORD_COOLDOWN_MS || "5000",
            10,
          );
          const now = Date.now();
          if (now - lastTriggerTime >= cooldownMs) {
            lastTriggerTime = now;
            logger.info(
              "WakeWordSkill",
              `⚡ [JS即時容錯] 偵測到喚醒詞呼叫！識別內容: "${lastHeardSnippet}"`,
            );
            pendingWakeCommand = "";
            stopWakeWordListener();
            handleWakeWordTriggered(wakeMatch.command);
            return;
          } else {
            logger.info(
              "WakeWordSkill",
              `[DEBUG] 忽略喚醒詞，原因: cooldown (${now - lastTriggerTime}ms < ${cooldownMs}ms)`,
            );
          }
        }
      } else if (line.includes("WAKE_DETECTED")) {
        if (quietMode.isQuietActive()) {
          logger.info(
            "WakeWordSkill",
            "[QUIET_MODE] 靜音模式/時段中，已忽略喚醒詞",
          );
          return;
        }
        const blockReason = getLockBlockReason();
        if (blockReason) {
          logger.info(
            "WakeWordSkill",
            `[DEBUG] 忽略喚醒詞，原因: ${blockReason}`,
          );
          return;
        }
        const cooldownMs = parseInt(
          process.env.WAKEWORD_COOLDOWN_MS || "5000",
          10,
        );
        const now = Date.now();
        if (now - lastTriggerTime < cooldownMs) {
          logger.info(
            "WakeWordSkill",
            `[DEBUG] 忽略喚醒詞，原因: cooldown (${now - lastTriggerTime}ms < ${cooldownMs}ms)`,
          );
          return;
        }
        lastTriggerTime = now;

        const rawWakeText = line.replace(/^.*WAKE_DETECTED:/, "").trim();
        const wakeCmd =
          pendingWakeCommand || extractWakeCommand(rawWakeText, phrase).command;
        pendingWakeCommand = "";

        logger.info("WakeWordSkill", `⚡ 偵測到喚醒詞呼叫！原始辨識: ${line}`);
        stopWakeWordListener();
        handleWakeWordTriggered(wakeCmd);
        return;
      }
    }
  });

  proc.stderr.on("data", (data) => {
    if (wakeProc !== proc) return;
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

  proc.on("close", () => {
    if (wakeProc !== proc) return;
    clearHeartbeatWatchdog();
    clearProcessRotateTimer();
    wakeProc = null;
    if (isEnabled && !isCapturingCommand && !isSpeakingReply) {
      if (tccDenied) {
        startWakeWordViaTerminalFallback(phrase, execInfo);
      } else {
        setTimeout(startWakeWordListener, 300);
      }
    }
  });
}

function playSoundNonBlocking(candidates) {
  for (const filePath of candidates) {
    if (filePath && fs.existsSync(filePath)) {
      execFile(
        "afplay",
        [filePath],
        { timeout: 4000, killSignal: "SIGKILL" },
        () => {},
      );
      return true;
    }
  }
  return false;
}

function resolveWakeSoundCandidates() {
  const candidates = [];
  const envSound = (process.env.WAKEWORD_SOUND_FILE || "").trim();
  if (envSound) {
    const resolvedEnv = path.isAbsolute(envSound)
      ? envSound
      : path.resolve(__dirname, "..", envSound);
    candidates.push(resolvedEnv);
  }

  const soundsDir = path.join(__dirname, "..", "assets", "sounds");
  const primaryWakeSound = path.join(soundsDir, "icq-uh-oh.mp3");
  const fallbackChime = path.join(soundsDir, "chime.mp3");
  candidates.push(primaryWakeSound);
  candidates.push(fallbackChime);

  if (fs.existsSync(soundsDir)) {
    try {
      const mp3Files = fs
        .readdirSync(soundsDir)
        .filter((f) => f.toLowerCase().endsWith(".mp3"))
        .sort();
      for (const file of mp3Files) {
        const fullPath = path.join(soundsDir, file);
        if (!candidates.includes(fullPath)) {
          candidates.push(fullPath);
        }
      }
    } catch (e) {}
  }

  candidates.push("/System/Library/Sounds/Tink.aiff");
  return candidates;
}

function playWakeFeedbackNonBlocking() {
  const candidates = resolveWakeSoundCandidates();
  if (!playSoundNonBlocking(candidates)) {
    const ack =
      WAKE_ACK_PHRASES[Math.floor(Math.random() * WAKE_ACK_PHRASES.length)];
    speakLocal(ack).catch(() => {});
  }
}

function playFollowUpChimeNonBlocking() {
  const candidates = [
    "/System/Library/Sounds/Pop.aiff",
    "/System/Library/Sounds/Tink.aiff",
    path.join(__dirname, "..", "assets", "sounds", "chime.mp3"),
  ];
  playSoundNonBlocking(candidates);
}

function cleanupFiles(filePaths) {
  if (!Array.isArray(filePaths)) return;
  for (const p of filePaths) {
    if (p && fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch (e) {}
    }
  }
}

function clearSessionHistory(historyArr) {
  if (Array.isArray(historyArr)) {
    historyArr.length = 0;
  }
}

function isConversationEndPhrase(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  const cleaned = raw
    .replace(/[，。！？、,.!?\s~～「」"']/g, "")
    .toLowerCase();
  if (!cleaned) return false;

  const zhKeywords = [
    "拜拜",
    "再見",
    "收線",
    "唔該晒",
    "冇嘢啦",
    "冇事啦",
    "退下",
  ];
  const enRegex = /\b(bye|goodbye|stop|end)\b/i;
  const endSuffixRegex = /(拜拜|再見|收線|退下|bye|goodbye)$/i;

  if (endSuffixRegex.test(cleaned)) return true;
  if (cleaned.length <= 24) {
    if (zhKeywords.some((kw) => cleaned.includes(kw))) return true;
    if (enRegex.test(raw)) return true;
  }
  return false;
}

function startCctvBurstCapture() {
  if (!isCctvVisualEnabled()) {
    return { stop: () => [] };
  }

  const camKeys = getCctvStreamKeys();
  const maxFrames = 6;
  const capturedFrames = [];
  let stopped = false;
  let inFlight = false;
  let activeChild = null;
  let seq = 0;

  const grabOnce = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    seq += 1;
    const baseTs = Date.now();
    const outPath = path.join(os.tmpdir(), `wake_cctv_${baseTs}_${seq}.jpg`);
    const { child, promise } = cctvSkill.captureDualBurstFrame(
      camKeys,
      outPath,
      2000,
    );
    activeChild = child;

    promise.then((res) => {
      const ok = Boolean(res && res.ok);
      const isDual = Boolean(res && res.isDual);
      inFlight = false;
      activeChild = null;
      if (stopped) {
        if (ok && fs.existsSync(outPath)) {
          try {
            fs.unlinkSync(outPath);
          } catch (e) {}
        }
        return;
      }
      if (ok && fs.existsSync(outPath)) {
        let finalPath = outPath;
        if (isDual) {
          const dualPath = path.join(
            os.tmpdir(),
            `wake_cctv_dual_${baseTs}_${seq}.jpg`,
          );
          try {
            fs.renameSync(outPath, dualPath);
            finalPath = dualPath;
          } catch (e) {}
        }
        capturedFrames.push(finalPath);
        while (capturedFrames.length > maxFrames) {
          const oldest = capturedFrames.shift();
          if (oldest && fs.existsSync(oldest)) {
            try {
              fs.unlinkSync(oldest);
            } catch (e) {}
          }
        }
      }
    });
  };

  grabOnce();
  const timer = setInterval(grabOnce, 1000);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      if (activeChild) {
        try {
          activeChild.kill("SIGKILL");
        } catch (e) {}
        activeChild = null;
      }
      return [...capturedFrames];
    },
  };
}

/**
 * 聽到「Lucky AI」後：播放短促提示音或隨機應聲 -> 播完即刻智能人聲偵測錄音 -> 轉發錄音檔與 Ollama 分析
 */
function runRecordProcess(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let child = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };

    const hardTimer = setTimeout(() => {
      logger.warn(
        "WakeWordSkill",
        `⚠️ 喚醒後錄音超過 ${timeoutMs}ms 未結束，強制 SIGKILL 釋放鎖`,
      );
      try {
        if (child) child.kill("SIGKILL");
      } catch (e) {}
      finish({ error: new Error(`錄音超時 (${timeoutMs}ms)`), stdout: "", stderr: "" });
    }, timeoutMs);

    child = execFile(
      cmd,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        finish({ error, stdout, stderr });
      },
    );
  });
}

async function captureVoiceTurn({
  initialCommand = "",
  isFollowUp = false,
  followUpTurn = 0,
  conversationHistory = [],
} = {}) {
  if (!globalBotRef || !isEnabled) return;

  setCapturingLock(true);
  const resumeDelayMs = parseInt(
    process.env.WAKEWORD_RESUME_DELAY_MS || "500",
    10,
  );
  let handedOffToAi = false;
  let cctvBurst = null;

  try {
    const trimmedCmd = String(initialCommand || "").trim();
    if (trimmedCmd && !isFollowUp) {
      logger.info("WakeWordSkill", `🎯 擷取喚醒詞後指令: "${trimmedCmd}"`);
    }

    const allowedIds = getAllowedTelegramIds();
    if (allowedIds.length === 0) {
      logger.warn(
        "WakeWordSkill",
        "未設定 ALLOWED_TELEGRAM_IDS，無法發送喚醒詞錄音結果。",
      );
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
    const noSpeechTimeout = isFollowUp
      ? getFollowUpTimeout()
      : process.env.VAD_NO_SPEECH_TIMEOUT || "6.0";
    const phrase = (process.env.WAKEWORD_PHRASE || "Lucky AI").trim();

    if (isFollowUp) {
      playFollowUpChimeNonBlocking();
    } else {
      playWakeFeedbackNonBlocking();
    }
    await sleepMs(getHwBufferMs());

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
      isFollowUp
        ? `開始第 ${followUpTurn} 輪追問收音 (等待開口 ${noSpeechTimeout} 秒，最長 ${maxSeconds} 秒)...`
        : `開始智能錄製喚醒詞後續語音 (最長 ${maxSeconds} 秒，講完靜音 ${silenceStop} 秒即停)...`,
    );

    cctvBurst = startCctvBurstCapture();
    const recordTimeoutMs = (maxSeconds + 15) * 1000;
    const { error, stdout, stderr } = await runRecordProcess(
      recExec.cmd,
      spawnArgs,
      recordTimeoutMs,
    );
    const rawFrames = cctvBurst ? cctvBurst.stop() : [];
    cctvBurst = null;

    const validFrames = [];
    const discardedFrames = [];
    for (const framePath of rawFrames) {
      let valid = false;
      try {
        if (framePath && fs.existsSync(framePath)) {
          valid = fs.statSync(framePath).size >= 3072;
        }
      } catch (e) {}
      if (valid) {
        validFrames.push(framePath);
      } else {
        discardedFrames.push(framePath);
      }
    }
    const capturedFrames = validFrames.slice(-3);
    const staleFrames = validFrames.slice(0, Math.max(0, validFrames.length - 3));
    cleanupFiles([...discardedFrames, ...staleFrames]);

    if (capturedFrames.length > 0) {
      logger.info(
        "WakeWordSkill",
        `[CCTV-Vision] 成功擷取 ${capturedFrames.length} 張畫面傳送至 AI`,
      );
    } else if (isCctvVisualEnabled()) {
      logger.warn(
        "WakeWordSkill",
        "[CCTV-Vision] 成功擷取 0 張畫面傳送至 AI",
      );
    }

    if (error || !fs.existsSync(tmpFilePath)) {
      const errMsg = (
        stderr ||
        stdout ||
        error?.message ||
        "找不到錄音檔"
      ).trim();
      logger.error("WakeWordSkill", `喚醒後錄音失敗: ${errMsg}`);
      if (fs.existsSync(tmpFilePath)) fs.unlinkSync(tmpFilePath);
      cleanupFiles(capturedFrames);
      clearSessionHistory(conversationHistory);
      return;
    }

    const stats = recordSkill.parseRecordStats(stdout);
    const fileStats = fs.statSync(tmpFilePath);
    const actualSecStr = stats.duration
      ? `${stats.duration} 秒`
      : `${maxSeconds} 秒`;

    if (!stats.hasSpeech && stats.reason === "NO_SPEECH") {
      fs.unlinkSync(tmpFilePath);
      cleanupFiles(capturedFrames);
      clearSessionHistory(conversationHistory);
      if (isFollowUp) {
        logger.info(
          "WakeWordSkill",
          `🔇 追問待機 ${noSpeechTimeout} 秒無人說話，已清空短期記憶並靜默退出多輪對話。`,
        );
      } else if (trimmedCmd) {
        logger.info(
          "WakeWordSkill",
          `喚醒後無額外錄音，改為直接發送喚醒詞附帶指令: "${trimmedCmd}"`,
        );
        for (const targetId of allowedIds) {
          await globalBotRef
            .safeSendMessage(
              targetId,
              `🎙️ 【現場語音喚醒：${phrase}】\n🗣️ 識別到即時指令：「${trimmedCmd}」`,
            )
            .catch(() => {});
        }
      } else {
        logger.info(
          "WakeWordSkill",
          `喚醒後 ${noSpeechTimeout} 秒未偵測到說話，判定為環境誤觸發，已自動恢復監聽。`,
        );
      }
    } else if (fileStats.size < 2048) {
      logger.warn("WakeWordSkill", "錄音體積過小，略過處理");
      fs.unlinkSync(tmpFilePath);
      cleanupFiles(capturedFrames);
      clearSessionHistory(conversationHistory);
    } else {
      if (!isFollowUp && isVoiceReplyEnabled()) {
        const filler = pickRandomFiller();
        logger.info("WakeWordSkill", `🗣️ 現場即時過場回應: "${filler}"`);
        await speakLocal(filler);
      }

      for (const targetId of allowedIds) {
        await globalBotRef
          .sendVoice(
            targetId,
            tmpFilePath,
            {
              caption: isFollowUp
                ? `🎙️ 【追問對話 第 ${followUpTurn} 輪】用戶說話錄音 (${actualSecStr})`
                : `🎙️ 【現場語音喚醒：${phrase}】用戶說話錄音 (${actualSecStr})`,
            },
            {
              filename: path.basename(tmpFilePath),
              contentType: "audio/mp4",
            },
          )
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
        displayName: isFollowUp
          ? `追問第 ${followUpTurn} 輪`
          : `呼叫「${phrase}」`,
      };
      const contextPrompt = isFollowUp
        ? `家人正在與你進行多輪連續對話（第 ${followUpTurn} 輪追問），請結合剛才對話上下文與現場畫面直接簡短回答。`
        : trimmedCmd
          ? `現場家人剛剛呼叫了喚醒詞「${phrase}」，緊接識別到的文字指令為：「${trimmedCmd}」。請結合以下後續錄音內容，總結他們的說話內容、意圖或需要協助的事項`
          : `現場家人剛剛呼叫了喚醒詞「${phrase}」並說出以下內容，請總結他們的說話內容、意圖或需要協助的事項`;

      const voiceReplyActive = isVoiceReplyEnabled();
      handedOffToAi = voiceReplyActive;

      const onAiComplete = voiceReplyActive
        ? async (aiResult) => {
            const userText = String(aiResult?.transcription || "").trim();
            const isExitTurn =
              Boolean(aiResult?.isExitPhrase) ||
              isConversationEndPhrase(userText);

            if (isExitTurn) {
              const farewell = "好嘅，有需要再叫我，拜拜！";
              clearSessionHistory(conversationHistory);
              setSpeakingLock(true);
              stopWakeWordListener();
              try {
                logger.info(
                  "WakeWordSkill",
                  `👋 偵測到終止對話關鍵詞 ("${userText}")，讀出道別並清空記憶`,
                );
                await speakLocal(farewell);
              } finally {
                setSpeakingLock(false);
              }
              if (isEnabled && !isCapturingCommand && !isSpeakingReply) {
                setTimeout(startWakeWordListener, resumeDelayMs);
              }
              return;
            }

            const spokenReply = extractSpokenReply(aiResult?.analysis);
            const assistantText = String(
              spokenReply || aiResult?.analysis || "",
            ).trim();
            if (userText) {
              conversationHistory.push({
                role: "user",
                text: userText,
                content: userText,
              });
            }
            if (assistantText) {
              conversationHistory.push({
                role: "assistant",
                text: assistantText,
                content: assistantText,
              });
            }
            if (conversationHistory.length > 10) {
              conversationHistory.splice(0, conversationHistory.length - 10);
            }

            if (spokenReply) {
              setSpeakingLock(true);
              stopWakeWordListener();
              try {
                logger.info(
                  "WakeWordSkill",
                  `🔊 現場讀出 AI 回覆: "${spokenReply}"`,
                );
                await speakLocal(spokenReply);
              } finally {
                setSpeakingLock(false);
              }
            }

            if (
              isEnabled &&
              isFollowUpEnabled() &&
              followUpTurn < getFollowUpMaxTurns()
            ) {
              const nextTurn = followUpTurn + 1;
              logger.info(
                "WakeWordSkill",
                `💬 自動進入第 ${nextTurn}/${getFollowUpMaxTurns()} 輪追問收音（超時 ${getFollowUpTimeout()} 秒）...`,
              );
              await captureVoiceTurn({
                initialCommand: "",
                isFollowUp: true,
                followUpTurn: nextTurn,
                conversationHistory,
              });
            } else {
              clearSessionHistory(conversationHistory);
              if (isEnabled && !isCapturingCommand && !isSpeakingReply) {
                setTimeout(startWakeWordListener, resumeDelayMs);
              }
            }
          }
        : null;

      const onAiError = voiceReplyActive
        ? () => {
            clearSessionHistory(conversationHistory);
            if (isEnabled && !isCapturingCommand && !isSpeakingReply) {
              setTimeout(startWakeWordListener, resumeDelayMs);
            }
          }
        : null;

      recordSkill.enqueueAiTask(
        globalBotRef,
        primaryChatId,
        tmpFilePath,
        contextPrompt,
        senderMeta,
        onAiComplete,
        {
          conversationHistory: [...conversationHistory],
          imagePaths: capturedFrames,
          onError: onAiError,
        },
      );
    }
  } catch (err) {
    if (cctvBurst) {
      cleanupFiles(cctvBurst.stop());
      cctvBurst = null;
    }
    clearSessionHistory(conversationHistory);
    logger.error("WakeWordSkill", `喚醒處理流程異常: ${err.message}`);
  } finally {
    setCapturingLock(false);
    if (isEnabled && !isSpeakingReply && !handedOffToAi) {
      setTimeout(startWakeWordListener, resumeDelayMs);
    }
  }
}

async function handleWakeWordTriggered(initialCommand = "") {
  if (!globalBotRef) return;
  if (quietMode.isQuietActive()) {
    logger.info(
      "WakeWordSkill",
      "[QUIET_MODE] 靜音模式/時段中，已忽略喚醒詞",
    );
    return;
  }
  if (isCapturingCommand || isSpeakingReply) {
    logger.info(
      "WakeWordSkill",
      `[DEBUG] 忽略喚醒詞，原因: ${getLockBlockReason()}`,
    );
    return;
  }

  const sessionHistory = [];
  await captureVoiceTurn({
    initialCommand,
    isFollowUp: false,
    followUpTurn: 0,
    conversationHistory: sessionHistory,
  });
}

function pauseForMute() {
  setCapturingLock(false);
  setSpeakingLock(false);
  pendingWakeCommand = "";
  stopWakeWordListener(true);
  logger.info("WakeWordSkill", "🔇 [QUIET_MODE] 已暫停背景喚醒詞監聽與現場語音");
}

function resumeFromUnmute() {
  if (!isEnabled || quietMode.isManualMuted()) return;
  setCapturingLock(false);
  setSpeakingLock(false);
  startStateLockWatchdog();
  startWakeWordListener();
  logger.info("WakeWordSkill", "👂 [QUIET_MODE] 已立即恢復背景喚醒詞監聽");
}

module.exports = {
  name: "Wake Word Listener",
  description: "「Lucky AI」現場語音喚醒監聽",
  pauseForMute,
  resumeFromUnmute,
  init: (bot) => {
    globalBotRef = bot;
    isEnabled =
      (process.env.WAKEWORD_ENABLED || "true").toLowerCase() === "true";
    quietMode
      .initQuietMode()
      .catch(() => {})
      .finally(() => {
        if (isEnabled && !quietMode.isManualMuted()) {
          startStateLockWatchdog();
          setTimeout(startWakeWordListener, 3000);
        } else if (quietMode.isManualMuted()) {
          logger.info(
            "WakeWordSkill",
            "🔇 偵測到手動靜音狀態生效中，暫不啟動背景喚醒詞監聽",
          );
        }
      });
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
          setCapturingLock(false);
          setSpeakingLock(false);
          startStateLockWatchdog();
          startWakeWordListener();
          return bot.safeSendMessage(
            chatId,
            `👂 已開啟「${phrase}」現場語音喚醒監聽！`,
          );
        }

        if (action === "off") {
          isEnabled = false;
          setCapturingLock(false);
          setSpeakingLock(false);
          clearStateLockWatchdog();
          stopWakeWordListener(true);
          return bot.safeSendMessage(
            chatId,
            `🔇 已關閉「${phrase}」現場語音喚醒監聽。`,
          );
        }

        const quietSt = quietMode.getQuietStatus();
        const statusStr = quietSt.manualMuted
          ? "🔇 手動靜音中 (/mute)"
          : isEnabled
            ? isSpeakingReply
              ? "🔊 正在現場語音回覆中"
              : wakeProc
                ? "🟢 正在監聽中"
                : isCapturingCommand
                  ? "🎙️ 正在智能錄音處理中"
                  : "🟡 待命重連中"
            : "🔴 已關閉";
        return bot.safeSendMessage(
          chatId,
          `👂 *語音喚醒監聽狀態*\n` +
            `• 喚醒詞：\`${phrase}\`\n` +
            `• AI 音節要求：嚴格 3 音節 (Lucky + AI / A I)\n` +
            `• 勿擾/靜音：${quietSt.active ? `🔇 啟用中 (${quietSt.reason})` : `🔊 正常 (每日勿擾 ${quietSt.start}-${quietSt.end})`}\n` +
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
