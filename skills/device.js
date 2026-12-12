const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const logger = require("../utils/logger");

let lineRichMenu = null;
try {
  lineRichMenu = require("../utils/lineRichMenu");
} catch (e) {
  logger.warn("DeviceSkill", "未載入 lineRichMenu 模組");
}

const DEVICES_CONFIG_PATH = path.join(
  __dirname,
  "..",
  "config",
  "devices.json",
);

function isLinePlatform(msg) {
  if (!msg) return false;
  if (msg.platform && String(msg.platform).toLowerCase() === "line")
    return true;
  const cid = String(msg.chat?.id || "");
  return cid.startsWith("U") || cid.startsWith("C") || cid.startsWith("R");
}

function loadDevicesConfig() {
  try {
    if (fs.existsSync(DEVICES_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DEVICES_CONFIG_PATH, "utf8"));
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.devices)) return parsed.devices;
      // 若為物件鍵值對格式 { "living_ac": { name: "...", actions: {...} } }
      if (parsed && typeof parsed === "object") {
        return Object.entries(parsed).map(([key, val]) => ({
          id: key,
          name: val.name || key,
          actions: val.actions || val.commands || {},
        }));
      }
    }
  } catch (e) {
    logger.error("DeviceSkill", "讀取 config/devices.json 失敗", e);
  }
  return [];
}

function executeDeviceAction(actionSpec) {
  return new Promise((resolve, reject) => {
    if (!actionSpec) return reject(new Error("無效的裝置指令配置"));

    if (typeof actionSpec === "string") {
      exec(actionSpec, { timeout: 15000 }, (err, stdout) => {
        if (err) return reject(err);
        resolve(stdout ? stdout.trim() : "已執行");
      });
    } else if (actionSpec.cmd || actionSpec.command) {
      exec(
        actionSpec.cmd || actionSpec.command,
        { timeout: 15000 },
        (err, stdout) => {
          if (err) return reject(err);
          resolve(stdout ? stdout.trim() : "已執行");
        },
      );
    } else if (actionSpec.url) {
      fetch(actionSpec.url, {
        method: actionSpec.method || "GET",
        headers: actionSpec.headers || {},
        body: actionSpec.body ? JSON.stringify(actionSpec.body) : undefined,
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          resolve("HTTP 指令已送出");
        })
        .catch(reject);
    } else {
      reject(new Error("不支援的裝置控制格式"));
    }
  });
}

/**
 * 第一層：顯示所有智能裝置動態分頁六宮格
 */
async function promptLineDeviceListMenu(bot, chatId, devices, page = 0) {
  const menuItems = devices.map((dev, idx) => {
    const devKey = dev.id || dev.name || String(idx);
    const displayName = dev.name || devKey;
    return {
      title: displayName.toUpperCase().slice(0, 11),
      sub: "SELECT DEVICE",
      icon: "dev",
      command: `/device ${devKey}`,
      action: {
        type: "message",
        label: displayName.slice(0, 20),
        text: `/device ${devKey}`,
      },
    };
  });

  let pageInfo = { currentPage: 0, totalPages: 1 };
  if (
    lineRichMenu &&
    typeof lineRichMenu.setDynamicPagedRichMenu === "function"
  ) {
    const res = await lineRichMenu.setDynamicPagedRichMenu(
      chatId,
      menuItems,
      page,
      "/device_p",
      "🏠 智能家電選擇",
    );
    if (res && res.ok) pageInfo = res;
  }

  const listText = devices
    .map((d, i) => `• ${i + 1}. ${d.name || d.id}`)
    .join("\n");
  const pageTag =
    pageInfo.totalPages > 1
      ? ` (第 ${pageInfo.currentPage + 1}/${pageInfo.totalPages} 頁)`
      : "";

  await bot.safeSendMessage(
    chatId,
    `🏠 【智能家居裝置控制台】${pageTag}\n` +
      `──────────────\n` +
      `${listText}\n\n` +
      `👇 請點選下方六宮格選擇要控制的裝置（或按 CANCEL 離開）：`,
  );
}

/**
 * 第二層：針對單一裝置，顯示該裝置所有可用動作的動態分頁六宮格
 */
async function promptLineDeviceActionsMenu(bot, chatId, device, page = 0) {
  const actionsObj = device.actions || device.commands || {};
  const actionEntries = Object.entries(actionsObj);

  if (actionEntries.length === 0) {
    if (
      lineRichMenu &&
      typeof lineRichMenu.restoreDefaultRichMenu === "function"
    ) {
      lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
    }
    return bot.safeSendMessage(
      chatId,
      `⚠️ 裝置 [${device.name}] 尚未設定任何控制動作。`,
    );
  }

  const devKey = device.id || device.name;
  const menuItems = actionEntries.map(([actKey, actVal]) => {
    const actLabel =
      actVal && typeof actVal === "object" && actVal.label
        ? actVal.label
        : actKey;
    return {
      title: actLabel.toUpperCase().slice(0, 11),
      sub: device.name.toUpperCase().slice(0, 14),
      icon: "dev",
      command: `/device ${devKey} ${actKey}`,
      action: {
        type: "message",
        label: actLabel.slice(0, 20),
        text: `/device ${devKey} ${actKey}`,
      },
    };
  });

  let pageInfo = { currentPage: 0, totalPages: 1 };
  if (
    lineRichMenu &&
    typeof lineRichMenu.setDynamicPagedRichMenu === "function"
  ) {
    const res = await lineRichMenu.setDynamicPagedRichMenu(
      chatId,
      menuItems,
      page,
      `/devact_${encodeURIComponent(devKey)}_p`,
      `🎛️ ${device.name}`,
    );
    if (res && res.ok) pageInfo = res;
  }

  const actListText = actionEntries
    .map(([k, v]) => `• ${(v && v.label) || k} (/device ${devKey} ${k})`)
    .join("\n");
  const pageTag =
    pageInfo.totalPages > 1
      ? ` (第 ${pageInfo.currentPage + 1}/${pageInfo.totalPages} 頁)`
      : "";

  await bot.safeSendMessage(
    chatId,
    `🎛️ 【${device.name}】控制選項${pageTag}\n` +
      `──────────────\n` +
      `${actListText}\n\n` +
      `👇 請點選下方六宮格執行動作（或按 CANCEL 離開）：`,
  );
}

module.exports = {
  name: "Smart Device Control",
  description: "智能家居設備分層動態選單與遠端控制",
  commands: [
    {
      cmd: "device_page",
      desc: "切換智能裝置列表分頁",
      regex: /^\/device_p(\d+)$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const page = parseInt(match[1], 10) || 0;
        const devices = loadDevicesConfig();
        if (devices.length === 0)
          return bot.safeSendMessage(chatId, "⚠️ 尚未設定任何智能裝置。");
        promptLineDeviceListMenu(bot, chatId, devices, page);
      },
    },
    {
      cmd: "device_action_page",
      desc: "切換單一裝置動作分頁",
      regex: /^\/devact_([^_]+)_p(\d+)$/i,
      handler: (bot, msg, match) => {
        const chatId = msg.chat.id;
        const devKey = decodeURIComponent(match[1]);
        const page = parseInt(match[2], 10) || 0;
        const devices = loadDevicesConfig();
        const found = devices.find(
          (d) =>
            String(d.id).toLowerCase() === devKey.toLowerCase() ||
            String(d.name).toLowerCase() === devKey.toLowerCase(),
        );
        if (!found)
          return bot.safeSendMessage(chatId, `⚠️ 找不到裝置「${devKey}」。`);
        promptLineDeviceActionsMenu(bot, chatId, found, page);
      },
    },
    {
      cmd: "device",
      desc: "智能家居設備控制 (支援 `/device` 兩層動態六宮格選單或 `/device 裝置 動作`)",
      regex: /^\/(device|devices|dev)(?:\s+(\S+))?(?:\s+(.+))?$/i,
      handler: async (bot, msg, match) => {
        const chatId = msg.chat.id;
        const lineMode = isLinePlatform(msg);
        const devQuery = match[2] ? match[2].trim() : null;
        const actQuery = match[3] ? match[3].trim() : null;

        const devices = loadDevicesConfig();
        if (devices.length === 0) {
          return bot.safeSendMessage(
            chatId,
            "⚠️ `config/devices.json` 尚未設定任何智能裝置。",
          );
        }

        // 1. 無參數：開啟第一層「裝置清單」動態六宮格
        if (!devQuery) {
          if (lineMode) {
            return promptLineDeviceListMenu(bot, chatId, devices, 0);
          }
          const summary = devices
            .map(
              (d) =>
                `• *${d.name}* (\`${d.id}\`): ${Object.keys(d.actions || d.commands || {}).join(", ")}`,
            )
            .join("\n");
          return bot.safeSendMessage(
            chatId,
            `🏠 *智能裝置清單：*\n${summary}`,
            { parse_mode: "Markdown" },
          );
        }

        const qLow = devQuery.toLowerCase();
        const targetDev = devices.find(
          (d) =>
            String(d.id).toLowerCase() === qLow ||
            String(d.name).toLowerCase() === qLow ||
            String(d.name).toLowerCase().includes(qLow),
        );

        if (!targetDev) {
          return bot.safeSendMessage(
            chatId,
            `⚠️ 找不到裝置「${devQuery}」。\n可用裝置：${devices.map((d) => d.name).join("、")}`,
          );
        }

        // 2. 只有裝置名稱、無動作參數：LINE 開啟第二層「該裝置動作」動態六宮格
        if (!actQuery) {
          if (lineMode) {
            return promptLineDeviceActionsMenu(bot, chatId, targetDev, 0);
          }
          const acts = Object.keys(
            targetDev.actions || targetDev.commands || {},
          );
          return bot.safeSendMessage(
            chatId,
            `🎛️ *${targetDev.name}* 可用指令：\n${acts.map((a) => `• \`/device ${targetDev.id} ${a}\``).join("\n")}`,
            { parse_mode: "Markdown" },
          );
        }

        // 3. 同時具備裝置與動作：執行控制並在 LINE 自動還原主選單
        const actionsObj = targetDev.actions || targetDev.commands || {};
        const aLow = actQuery.toLowerCase();
        const matchedEntry = Object.entries(actionsObj).find(([k, v]) => {
          const label =
            v && typeof v === "object" && v.label
              ? String(v.label).toLowerCase()
              : "";
          return k.toLowerCase() === aLow || label === aLow;
        });

        if (!matchedEntry) {
          return bot.safeSendMessage(
            chatId,
            `⚠️ 裝置 [${targetDev.name}] 不支援動作「${actQuery}」。\n可用動作：${Object.keys(actionsObj).join("、")}`,
          );
        }

        const [actKey, actSpec] = matchedEntry;
        try {
          const output = await executeDeviceAction(actSpec);
          await bot.safeSendMessage(
            chatId,
            `✅ 已執行 [${targetDev.name} -> ${actKey}]${output ? `\n${output}` : ""}`,
          );
        } catch (err) {
          logger.error(
            "DeviceSkill",
            `執行 [${targetDev.name} -> ${actKey}] 失敗`,
            err,
          );
          await bot.safeSendMessage(
            chatId,
            `❌ 執行 [${targetDev.name} -> ${actKey}] 失敗: ${err.message}`,
          );
        } finally {
          if (
            lineMode &&
            lineRichMenu &&
            typeof lineRichMenu.restoreDefaultRichMenu === "function"
          ) {
            lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
          }
        }
      },
    },
  ],
};
