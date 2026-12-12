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
 * 透過 CastV2 協議將音訊 URL 推播至單一設備，並於設備開始播放 (PLAYING) 時觸發 onPlaybackStarted 同步信號
 */
function castAudioUrlToDevice(
  device,
  mediaUrl,
  contentType = "audio/mpeg",
  onPlaybackStarted = null,
) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let startedSignaled = false;

    const triggerStartSignal = () => {
      if (!startedSignaled) {
        startedSignaled = true;
        if (typeof onPlaybackStarted === "function") onPlaybackStarted();
      }
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      triggerStartSignal();
      try {
        client.close();
      } catch (e) {}
      if (err) reject(err);
      else resolve();
    };

    // 長句安全超時上限 45 秒，避免長語音講到一半被斷開
    const timeoutTimer = setTimeout(() => {
      finish(new Error(`連接或播放 ${device.name} (${device.ip}) 超時`));
    }, 45000);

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
            `🔊 已連接並載入串流至 [${device.name}] (${device.ip})`,
          );

          player.on("status", (status) => {
            if (!status) return;
            // 當 Chromecast 真正進入 PLAYING 狀態時，立刻通知本機喇叭同步開聲！
            if (status.playerState === "PLAYING") {
              triggerStartSignal();
            }
            if (
              status.playerState === "IDLE" &&
              status.idleReason === "FINISHED"
            ) {
              clearTimeout(timeoutTimer);
              finish(null);
            }
          });

          // 備援：若狀態事件延遲，load 成功後 350ms 亦觸發同步信號
          setTimeout(triggerStartSignal, 350);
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
 * 將本地 MP3 音訊檔推播至所有 GOOGLE_CAST_DEVICES，並支援 onReadyToPlay 同步起播回調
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

  let readyFired = false;
  const fireOnceReady = () => {
    if (!readyFired) {
      readyFired = true;
      if (typeof onReadyToPlay === "function") onReadyToPlay();
    }
  };

  // 安全保底：最多等 3 秒 Cast 握手，逾時亦先讓本機開聲
  const fallbackReadyTimer = setTimeout(fireOnceReady, 3000);

  try {
    const results = await Promise.allSettled(
      matchedDevices.map((dev) => {
        const localIp = matchLocalIpForTarget(dev.ip);
        const mediaUrl = `http://${localIp}:${port}/${fileId}`;
        return castAudioUrlToDevice(dev, mediaUrl, contentType, () => {
          clearTimeout(fallbackReadyTimer);
          fireOnceReady();
        });
      }),
    );

    const successCount = results.filter((r) => r.status === "fulfilled").length;
    results.forEach((r, idx) => {
      if (r.status === "rejected") {
        logger.warn(
          "GoogleCast",
          `投射至 [${matchedDevices[idx].name}] 失敗: ${r.reason?.message}`,
        );
        deviceCache.delete(matchedDevices[idx].name.toLowerCase());
      }
    });

    return {
      broadcasted: successCount,
      devices: matchedDevices.map((d) => d.name),
    };
  } finally {
    clearTimeout(fallbackReadyTimer);
    fireOnceReady();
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
