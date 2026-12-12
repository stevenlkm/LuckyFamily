const http = require("http");
const os = require("os");
const fs = require("fs");
const { Client, DefaultMediaReceiver } = require("castv2-client");
const { Bonjour } = require("bonjour-service");
const logger = require("./logger");

const castMediaMap = new Map();
let mediaServer = null;
let mediaServerPort = null;

/**
 * 取得 Mac Studio 所有活躍的區網 (LAN / Wi-Fi) IPv4 網卡位址
 * 支援同時連接 10GB LAN (主路由) 與 Wi-Fi (Google Wifi IOT 網絡) 的雙網卡環境
 */
function getAllLocalLanIps() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === "IPv4" && !iface.internal) {
        ips.push({ name, address: iface.address });
      }
    }
  }
  return ips.length > 0 ? ips : [{ name: "lo0", address: "127.0.0.1" }];
}

/**
 * 啟動區網臨時 HTTP 音訊串流伺服器 (監聽 0.0.0.0 同時服務 LAN 與 Wi-Fi 網段)
 */
function ensureCastMediaServer() {
  if (mediaServer && mediaServerPort) return mediaServerPort;

  const port = parseInt(process.env.CAST_MEDIA_PORT || "3006", 10);
  mediaServer = http.createServer((req, res) => {
    const fileId = req.url.replace(/^\//, "").split("?")[0];
    const entry = castMediaMap.get(fileId);

    if (!entry || !fs.existsSync(entry.filePath)) {
      res.writeHead(404);
      return res.end("Not Found");
    }

    const stat = fs.statSync(entry.filePath);
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
    });
    fs.createReadStream(entry.filePath).pipe(res);
  });

  mediaServer.listen(port, "0.0.0.0", () => {
    logger.info(
      "GoogleCast",
      `📡 區網 Cast 音訊串流服務已就緒 (Port ${port}, 監聽全網卡)`,
    );
  });

  mediaServerPort = port;
  return port;
}

/**
 * 同時在所有網卡介面 (10GB LAN + Google Wifi) 掃描指定名稱的 Google Cast 裝置
 * 並綁定對應子網的本機 IP，確保跨網卡裝置能直接抓取音訊串流
 */
function discoverCastDevices(targetNames) {
  return new Promise((resolve) => {
    const lanIfaces = getAllLocalLanIps();
    const foundDevices = [];
    const normalizedTargets = targetNames
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean);
    const instances = [];

    lanIfaces.forEach((iface) => {
      try {
        const bonjour = new Bonjour({ interface: iface.address });
        const browser = bonjour.find({ type: "googlecast" }, (service) => {
          const friendlyName =
            service.txt && service.txt.fn ? service.txt.fn : service.name;
          const hostIp =
            (service.addresses || []).find((ip) =>
              /^\d+\.\d+\.\d+\.\d+$/.test(ip),
            ) || service.referer?.address;

          if (friendlyName && hostIp) {
            const isMatch = normalizedTargets.some(
              (t) =>
                friendlyName.toLowerCase() === t ||
                friendlyName.toLowerCase().includes(t),
            );
            if (isMatch && !foundDevices.some((d) => d.ip === hostIp)) {
              foundDevices.push({
                name: friendlyName,
                ip: hostIp,
                port: service.port || 8009,
                localIp: iface.address, // 記錄發現該設備的本機網卡 IP (例如 Wi-Fi 網段 IP)
              });
            }
          }
        });
        instances.push({ bonjour, browser });
      } catch (e) {
        logger.warn(
          "GoogleCast",
          `網卡 ${iface.name} (${iface.address}) mDNS 掃描初始化略過: ${e.message}`,
        );
      }
    });

    setTimeout(() => {
      instances.forEach(({ bonjour, browser }) => {
        try {
          browser.stop();
          bonjour.destroy();
        } catch (e) {}
      });
      resolve(foundDevices);
    }, 3500);
  });
}

/**
 * 透過 CastV2 協議將音訊 URL 推播至單一 Google Cast 設備播放
 */
function castAudioUrlToDevice(device, mediaUrl, contentType = "audio/mp4") {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch (e) {}
      if (err) reject(err);
      else resolve();
    };

    const timeoutTimer = setTimeout(() => {
      finish(new Error(`連接 ${device.name} (${device.ip}) 超時`));
    }, 15000);

    client.connect({ host: device.ip, port: device.port }, () => {
      client.launch(DefaultMediaReceiver, (err, player) => {
        if (err) {
          clearTimeout(timeoutTimer);
          return finish(err);
        }

        const media = {
          contentId: mediaUrl,
          contentType: contentType,
          streamType: "BUFFERED",
          metadata: {
            type: 0,
            metadataType: 0,
            title: "Lucky Family 語音廣播",
          },
        };

        player.load(media, { autoplay: true }, (loadErr) => {
          if (loadErr) {
            clearTimeout(timeoutTimer);
            return finish(loadErr);
          }

          logger.info(
            "GoogleCast",
            `🔊 已透過 Wi-Fi 投射語音至 [${device.name}] (${device.ip}) <- 串流源 ${device.localIp}`,
          );

          player.on("status", (status) => {
            if (
              status &&
              status.playerState === "IDLE" &&
              status.idleReason === "FINISHED"
            ) {
              clearTimeout(timeoutTimer);
              finish(null);
            }
          });
        });
      });
    });

    client.on("error", (err) => {
      clearTimeout(timeoutTimer);
      finish(err);
    });
  });
}

/**
 * 將本地 M4A/MP3 音訊檔同時推播至 .env 設定的所有 GOOGLE_CAST_DEVICES
 */
async function broadcastAudioToGoogleCast(
  audioFilePath,
  contentType = "audio/mp4",
) {
  const rawDevices = (process.env.GOOGLE_CAST_DEVICES || "").trim();
  if (!rawDevices) return { broadcasted: 0 };

  const targetNames = rawDevices
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (targetNames.length === 0) return { broadcasted: 0 };

  const port = ensureCastMediaServer();
  const fileId = `cast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.m4a`;

  castMediaMap.set(fileId, { filePath: audioFilePath, contentType });

  try {
    const devices = await discoverCastDevices(targetNames);
    if (devices.length === 0) {
      logger.warn(
        "GoogleCast",
        `所有網卡區網內均找不到符合 [${targetNames.join(", ")}] 的 Google Cast 設備`,
      );
      return { broadcasted: 0 };
    }

    const results = await Promise.allSettled(
      devices.map((dev) => {
        // 為每個設備自動配對同網段的本機 IP 作為串流 URL
        const mediaUrl = `http://${dev.localIp}:${port}/${fileId}`;
        return castAudioUrlToDevice(dev, mediaUrl, contentType);
      }),
    );

    const successCount = results.filter((r) => r.status === "fulfilled").length;
    return { broadcasted: successCount, devices: devices.map((d) => d.name) };
  } finally {
    setTimeout(() => {
      castMediaMap.delete(fileId);
    }, 5000);
  }
}

module.exports = {
  broadcastAudioToGoogleCast,
};
