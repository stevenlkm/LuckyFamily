const http = require("http");
const os = require("os");
const fs = require("fs");
const { execFile } = require("child_process");
const { Client, DefaultMediaReceiver } = require("castv2-client");
const logger = require("./logger");

const castMediaMap = new Map();
// 快取已探索到的 Google Cast 設備: Map<lowercaseName, { name, ip, port, updatedAt }>
const deviceCache = new Map();

let mediaServer = null;
let mediaServerPort = null;

/**
 * 取得 Mac Studio 所有活躍 IPv4 網卡位址 (同時包含 10GB LAN 與 Google Wifi Wi-Fi)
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
  return ips;
}

/**
 * 根據目標 Cast 設備的 IP (例如 192.168.86.25)，自動匹配 Mac Studio 同一子網段的本機網卡 IP
 */
function matchLocalIpForTarget(targetIp) {
  const lanIps = getAllLocalLanIps();
  if (lanIps.length === 0) return "127.0.0.1";

  const targetPrefix = targetIp.split(".").slice(0, 3).join(".");
  const sameSubnet = lanIps.find((i) =>
    i.address.startsWith(targetPrefix + "."),
  );
  if (sameSubnet) return sameSubnet.address;

  // 若子網遮罩較寬 (/16)，比對前兩段
  const targetPrefix16 = targetIp.split(".").slice(0, 2).join(".");
  const sameSubnet16 = lanIps.find((i) =>
    i.address.startsWith(targetPrefix16 + "."),
  );
  if (sameSubnet16) return sameSubnet16.address;

  return lanIps[0].address;
}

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
      "Cache-Control": "no-cache",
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
 * 使用 macOS 系統原生 `dns-sd` 指令掃描所有網卡介面 (10GB LAN + Wi-Fi) 的 Google Cast 設備
 */
function scanDevicesViaMacDnsSd() {
  return new Promise((resolve) => {
    const instances = new Set();
    const browseProc = execFile("dns-sd", ["-B", "_googlecast._tcp", "local."]);

    browseProc.stdout.on("data", (data) => {
      const lines = data.toString().split("\n");
      for (const line of lines) {
        // 格式範例: 20:55:01.123  Add  3  14 local.  _googlecast._tcp.  Google-Wifi-xxx
        const match = line.match(
          /Add\s+\d+\s+\d+\s+local\.\s+_googlecast\._tcp\.\s+(.+)$/,
        );
        if (match && match[1]) {
          instances.add(match[1].trim());
        }
      }
    });

    setTimeout(async () => {
      try {
        browseProc.kill("SIGKILL");
      } catch (e) {}

      for (const instName of instances) {
        await resolveSingleDnsSdInstance(instName);
      }
      resolve(Array.from(deviceCache.values()));
    }, 2500);
  });
}

function resolveSingleDnsSdInstance(instanceName) {
  return new Promise((resolve) => {
    const proc = execFile("dns-sd", [
      "-L",
      instanceName,
      "_googlecast._tcp",
      "local.",
    ]);
    let output = "";

    proc.stdout.on("data", (d) => {
      output += d.toString();
      if (output.includes("can be reached at")) {
        try {
          proc.kill("SIGKILL");
        } catch (e) {}
      }
    });

    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch (e) {}

      // 提取 friendly name (fn=Baby Room) 與主機名稱/端口 (can be reached at xxx.local.:8009)
      const fnMatch = output.match(/fn=([^\s\\]+(?:\s+[^\s\\=]+)*)/);
      const hostMatch = output.match(/can be reached at\s+([^\s:]+):(\d+)/);

      if (hostMatch) {
        const hostname = hostMatch[1].replace(/\.$/, "");
        const port = parseInt(hostMatch[2], 10) || 8009;
        const friendlyName = fnMatch
          ? fnMatch[1].replace(/\\032/g, " ").trim()
          : instanceName;

        // 透過 dns-sd -G v4 解析對應 IPv4 位址
        const ipProc = execFile("dns-sd", ["-G", "v4", hostname]);
        let ipOut = "";
        ipProc.stdout.on("data", (chunk) => {
          ipOut += chunk.toString();
          const ipMatch = ipOut.match(/(\d+\.\d+\.\d+\.\d+)/);
          if (ipMatch && ipMatch[1] !== "0.0.0.0") {
            try {
              ipProc.kill("SIGKILL");
            } catch (e) {}
            deviceCache.set(friendlyName.toLowerCase(), {
              name: friendlyName,
              ip: ipMatch[1],
              port,
              updatedAt: Date.now(),
            });
            logger.info(
              "GoogleCast",
              `✅ 已探索並快取設備: [${friendlyName}] -> ${ipMatch[1]}:${port}`,
            );
            resolve();
          }
        });

        setTimeout(() => {
          try {
            ipProc.kill("SIGKILL");
          } catch (e) {}
          resolve();
        }, 1500);
      } else {
        resolve();
      }
    }, 1500);
  });
}

function castAudioUrlToDevice(device, mediaUrl, contentType = "audio/mpeg") {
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
      finish(new Error(`連接或播放 ${device.name} (${device.ip}) 超時`));
    }, 12000);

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
            `🔊 已透過 Wi-Fi 投射語音至 [${device.name}] (${device.ip}) <- 串流源 ${mediaUrl}`,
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

async function broadcastAudioToGoogleCast(
  audioFilePath,
  contentType = "audio/mpeg",
) {
  const rawDevices = (process.env.GOOGLE_CAST_DEVICES || "").trim();
  if (!rawDevices) return { broadcasted: 0 };

  const targetNames = rawDevices
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (targetNames.length === 0) return { broadcasted: 0 };

  const port = ensureCastMediaServer();

  // 先從快取尋找匹配設備；若快取尚未建立則立即執行一次全網卡掃描
  let matchedDevices = [];
  const findFromCache = () => {
    const list = [];
    for (const target of targetNames) {
      const tLow = target.toLowerCase();
      for (const [key, dev] of deviceCache.entries()) {
        if (key === tLow || key.includes(tLow)) {
          if (!list.some((d) => d.ip === dev.ip)) list.push(dev);
        }
      }
    }
    return list;
  };

  matchedDevices = findFromCache();
  if (matchedDevices.length < targetNames.length) {
    await scanDevicesViaMacDnsSd();
    matchedDevices = findFromCache();
  }

  if (matchedDevices.length === 0) {
    logger.warn(
      "GoogleCast",
      `所有網卡區網內均找不到符合 [${targetNames.join(", ")}] 的 Google Cast 設備`,
    );
    return { broadcasted: 0 };
  }

  const ext = contentType === "audio/mpeg" ? "mp3" : "m4a";
  const fileId = `cast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
  castMediaMap.set(fileId, { filePath: audioFilePath, contentType });

  try {
    const results = await Promise.allSettled(
      matchedDevices.map((dev) => {
        const localIp = matchLocalIpForTarget(dev.ip);
        const mediaUrl = `http://${localIp}:${port}/${fileId}`;
        return castAudioUrlToDevice(dev, mediaUrl, contentType);
      }),
    );

    const successCount = results.filter((r) => r.status === "fulfilled").length;
    results.forEach((r, idx) => {
      if (r.status === "rejected") {
        logger.warn(
          "GoogleCast",
          `投射至 [${matchedDevices[idx].name}] 失敗: ${r.reason?.message}`,
        );
        // 若快取 IP 失效，清除該項以便下次自動重新掃描
        deviceCache.delete(matchedDevices[idx].name.toLowerCase());
      }
    });

    return {
      broadcasted: successCount,
      devices: matchedDevices.map((d) => d.name),
    };
  } finally {
    setTimeout(() => {
      castMediaMap.delete(fileId);
    }, 5000);
  }
}

// 模組載入後 2 秒自動預熱掃描全網卡 Cast 設備並快取 IP，確保首次 /say 零延遲
if ((process.env.GOOGLE_CAST_DEVICES || "").trim()) {
  setTimeout(() => {
    ensureCastMediaServer();
    scanDevicesViaMacDnsSd().catch(() => {});
  }, 2000);
}

module.exports = {
  broadcastAudioToGoogleCast,
  scanDevicesViaMacDnsSd,
};
