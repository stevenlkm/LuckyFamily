const net = require("net");
const logger = require("./logger");

let warnedRedisDown = false;

function getRedisConfig() {
  const urlStr = (process.env.REDIS_URL || "").trim();
  if (urlStr) {
    try {
      const parsed = new URL(urlStr);
      const dbStr = (parsed.pathname || "").replace(/^\//, "");
      return {
        host: parsed.hostname || "127.0.0.1",
        port: parseInt(parsed.port || "6379", 10),
        password: parsed.password ? decodeURIComponent(parsed.password) : null,
        db: dbStr ? parseInt(dbStr, 10) : 0,
      };
    } catch (e) {
      logger.warn("RedisClient", `REDIS_URL 解析失敗，改用預設設定: ${e.message}`);
    }
  }

  return {
    host: (process.env.REDIS_HOST || "127.0.0.1").trim(),
    port: parseInt(process.env.REDIS_PORT || "6379", 10),
    password: process.env.REDIS_PASSWORD || null,
    db: parseInt(process.env.REDIS_DB || "0", 10),
  };
}

function encodeRespCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    const byteLen = Buffer.byteLength(str, "utf8");
    out += `$${byteLen}\r\n${str}\r\n`;
  }
  return out;
}

function parseRespReply(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;

  const line = buf.slice(offset + 1, lineEnd).toString("utf8");
  if (prefix === "+") return { value: line, nextOffset: lineEnd + 2 };
  if (prefix === "-") return { error: line, nextOffset: lineEnd + 2 };
  if (prefix === ":") return { value: parseInt(line, 10), nextOffset: lineEnd + 2 };
  if (prefix === "$") {
    const len = parseInt(line, 10);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const start = lineEnd + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.slice(start, end).toString("utf8"), nextOffset: end + 2 };
  }
  return null;
}

function sendRedisPipeline(commands) {
  const cfg = getRedisConfig();
  return new Promise((resolve) => {
    let settled = false;
    let buffer = Buffer.alloc(0);
    const results = [];
    const socket = net.createConnection({ host: cfg.host, port: cfg.port });

    const finish = (res, errMsg = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (errMsg && !warnedRedisDown) {
        warnedRedisDown = true;
        logger.warn("RedisClient", `Redis 連線異常 (${cfg.host}:${cfg.port})，自動降級使用記憶體去重: ${errMsg}`);
      } else if (!errMsg && warnedRedisDown) {
        warnedRedisDown = false;
        logger.info("RedisClient", `Redis (${cfg.host}:${cfg.port}) 已恢復連線`);
      }
      resolve(res);
    };

    socket.setTimeout(1500);
    socket.on("timeout", () => finish(null, "連線逾時"));
    socket.on("error", (err) => finish(null, err.message));

    const pipeline = [];
    if (cfg.password) pipeline.push(["AUTH", cfg.password]);
    if (cfg.db > 0) pipeline.push(["SELECT", String(cfg.db)]);
    const authCount = pipeline.length;
    pipeline.push(...commands);

    socket.on("connect", () => {
      const payload = pipeline.map(encodeRespCommand).join("");
      socket.write(payload);
    });

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      let offset = 0;
      while (results.length < pipeline.length) {
        const parsed = parseRespReply(buffer, offset);
        if (!parsed) break;
        results.push(parsed);
        offset = parsed.nextOffset;
      }
      if (results.length >= pipeline.length) {
        const cmdResults = results.slice(authCount);
        finish(cmdResults);
      }
    });
  });
}

async function get(key) {
  const res = await sendRedisPipeline([["GET", key]]);
  if (!res || !res[0] || res[0].error) return null;
  return res[0].value;
}

async function set(key, value, ttlSeconds = 172800) {
  const args = ttlSeconds > 0
    ? ["SET", key, String(value), "EX", String(ttlSeconds)]
    : ["SET", key, String(value)];
  const res = await sendRedisPipeline([args]);
  if (!res || !res[0] || res[0].error) return false;
  return res[0].value === "OK";
}

module.exports = {
  get,
  set,
};
