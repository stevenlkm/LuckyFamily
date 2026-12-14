const { parentPort, workerData } = require('worker_threads');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { filePath, ollamaHost, ollamaModel, contextPrompt, replyMode } = workerData;

/**
 * 自動尋找 macOS 上 whisper 執行檔路徑或退回指令
 */
function getWhisperCmd(audioPath) {
  const home = os.homedir();
  const possiblePaths = [
    path.join(home, 'Library/Python/3.9/bin/whisper'),
    path.join(home, 'Library/Python/3.10/bin/whisper'),
    path.join(home, 'Library/Python/3.11/bin/whisper'),
    path.join(home, 'Library/Python/3.12/bin/whisper'),
    '/opt/homebrew/bin/whisper',
    '/usr/local/bin/whisper'
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return `"${p}" "${audioPath}" --language Cantonese --output_format txt --output_dir "/tmp"`;
    }
  }

  // 若未找到獨立 bin，退回使用 python3 -m whisper
  return `python3 -m whisper "${audioPath}" --language Cantonese --output_format txt --output_dir "/tmp"`;
}

/**
 * 第一階段：語音轉文字 (STT - Speech to Text)
 */
function transcribeAudio(audioPath) {
  return new Promise((resolve) => {
    const cmd = getWhisperCmd(audioPath);

    // 執行 Whisper STT 轉寫 (時長給予 120 秒超時)
    exec(cmd, { timeout: 120000 }, (error, stdout, stderr) => {
      const parsedPath = path.parse(audioPath);
      const txtPath = path.join('/tmp', `${parsedPath.name}.txt`);

      if (fs.existsSync(txtPath)) {
        try {
          const text = fs.readFileSync(txtPath, 'utf8').trim();
          fs.unlinkSync(txtPath);
          if (text) return resolve(text);
        } catch (e) {}
      }

      console.error('Whisper STT 執行失敗或無文字:', stderr || error?.message || stdout);
      resolve(null);
    });
  });
}

/**
 * 第二階段：呼叫本地 Ollama API 結合廣播上下文進行對話脈絡分析
 */
async function analyzeWithOllama(transcribedText, context, mode = 'analysis') {
  let prompt = '';

  if (mode === 'voice_reply') {
    prompt = `你是「Lucky AI」家居智能管家。現場家人剛剛透過咪高風對你說話，請直接以「自然口語第一人稱管家」身分簡短回答。\n\n`;
    if (context) {
      prompt += `【喚醒情境】：${context}\n\n`;
    }
    prompt += `【家人剛剛說的內容】：\n"${transcribedText}"\n\n`;
    prompt += `【嚴格回覆要求】：
1. 直接以第一人稱口語（廣東話為主，若對方講英文則用英文）回答問題或回應請求。
2. 嚴禁輸出分析報告格式、標題（如「對話總結」、「建議回應」）、免責聲明、Markdown 符號或「1. ... 2. ...」選項清單。
3. 字數嚴格控制在 1 至 2 句精簡口語之內，適合直接經喇叭讀出。`;
  } else {
    prompt = `你是一個廣東話/英文家居智能語音助手。請分析以下現場對話與錄音轉寫文字：\n\n`;

    if (context) {
      prompt += `【系統先前廣播內容 (/say)】：\n"${context}"\n\n`;
    }

    prompt += `【現場錄音轉寫內容】：\n"${transcribedText}"\n\n`;

    prompt += `請結合系統廣播與現場回應，以繁體中文/廣東話提供以下格式的回應：
🗣️ **對話總結（廣播與現場回應）：**
[結合系統廣播內容與現場回應進行精簡總結]

💡 **建議回應/下一步行動：**
[根據上下文脈絡提供 1-2 個建議的回應語句或應對行動]`;
  }

  const ollamaThink =
    String(process.env.OLLAMA_THINK || 'false').trim().toLowerCase() === 'true';
  const keepAlive = (process.env.OLLAMA_KEEP_ALIVE || '30m').trim() || '30m';
  const numPredict =
    mode === 'voice_reply'
      ? parseInt(process.env.OLLAMA_VOICE_NUM_PREDICT || '256', 10) || 256
      : parseInt(process.env.OLLAMA_NUM_PREDICT || '1024', 10) || 1024;

  const response = await fetch(`${ollamaHost}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ollamaModel,
      prompt: prompt,
      stream: false,
      think: ollamaThink,
      keep_alive: keepAlive,
      options: {
        num_predict: numPredict
      }
    })
  });

  if (!response.ok) {
    throw new Error(`Ollama API 連線失敗 (HTTP ${response.status})。請確認 Ollama 已啟動且已下載 ${ollamaModel} 模型。`);
  }

  const data = await response.json();
  return data.response;
}

/**
 * Worker 線程執行主入口
 */
(async () => {
  try {
    // 1. 執行 STT
    const transcribedText = await transcribeAudio(filePath);

    if (!transcribedText) {
      parentPort.postMessage({
        success: false,
        error: `無法進行語音轉寫。💡 請先喺 Mac Terminal 執行 \`python3 -m pip install openai-whisper\` 完成安裝。`
      });
      return;
    }

    // 2. 呼叫 Ollama 分析 (帶入廣播上下文與回覆模式)
    const aiAnalysis = await analyzeWithOllama(transcribedText, contextPrompt, replyMode);

    parentPort.postMessage({
      success: true,
      transcription: transcribedText,
      analysis: aiAnalysis
    });

  } catch (err) {
    parentPort.postMessage({
      success: false,
      error: err.message
    });
  }
})();