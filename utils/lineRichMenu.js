const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const logger = require("./logger");

const RICH_MENU_NAME = "LuckyFamily_Main_Menu_v1";

// 六宮格按鈕定義 (2500 x 1686, 2行 x 3列, 每格 833 x 843)
const MENU_BUTTONS = [
  {
    title: "今日行程",
    subtitle: "AI 行事曆分析",
    emoji: "📅",
    command: "/calendar",
    bounds: { x: 0, y: 0, width: 833, height: 843 },
  },
  {
    title: "睇 CCTV",
    subtitle: "四鏡頭即時截圖",
    emoji: "📹",
    command: "/cctv",
    bounds: { x: 833, y: 0, width: 834, height: 843 },
  },
  {
    title: "家居裝置",
    subtitle: "智能開關控制",
    emoji: "🔌",
    command: "/device",
    bounds: { x: 1667, y: 0, width: 833, height: 843 },
  },
  {
    title: "現場錄音",
    subtitle: "60秒環境收音分析",
    emoji: "🎙️",
    command: "/record",
    bounds: { x: 0, y: 843, width: 833, height: 843 },
  },
  {
    title: "門鈴提示",
    subtitle: "Mac 播放提示音",
    emoji: "🔔",
    command: "/chime",
    bounds: { x: 833, y: 843, width: 834, height: 843 },
  },
  {
    title: "全部指令",
    subtitle: "查看完整功能表",
    emoji: "📋",
    command: "/help",
    bounds: { x: 1667, y: 843, width: 833, height: 843 },
  },
];

/**
 * 利用 macOS 原生 CoreGraphics / AppKit 繪製 2500x1686 黑金風格 Rich Menu 圖片 (零第三方依賴)
 */
function generateRichMenuImage(outputPngPath) {
  return new Promise((resolve, reject) => {
    const pyScript = `
import sys
import json
import Quartz
import AppKit

out_path = sys.argv[1]
buttons = json.loads(sys.argv[2])

width, height = 2500, 1686
cs = Quartz.CGColorSpaceCreateDeviceRGB()
ctx = Quartz.CGBitmapContextCreate(None, width, height, 8, width * 4, cs, Quartz.kCGImageAlphaPremultipliedLast)

# 1. 深邃黑金底色 (#121417)
Quartz.CGContextSetRGBFillColor(ctx, 0.07, 0.08, 0.10, 1.0)
Quartz.CGContextFillRect(ctx, Quartz.CGRectMake(0, 0, width, height))

# 2. 繪製每個按鈕卡片與金色邊框
for btn in buttons:
    b = btn['bounds']
    # 注意 CoreGraphics 原點在左下角，需轉換 Y 軸
    x = b['x'] + 24
    y = height - b['y'] - b['height'] + 24
    w = b['width'] - 48
    h = b['height'] - 48

    # 卡片背景 (#1C2026)
    Quartz.CGContextSetRGBFillColor(ctx, 0.11, 0.125, 0.15, 1.0)
    Quartz.CGContextFillRect(ctx, Quartz.CGRectMake(x, y, w, h))

    # 香檳金邊框 (#D4AF37)
    Quartz.CGContextSetRGBStrokeColor(ctx, 0.83, 0.68, 0.21, 0.65)
    Quartz.CGContextSetLineWidth(ctx, 4.0)
    Quartz.CGContextStrokeRect(ctx, Quartz.CGRectMake(x, y, w, h))

# 將 CGContext 轉為 NSImage 以便用 AppKit 繪製高清繁體中文與 Emoji
cg_img = Quartz.CGBitmapContextCreateImage(ctx)
ns_img = AppKit.NSImage.alloc().initWithCGImage_size_(cg_img, (width, height))
ns_img.lockFocus()

para = AppKit.NSMutableParagraphStyle.alloc().init()
para.setAlignment_(AppKit.NSTextAlignmentCenter)

emoji_font = AppKit.NSFont.systemFontOfSize_(150.0)
title_font = AppKit.NSFont.boldSystemFontOfSize_(84.0)
sub_font = AppKit.NSFont.systemFontOfSize_(44.0)

gold_color = AppKit.NSColor.colorWithCalibratedRed_green_blue_alpha_(0.95, 0.82, 0.42, 1.0)
sub_color = AppKit.NSColor.colorWithCalibratedRed_green_blue_alpha_(0.68, 0.72, 0.78, 1.0)

for btn in buttons:
    b = btn['bounds']
    x = b['x']
    y_top = height - b['y']
    w = b['width']

    # 繪製 Emoji 圖示
    emoji_str = AppKit.NSAttributedString.alloc().initWithString_attributes_(
        btn['emoji'],
        {AppKit.NSFontAttributeName: emoji_font, AppKit.NSParagraphStyleAttributeName: para}
    )
    emoji_str.drawInRect_(AppKit.NSMakeRect(x, y_top - 360, w, 200))

    # 繪製主標題
    title_str = AppKit.NSAttributedString.alloc().initWithString_attributes_(
        btn['title'],
        {
            AppKit.NSFontAttributeName: title_font,
            AppKit.NSForegroundColorAttributeName: gold_color,
            AppKit.NSParagraphStyleAttributeName: para
        }
    )
    title_str.drawInRect_(AppKit.NSMakeRect(x, y_top - 520, w, 120))

    # 繪製副標題說明
    sub_str = AppKit.NSAttributedString.alloc().initWithString_attributes_(
        btn['subtitle'],
        {
            AppKit.NSFontAttributeName: sub_font,
            AppKit.NSForegroundColorAttributeName: sub_color,
            AppKit.NSParagraphStyleAttributeName: para
        }
    )
    sub_str.drawInRect_(AppKit.NSMakeRect(x, y_top - 620, w, 80))

ns_img.unlockFocus()

tiff_data = ns_img.TIFFRepresentation()
bitmap = AppKit.NSBitmapImageRep.imageRepWithData_(tiff_data)
png_data = bitmap.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, None)
png_data.writeToFile_atomically_(out_path, True)
print("OK")
`;

    execFile(
      "python3",
      ["-c", pyScript, outputPngPath, JSON.stringify(MENU_BUTTONS)],
      { timeout: 15000 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr || err.message));
        }
        if (!fs.existsSync(outputPngPath)) {
          return reject(new Error("未能生成 Rich Menu PNG 圖片"));
        }
        resolve(outputPngPath);
      },
    );
  });
}

/**
 * 查詢現有的 Rich Menu 列表
 */
async function getRichMenuList(accessToken) {
  const res = await fetch("https://api.line.me/v2/bot/richmenu/list", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.richmenus || [];
}

/**
 * 刪除指定的 Rich Menu
 */
async function deleteRichMenu(accessToken, richMenuId) {
  await fetch(`https://api.line.me/v2/bot/richmenu/${richMenuId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
}

/**
 * 建立 Rich Menu 結構、上傳圖片並設為全頻道預設選單
 */
async function createAndActivateRichMenu(accessToken) {
  const richMenuPayload = {
    size: { width: 2500, height: 1686 },
    selected: true,
    name: RICH_MENU_NAME,
    chatBarText: "🏠 家居遙控選單",
    areas: MENU_BUTTONS.map((btn) => ({
      bounds: btn.bounds,
      action: {
        type: "message",
        label: btn.title,
        text: btn.command,
      },
    })),
  };

  // 1. 建立 Rich Menu 取得 richMenuId
  const createRes = await fetch("https://api.line.me/v2/bot/richmenu", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(richMenuPayload),
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`建立 Rich Menu 失敗: ${errText}`);
  }

  const { richMenuId } = await createRes.json();

  // 2. 生成 PNG 選單圖片並上傳至 Line Data API
  const tmpPng = path.join(os.tmpdir(), `line_richmenu_${Date.now()}.png`);
  try {
    await generateRichMenuImage(tmpPng);
    const imgBuffer = fs.readFileSync(tmpPng);

    const uploadRes = await fetch(
      `https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`,
      {
        method: "POST",
        headers: {
          "Content-Type": "image/png",
          Authorization: `Bearer ${accessToken}`,
        },
        body: imgBuffer,
      },
    );

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      throw new Error(`上傳 Rich Menu 圖片失敗: ${errText}`);
    }
  } finally {
    if (fs.existsSync(tmpPng)) {
      try {
        fs.unlinkSync(tmpPng);
      } catch (e) {}
    }
  }

  // 3. 設為所有用戶的預設圖文選單
  const defaultRes = await fetch(
    `https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );

  if (!defaultRes.ok) {
    const errText = await defaultRes.text();
    throw new Error(`設定預設 Rich Menu 失敗: ${errText}`);
  }

  return richMenuId;
}

/**
 * 系統啟動時自動檢查：若尚未建立預設 Rich Menu 則自動建立
 */
async function setupDefaultRichMenu() {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) return;

  try {
    const existingList = await getRichMenuList(accessToken);
    const found = existingList.find((m) => m.name === RICH_MENU_NAME);

    if (found) {
      logger.info(
        "LineRichMenu",
        `預設 Rich Menu 已存在 (${found.richMenuId})，無需重複建立。`,
      );
      return found.richMenuId;
    }

    logger.info(
      "LineRichMenu",
      "正在自動繪製並部署 Line 圖文選單 (Rich Menu)...",
    );
    const newId = await createAndActivateRichMenu(accessToken);
    logger.info("LineRichMenu", `✅ Line Rich Menu 部署成功！ID: ${newId}`);
    return newId;
  } catch (err) {
    logger.error("LineRichMenu", "自動部署 Rich Menu 失敗", err);
  }
}

/**
 * 強制刪除舊選單並重新生成部署 (供 /richmenu 指令呼叫)
 */
async function rebuildRichMenu() {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken || accessToken.length < 50) {
    throw new Error("未設定有效的 LINE_CHANNEL_ACCESS_TOKEN");
  }

  const existingList = await getRichMenuList(accessToken);
  for (const menu of existingList) {
    await deleteRichMenu(accessToken, menu.richMenuId);
  }

  return await createAndActivateRichMenu(accessToken);
}

module.exports = {
  setupDefaultRichMenu,
  rebuildRichMenu,
};
