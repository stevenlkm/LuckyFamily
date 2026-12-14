const { parentPort, workerData } = require("worker_threads");

const { mode, calendarName, events, ollamaHost, ollamaModel } = workerData;

/**
 * 呼叫本地 Ollama API 分析行事曆行程並生成時間提示建議
 */
async function analyzeEventsWithOllama() {
  const nowStr = new Date().toLocaleString("zh-HK", {
    timeZone: "Asia/Hong_Kong",
  });
  const eventsJson = JSON.stringify(events, null, 2);

  let prompt = `你是一個精明貼心的香港家居/個人時間管理 AI 助手。現在香港時間是：${nowStr}。\n`;
  prompt += `以下是從 Mac 行事曆【${calendarName}】讀取到的行程資料 (JSON)：\n${eventsJson}\n\n`;

  if (mode === "upcoming") {
    prompt += `這是一個【即將開始的行程臨近提醒】！請用繁體中文/地道廣東話，簡潔有力地提供以下內容：
⏰ **即將開始行程提醒：**
[點出行程名稱、開始時間、仲有幾多分鐘開始，以及地點]

🎒 **AI 貼心準備與時間建議：**
[根據行程標題、地點或備註，提供 1-2 個具體實用的出門、交通或物資準備建議，語氣自然親切]

最後請另起兩行，嚴格使用以下標籤分別輸出一句適合喇叭直接朗讀的純口語中英雙語提醒（禁止 Emoji、Markdown 符號及括號）：
[VOICE_ZH]: <地道廣東話語音提醒，1-2 句>
[VOICE_EN]: <Natural English voice reminder, 1-2 sentences>`;
  } else {
    prompt += `這是一個【行事曆行程總覽與時間規劃分析】！請用繁體中文/地道廣東話提供以下內容：
📅 **行事曆【${calendarName}】未來行程重點：**
[按時間順序列出各個行程及時間，標註全天或具體時段]

🧠 **Ollama 時間管理與衝突/準備分析：**
[檢查行程之間時間會否太趕、有冇交通時間風險，並提供今日整體時間分配或準備建議]

最後請另起兩行，嚴格使用以下標籤分別輸出一句適合喇叭直接朗讀的純口語中英雙語晨早簡報（禁止 Emoji、Markdown 符號及括號）：
[VOICE_ZH]: <地道廣東話行程語音簡報，1-2 句>
[VOICE_EN]: <Natural English calendar summary for voice, 1-2 sentences>`;
  }

  const response = await fetch(`${ollamaHost}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: ollamaModel,
      prompt: prompt,
      stream: false,
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Ollama API 連線失敗 (HTTP ${response.status})。請確認 Ollama 服務已啟動。`,
    );
  }

  const data = await response.json();
  const raw = String(data.response || "").trim();

  const zhMatch = raw.match(/\[VOICE_ZH\]\s*[:：]\s*(.+)/i);
  const enMatch = raw.match(/\[VOICE_EN\]\s*[:：]\s*(.+)/i);
  const voiceZh = zhMatch ? zhMatch[1].replace(/[*_`]/g, "").trim() : "";
  const voiceEn = enMatch ? enMatch[1].replace(/[*_`]/g, "").trim() : "";

  const cleanAnalysis = raw
    .replace(/^\[VOICE_ZH\]\s*[:：].*$/gim, "")
    .replace(/^\[VOICE_EN\]\s*[:：].*$/gim, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    analysis: cleanAnalysis || raw,
    voiceZh,
    voiceEn,
  };
}

(async () => {
  try {
    const result = await analyzeEventsWithOllama();
    parentPort.postMessage({
      success: true,
      analysis: result.analysis,
      voiceZh: result.voiceZh,
      voiceEn: result.voiceEn,
    });
  } catch (err) {
    parentPort.postMessage({
      success: false,
      error: err.message,
    });
  }
})();
