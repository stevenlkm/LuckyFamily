const fs = require('fs');
const path = require('path');
const googleSkill = require('./google');
const lineRichMenu = require('../utils/lineRichMenu');

const devicesFilePath = path.join(__dirname, '../config/devices.json');

function isLineChat(msg, chatId) {
  if (msg && msg.platform && String(msg.platform).toLowerCase() === 'line') {
    return true;
  }
  const cid = String(chatId || '');
  return cid.startsWith('U') || cid.startsWith('C') || cid.startsWith('R');
}

function formatDeviceAsciiTitle(device) {
  return (
    lineRichMenu.sanitizeAscii(
      String(device.id || '').replace(/_light$/i, '').replace(/_/g, ' '),
      12,
    ) || 'DEVICE'
  );
}

function formatActionAsciiTitle(act, idx) {
  const cmd = String(act.command || '').trim().toLowerCase();
  if (cmd.startsWith('turn on')) return 'TURN ON';
  if (cmd.startsWith('turn off')) return 'TURN OFF';
  return lineRichMenu.sanitizeAscii(cmd, 12) || `ACTION ${idx + 1}`;
}

/**
 * 讀取 config/devices.json 設定檔
 */
function loadDevicesConfig() {
  try {
    if (fs.existsSync(devicesFilePath)) {
      const data = fs.readFileSync(devicesFilePath, 'utf8');
      return JSON.parse(data);
    }
  } catch (err) {
    console.error('讀取 config/devices.json 失敗:', err.message);
  }
  return [];
}

/**
 * 處理 Telegram 按鈕點擊觸發裝置語音控制
 */
function handleDeviceCallback(bot, query, actionKey) {
  const chatId = query.message.chat.id;
  if (lineRichMenu.hasDynamicMenu(chatId)) {
    lineRichMenu.restoreDefaultRichMenu(chatId).catch(() => {});
  }

  const devices = loadDevicesConfig();

  // actionKey 格式: deviceId:actionIdx (例如: living_room_light:0)
  const [deviceId, actionIdxStr] = actionKey.split(':');
  const actionIdx = parseInt(actionIdxStr, 10);

  const device = devices.find(d => d.id === deviceId);
  if (device && device.actions && device.actions[actionIdx]) {
    const action = device.actions[actionIdx];
    bot.answerCallbackQuery(query.id, { text: `正在執行: ${action.label}` });

    // 自動觸發 Google 廣播 "Hey Google, <command>"
    googleSkill.broadcastGoogleCommand(bot, chatId, action.command);
  } else {
    bot.answerCallbackQuery(query.id, { text: '❌ 找不到相應的裝置動作' });
  }
}

async function handleDeviceMenuSelect(bot, chatId, deviceId) {
  const devices = loadDevicesConfig();
  const device = devices.find(d => d.id === deviceId);
  if (!device || !Array.isArray(device.actions) || device.actions.length === 0) {
    await lineRichMenu.restoreDefaultRichMenu(chatId);
    return bot.sendMessage(chatId, '❌ 找不到相應的裝置或動作設定。');
  }

  const options = device.actions.map((act, idx) => ({
    title: formatActionAsciiTitle(act, idx),
    sub: formatDeviceAsciiTitle(device),
    icon: 'dev',
    action: {
      type: 'postback',
      label: act.label.substring(0, 20),
      data: `dev_${device.id}:${idx}`,
    },
  }));

  await lineRichMenu.showDynamicPaginatedMenu(chatId, options, {
    chatBarText: '⚡ 選擇裝置動作',
  });

  const actionListText = device.actions
    .map((a, idx) => `${idx + 1}. ${a.label}`)
    .join('\n');
  await bot.sendMessage(
    chatId,
    `🔌 【${device.name}】請從下方選單選擇動作：\n\n${actionListText}`,
  );
}

module.exports = {
  name: 'Smart Home Devices',
  description: 'Google Home 智能家居按鈕控制',
  handleDeviceCallback,
  handleDeviceMenuSelect,
  commands: [
    {
      cmd: 'device',
      desc: '彈出智能家居裝置按鈕控制選單 (別名: /devices)',
      regex: /^\/(device|devices)$/,
      handler: async (bot, msg) => {
        const chatId = msg.chat.id;
        const devices = loadDevicesConfig();

        if (!devices || devices.length === 0) {
          return bot.sendMessage(
            chatId,
            '⚠️ 尚未設定任何裝置！請於 `config/devices.json` 新增裝置與口令。',
            { parse_mode: 'Markdown' }
          );
        }

        if (isLineChat(msg, chatId)) {
          const options = devices.map(device => {
            const singleAction =
              Array.isArray(device.actions) && device.actions.length === 1;
            return {
              title: formatDeviceAsciiTitle(device),
              sub: singleAction
                ? formatActionAsciiTitle(device.actions[0], 0)
                : `${(device.actions || []).length} ACTIONS`,
              icon: 'dev',
              action: {
                type: 'postback',
                label: device.name.substring(0, 20),
                data: singleAction
                  ? `dev_${device.id}:0`
                  : `devmenu_${device.id}`,
              },
            };
          });

          await lineRichMenu.showDynamicPaginatedMenu(chatId, options, {
            chatBarText: '🏠 選擇智能裝置',
          });

          const listText = devices
            .map((d, idx) => `${idx + 1}. ${d.name}`)
            .join('\n');
          return bot.sendMessage(
            chatId,
            `🏠 請從下方六宮格選單選擇要操控嘅智能家居裝置：\n\n${listText}`,
          );
        }

        const inlineKeyboard = [];

        // 依據裝置設定產生按鈕列
        devices.forEach(device => {
          const row = [];
          if (Array.isArray(device.actions)) {
            device.actions.forEach((act, idx) => {
              row.push({
                text: `${act.label}`,
                callback_data: `dev_${device.id}:${idx}`
              });
            });
          }
          if (row.length > 0) {
            inlineKeyboard.push(row);
          }
        });

        bot.sendMessage(chatId, '🏠 *請選擇要操控嘅智能家居裝置：*', {
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: inlineKeyboard
          }
        });
      }
    }
  ]
};