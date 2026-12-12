const http = require("http");
const os = require("os");
const fs = require("fs");
const { execFile } = require("child_process");
const { Client, DefaultMediaReceiver } = require("castv2-client");
const logger = require("./logger");

const castMediaMap = new Map();
const deviceCache = new Map();

let mediaServer = null;
let mediaServerPort = null;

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

function matchLocalIpForTarget(targetIp) {
  const lanIps = getAllLocalLanIps();
  if (lanIps.length === 0) return "127.0.0.1";

  const targetPrefix = targetIp.split(".").slice(0, 3).join(".");
  const sameSubnet = lanIps.find((i) =>
    i.address.startsWith(targetPrefix + "."),
  );
  if (sameSubnet) return sameSubnet.address;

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
      "Content-Disposition": "inline",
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

function scanDevicesViaMacDnsSd() {
  return new Promise((resolve) => {
    const instances = new Set();
    const browseProc = execFile("dns-sd", ["-B", "_googlecast._tcp", "local."]);

    browseProc.stdout.on("data", (data) => {
      const lines = data.toString().split("\n");
      for (const line of lines) {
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

      const fnMatch = output.match(/fn=(.+?)(?=\s+[a-z]{1,4}=|$)/i);
      const hostMatch = output.match(/can be reached at\s+([^\s:]+):(\d+)/);

      if (hostMatch) {
        const hostname = hostMatch[1].replace(/\.$/, "");
        const port = parseInt(hostMatch[2], 10) || 8009;
        const friendlyName = fnMatch
          ? fnMatch[1].replace(/\\032/g, " ").replace(/\\\s/g, " ").trim()
          : instanceName.replace(/\\032/g, " ").replace(/\\\s/g, " ").trim();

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

/**
 * 第一階段：連線至單一 Cast 設備並以 autoplay: false 預載緩衝音訊，就緒後回傳控制器 (startPlay 與 donePromise)
 */
function prepareCastDevice(device, mediaUrl, contentType = "audio/mpeg") {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let isClosed = false;
    let isPrepared = false;
    let resolveFinished;
    let rejectFinished;

    const donePromise = new Promise((res, rej) => {
      resolveFinished = res;
      rejectFinished = rej;
    });

    const cleanupClient = (err) => {
      if (isClosed) return;
      isClosed = true;
      try {
        client.close();
      } catch (e) {}
      if (!isPrepared) {
        reject(err || new Error(`設備 ${device.name} 預載失敗`));
      } else if (err) {
        rejectFinished(err);
      } else {
        resolveFinished();
      }
    };

    // 單台設備握手 + 預載超時上限 4 秒 (避免離線設備拖慢全屋齊發)
    const connectTimeout = setTimeout(() => {
      cleanupClient(new Error(`連接/預載 ${device.name} (${device.ip}) 超時`));
    }, 4000);

    // 播放完成安全上限 45 秒
    let playTimeout = null;

    client.connect({ host: device.ip, port: device.port }, () => {
      client.launch(DefaultMediaReceiver, (err, player) => {
        if (err) {
          clearTimeout(connectTimeout);
          return cleanupClient(err);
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

        // 先設 autoplay: false 預載入緩衝區，不偷跑發聲
        player.load(media, { autoplay: false }, (loadErr) => {
          clearTimeout(connectTimeout);
          if (loadErr) {
            return cleanupClient(loadErr);
          }

          isPrepared = true;

          player.on("status", (status) => {
            if (
              status &&
              status.playerState === "IDLE" &&
              status.idleReason === "FINISHED"
            ) {
              if (playTimeout) clearTimeout(playTimeout);
              cleanupClient(null);
            }
          });

          // 回傳齊發觸發函數，等所有設備預載完畢後同一毫秒呼叫
          const startPlay = () => {
            playTimeout = setTimeout(() => {
              cleanupClient(new Error(`播放 ${device.name} 超時`));
            }, 45000);

            player.play((playErr) => {
              if (playErr) {
                if (playTimeout) clearTimeout(playTimeout);
                cleanupClient(playErr);
              }
            });
          };

          resolve({
            device,
            startPlay,
            donePromise,
          });
        });
      });
    });

    client.on("error", (err) => {
      clearTimeout(connectTimeout);
      if (playTimeout) clearTimeout(playTimeout);
      cleanupClient(err);
    });
  });
}

/**
 * 兩階段全屋齊發廣播：
 * 1. 所有 GOOGLE_CAST_DEVICES 並行預載緩衝 (靜音待命)
 * 2. 全員就緒後同一毫秒齊發 player.play() + 觸發 onReadyToPlay() 同步開啟本機喇叭
 */
async function broadcastAudioToGoogleCast(
  audioFilePath,
  contentType = "audio/mpeg",
  onReadyToPlay = null,
) {
  const rawDevices = (process.env.GOOGLE_CAST_DEVICES || "").trim();
  if (!rawDevices) {
    if (typeof onReadyToPlay === "function") onReadyToPlay();
    return { broadcasted: 0 };
  }

  const targetNames = rawDevices
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (targetNames.length === 0) {
    if (typeof onReadyToPlay === "function") onReadyToPlay();
    return { broadcasted: 0 };
  }

  const port = ensureCastMediaServer();

  let matchedDevices = [];
  const findFromCache = () => {
    const list = [];
    for (const target of targetNames) {
      const tLow = target.toLowerCase();
      for (const [key, dev] of deviceCache.entries()) {
        if (key === tLow || key.includes(tLow) || tLow.includes(key)) {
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
    if (typeof onReadyToPlay === "function") onReadyToPlay();
    return { broadcasted: 0 };
  }

  const ext = contentType === "audio/mpeg" ? "mp3" : "m4a";
  const fileId = `cast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
  castMediaMap.set(fileId, { filePath: audioFilePath, contentType });

  try {
    // 第一階段：並行對所有設備執行連線與預載緩衝 (靜音狀態)
    const prepResults = await Promise.allSettled(
      matchedDevices.map((dev) => {
        const localIp = matchLocalIpForTarget(dev.ip);
        const mediaUrl = `http://${localIp}:${port}/${fileId}`;
        return prepareCastDevice(dev, mediaUrl, contentType);
      }),
    );

    const readyControllers = [];
    prepResults.forEach((r, idx) => {
      if (r.status === "fulfilled") {
        readyControllers.push(r.value);
      } else {
        logger.warn(
          "GoogleCast",
          `設備 [${matchedDevices[idx].name}] 預載略過: ${r.reason?.message}`,
        );
        deviceCache.delete(matchedDevices[idx].name.toLowerCase());
      }
    });

    if (readyControllers.length === 0) {
      if (typeof onReadyToPlay === "function") onReadyToPlay();
      return { broadcasted: 0 };
    }

    // 第二階段：所有已就緒 Cast 設備同一毫秒齊發播放，並通知本機喇叭同步開聲！
    logger.info(
      "GoogleCast",
      `🔊 全屋同步齊發廣播 -> [${readyControllers.map((c) => c.device.name).join(", ")}]`,
    );
    readyControllers.forEach((c) => c.startPlay());
    if (typeof onReadyToPlay === "function") onReadyToPlay();

    // 等待全部設備播放完畢
    const playResults = await Promise.allSettled(
      readyControllers.map((c) => c.donePromise),
    );
    const successCount = playResults.filter(
      (r) => r.status === "fulfilled",
    ).length;

    return {
      broadcasted: successCount,
      devices: readyControllers.map((c) => c.device.name),
    };
  } finally {
    if (typeof onReadyToPlay === "function") onReadyToPlay();
    setTimeout(() => {
      castMediaMap.delete(fileId);
    }, 5000);
  }
}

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
