const { parentPort, workerData } = require('worker_threads');
const { exec, execFile, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { filePath, ollamaHost, ollamaModel, contextPrompt, replyMode } = workerData;

function expandHome(targetPath) {
  if (!targetPath) return '';
  const trimmed = targetPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveExecutable(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const expanded = expandHome(candidate);
    if (expanded.includes('/')) {
      if (fs.existsSync(expanded)) return expanded;
    } else {
      try {
        const found = execFileSync('which', [expanded], {
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000
        }).toString().trim();
        if (found) return found;
      } catch (e) {}
    }
  }
  return null;
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        return reject(error);
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * 優先嘗試本機原生 C++ whisper.cpp (Metal GPU 加速)
 */
async function transcribeWithWhisperCpp(audioPath) {
  const customBin = (process.env.WHISPER_CPP_BIN || '').trim();
  const binPath = resolveExecutable([
    customBin,
    '/opt/homebrew/bin/whisper-cli',
    '/usr/local/bin/whisper-cli',
    'whisper-cli'
  ]);
  if (!binPath) return null;

  const modelPath = expandHome(
    process.env.WHISPER_CPP_MODEL || '~/.local/share/whisper/ggml-base.bin'
  );
  if (!modelPath || !fs.existsSync(modelPath)) {
    console.warn(`whisper-cli 已找到 (${binPath})，但找不到模型檔: ${modelPath}，降級使用 Python whisper`);
    return null;
  }

  const ffmpegBin = resolveExecutable([
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg'
  ]);
  if (!ffmpegBin) {
    console.warn('找不到 ffmpeg，無法轉檔為 16kHz WAV，降級使用 Python whisper');
    return null;
  }

  const tmpWavPath = path.join(
    os.tmpdir(),
    `whisper_16k_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.wav`
  );

  try {
    await execFileAsync(
      ffmpegBin,
      ['-y', '-i', audioPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', tmpWavPath],
      { timeout: 30000 }
    );

    const { stdout } = await execFileAsync(
      binPath,
      ['-m', modelPath, '-f', tmpWavPath, '-l', 'auto', '-nt'],
      { timeout: 120000 }
    );

    const text = (stdout || '').trim();
    if (text) return text;

    console.warn('whisper-cli 輸出為空，降級使用 Python whisper');
    return null;
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    console.warn(`whisper-cli 轉寫失敗，降級使用 Python whisper: ${detail}`);
    return null;
  } finally {
    if (fs.existsSync(tmpWavPath)) {
      try {
        fs.unlinkSync(tmpWavPath);
      } catch (e) {}
    }
  }
}

/**
 * 自動尋找 macOS 上 Python whisper 執行檔路徑或退回指令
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
 * 優先使用原生 C++ whisper.cpp (whisper-cli)，失敗或未安裝則安全降級至 Python whisper
 */
async function transcribeAudio(audioPath) {
  const cppText = await transcribeWithWhisperCpp(audioPath);
  if (cppText) return cppText;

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

function normalizeKeepAlive(raw) {
  const val = String(raw ?? '30m').trim();
  if (!val) return '30m';
  if (/^-?\d+$/.test(val)) return Number(val);
  if (/^\d+(?:\.\d+)?(ns|us|µs|ms|s|m|h)$/.test(val)) return val;
  console.warn(`[aiWorker] OLLAMA_KEEP_ALIVE 格式無效 (${val})，已退回預設 '30m'`);
  return '30m';
}

async function requestOllamaGenerate(baseUrl, payload) {
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    const detail = errBody ? errBody.trim() : '(empty body)';
    const err = new Error(`Ollama API 錯誤 (HTTP ${response.status}, model=${payload.model}): ${detail}`);
    err.status = response.status;
    err.body = detail;
    throw err;
  }

  return response.json();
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

  const baseUrl = String(ollamaHost || 'http://localhost:11434').trim().replace(/\/+$/, '');
  const modelName = String(ollamaModel || '').trim();
  const ollamaThink =
    String(process.env.OLLAMA_THINK || 'false').trim().toLowerCase() === 'true';
  const keepAlive = normalizeKeepAlive(process.env.OLLAMA_KEEP_ALIVE);

  const defaultPredict = mode === 'voice_reply' ? 256 : 1024;
  const rawPredict = Number(
    mode === 'voice_reply'
      ? (process.env.OLLAMA_VOICE_NUM_PREDICT ?? defaultPredict)
      : (process.env.OLLAMA_NUM_PREDICT ?? defaultPredict)
  );
  const numPredict = Number.isFinite(rawPredict) && rawPredict > 0 ? Math.floor(rawPredict) : defaultPredict;

  const rawTemp = Number(process.env.OLLAMA_TEMPERATURE ?? 0.7);
  const temperature = Number.isFinite(rawTemp) && rawTemp >= 0 ? rawTemp : 0.7;

  const primaryPayload = {
    model: modelName,
    prompt: String(prompt),
    stream: false,
    think: Boolean(ollamaThink),
    keep_alive: keepAlive,
    options: {
      num_predict: numPredict,
      temperature
    }
  };

  try {
    const data = await requestOllamaGenerate(baseUrl, primaryPayload);
    return data.response;
  } catch (err) {
    if (!err.status) throw err;

    console.error(`[aiWorker] Ollama 請求失敗，準備降級重試: ${err.message}`);
    const fallbackPayload = {
      model: modelName,
      prompt: String(prompt),
      stream: false,
      think: false,
      options: {
        num_predict: numPredict,
        temperature
      }
    };

    try {
      const retryData = await requestOllamaGenerate(baseUrl, fallbackPayload);
      return retryData.response;
    } catch (retryErr) {
      console.error(`[aiWorker] Ollama 降級重試仍失敗: ${retryErr.message}`);
      throw new Error(`${retryErr.message} (初次錯誤: ${err.message})`);
    }
  }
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