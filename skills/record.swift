import Foundation
import AVFoundation

setbuf(stdout, nil)

let args = CommandLine.arguments
guard args.count >= 3 else {
    fputs("Usage: record_bin <output_path> <max_seconds> [silence_stop_sec] [no_speech_timeout_sec]\n", stderr)
    exit(1)
}

let outputPath = args[1]
let maxSeconds = Double(args[2]) ?? 60.0
// 預設連續靜音 2.5 秒自動結束；若傳入 0 則退回固定秒數模式
let silenceStopSec = args.count >= 4 ? (Double(args[3]) ?? 2.5) : 2.5
// 開頭完全無人說話超時秒數 (預設 8.0 秒)
let noSpeechTimeoutSec = args.count >= 5 ? (Double(args[4]) ?? 8.0) : 8.0

let outputURL = URL(fileURLWithPath: outputPath)
let audioEngine = AVAudioEngine()
let inputNode = audioEngine.inputNode
let recordingFormat = inputNode.outputFormat(forBus: 0)

guard recordingFormat.sampleRate > 0 else {
    fputs("ERROR: No valid microphone input device detected.\n", stderr)
    exit(1)
}

let settings: [String: Any] = [
    AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
    AVSampleRateKey: recordingFormat.sampleRate,
    AVNumberOfChannelsKey: recordingFormat.channelCount,
    AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue
]

var audioFile: AVAudioFile?
do {
    audioFile = try AVAudioFile(forWriting: outputURL, settings: settings)
} catch {
    fputs("ERROR: Failed to create audio file: \(error.localizedDescription)\n", stderr)
    exit(1)
}

let env = ProcessInfo.processInfo.environment
let startTime = Date()
var lastSpeechTime = Date()
var hasDetectedSpeech = false
var isStopping = false
// 人聲 RMS 能量門檻 (預設調低至 0.008 提升遠距收音靈敏度，可透過 VAD_SPEECH_THRESHOLD 微調)
let speechThreshold: Float = max(0.001, Float(env["VAD_SPEECH_THRESHOLD"] ?? "") ?? 0.008)

func finishRecording(reason: String) {
    if isStopping { return }
    isStopping = true

    let actualDuration = Date().timeIntervalSince(startTime)
    audioEngine.stop()
    inputNode.removeTap(onBus: 0)
    audioFile = nil // 確保 AAC 檔案標頭與緩衝區完整寫入磁碟

    print(String(format: "RECORD_DONE|DURATION:%.1f|SPEECH:%@|REASON:%@", actualDuration, hasDetectedSpeech ? "true" : "false", reason))
    exit(0)
}

inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
    if isStopping { return }

    do {
        try audioFile?.write(from: buffer)
    } catch {
        fputs("ERROR: Audio write error: \(error.localizedDescription)\n", stderr)
    }

    // 計算目前音訊區塊的 RMS 音量能量
    if let channelData = buffer.floatChannelData?[0] {
        let frameLength = Int(buffer.frameLength)
        if frameLength > 0 {
            var sumSquares: Float = 0.0
            for i in 0..<frameLength {
                let sample = channelData[i]
                sumSquares += sample * sample
            }
            let rms = sqrt(sumSquares / Float(frameLength))
            if rms >= speechThreshold {
                hasDetectedSpeech = true
                lastSpeechTime = Date()
            }
        }
    }
}

do {
    audioEngine.prepare()
    try audioEngine.start()
    print("RECORDING_STARTED")

    // 每 0.25 秒檢查一次 VAD 語音活動狀態
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
        if isStopping { return }

        let now = Date()
        let elapsed = now.timeIntervalSince(startTime)
        let silenceDuration = now.timeIntervalSince(lastSpeechTime)

        // 1. 達到最大錄音時間上限
        if elapsed >= maxSeconds {
            finishRecording(reason: "MAX_DURATION")
            return
        }

        // 若啟用智能 VAD (silenceStopSec > 0)
        if silenceStopSec > 0 {
            // 2. 開頭無人講嘢超時 (避免白等)
            if !hasDetectedSpeech && noSpeechTimeoutSec > 0 && elapsed >= noSpeechTimeoutSec {
                finishRecording(reason: "NO_SPEECH")
                return
            }

            // 3. 已經講過嘢，且連續靜音超過設定秒數 (至少錄滿 2.5 秒)
            if hasDetectedSpeech && elapsed >= 2.5 && silenceDuration >= silenceStopSec {
                finishRecording(reason: "SILENCE_AFTER_SPEECH")
                return
            }
        }
    }

    RunLoop.main.run()
} catch {
    fputs("ERROR: AudioEngine failed to start: \(error.localizedDescription)\n", stderr)
    exit(1)
}