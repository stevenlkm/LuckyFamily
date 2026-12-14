import Foundation
import AVFoundation
import Speech
import CoreAudio

setbuf(stdout, nil)

let args = CommandLine.arguments
let env = ProcessInfo.processInfo.environment
let wakePhrase = (args.count > 1 ? args[1] : (env["WAKEWORD_PHRASE"] ?? "lucky ai"))
    .lowercased()
    .trimmingCharacters(in: .whitespacesAndNewlines)

// 可透過環境變數覆蓋/擴充參數，保留高靈敏度安全預設值
let micBufferSize = AVAudioFrameCount(UInt32(env["WAKEWORD_BUFFER_SIZE"] ?? "") ?? 1024)
let inputGain = max(0.5, min(4.0, Float(env["WAKEWORD_INPUT_GAIN"] ?? "") ?? 1.5))
let rmsThreshold = max(0.0, Float(env["WAKEWORD_RMS_THRESHOLD"] ?? "") ?? 0.0)
let restartIntervalSec = max(10.0, Double(env["WAKEWORD_RESTART_INTERVAL_SEC"] ?? "") ?? 45.0)
let errorRetryDelaySec = max(0.05, (Double(env["WAKEWORD_ERROR_RETRY_MS"] ?? "") ?? 250.0) / 1000.0)
let recognizerLocale = (env["WAKEWORD_LOCALE"] ?? "en-US").trimmingCharacters(in: .whitespacesAndNewlines)
let requireAI = (env["WAKEWORD_REQUIRE_AI"] ?? "true")
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .lowercased() != "false"

let luckyVariants = [
    "lucky",
    "locky",
    "loki",
    "looky",
    "laki",
    "la ki",
    "la key",
    "luckily",
    "樂奇",
    "拉奇",
    "六奇",
    "勒奇",
    "落奇",
    "樂其",
    "拉其",
    "六其",
    "阿奇"
]

let aiVariants = [
    "a.i.",
    "a.i",
    "a i",
    "ai",
    "eye",
    "ay",
    "ei",
    "hi",
    "hey",
    "i",
    "愛",
    "哀",
    "矮",
    "唉",
    "阿",
    "哎",
    "挨",
    "艾"
]

let extraVariants = (env["WAKEWORD_EXTRA_VARIANTS"] ?? "")
    .split(separator: ",")
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    .filter { !$0.isEmpty }

// 強制 Apple SFSpeechRecognizer 優先辨識 Lucky AI 4 個音節與常用粵語音譯
let contextualHints: [String] = {
    var seen = Set<String>()
    let base = ["Lucky AI", "Lucky", "AI", "拉奇", "樂奇", wakePhrase] + extraVariants
    return base.filter { item in
        let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return seen.insert(trimmed.lowercased()).inserted
    }
}()

func isASCIIWord(_ text: String) -> Bool {
    return text.range(of: "^[a-z0-9\\s\\.]+$", options: .regularExpression) != nil
}

func buildPartPattern(_ part: String, boundaryStart: Bool, boundaryEnd: Bool) -> String {
    let escaped = NSRegularExpression.escapedPattern(for: part)
    let prefix = (boundaryStart && isASCIIWord(part)) ? "(?<![a-z0-9])" : ""
    let suffix = (boundaryEnd && isASCIIWord(part)) ? "(?![a-z0-9])" : ""
    return "\(prefix)\(escaped)\(suffix)"
}

let wakeRegexes: [NSRegularExpression] = {
    var patterns: [String] = []
    let luckyGroup = luckyVariants
        .sorted { $0.count > $1.count }
        .map { buildPartPattern($0, boundaryStart: true, boundaryEnd: false) }
        .joined(separator: "|")
    let aiGroup = aiVariants
        .sorted { $0.count > $1.count }
        .map { buildPartPattern($0, boundaryStart: false, boundaryEnd: true) }
        .joined(separator: "|")

    // 允許 Lucky 與 AI 之間有空格、標點或連讀
    patterns.append("(?:\(luckyGroup))[\\s\\p{P}]*(?:\(aiGroup))")

    if !requireAI {
        let luckyOnlyGroup = luckyVariants
            .sorted { $0.count > $1.count }
            .map { buildPartPattern($0, boundaryStart: true, boundaryEnd: true) }
            .joined(separator: "|")
        patterns.append("(?:\(luckyOnlyGroup))")
    }

    var customPhrases = extraVariants
    if wakePhrase != "lucky ai" && !wakePhrase.isEmpty {
        customPhrases.append(wakePhrase)
    }
    for custom in customPhrases.sorted(by: { $0.count > $1.count }) {
        patterns.append(buildPartPattern(custom, boundaryStart: true, boundaryEnd: true))
    }

    return patterns.compactMap { try? NSRegularExpression(pattern: $0, options: [.caseInsensitive]) }
}()

func extractWakeCommand(_ transcript: String) -> (matched: Bool, command: String) {
    let nsRange = NSRange(transcript.startIndex..., in: transcript)
    for regex in wakeRegexes {
        if let match = regex.firstMatch(in: transcript, options: [], range: nsRange),
           let swiftRange = Range(match.range, in: transcript) {
            let after = String(transcript[swiftRange.upperBound...])
            let trimmed = after.replacingOccurrences(of: "^[\\s\\p{P}]+", with: "", options: .regularExpression)
            return (true, trimmed)
        }
    }
    return (false, "")
}

// 取得目前 macOS 預設輸入裝置名稱
func getDefaultInputDeviceName() -> String {
    var deviceID = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID)
    guard status == noErr, deviceID != kAudioObjectUnknown else { return "Unknown Mic" }

    var name: CFString = "" as CFString
    var nameSize = UInt32(MemoryLayout<CFString>.size)
    var nameAddress = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    if AudioObjectGetPropertyData(deviceID, &nameAddress, 0, nil, &nameSize, &name) == noErr {
        return name as String
    }
    return "DeviceID_\(deviceID)"
}

let semaphore = DispatchSemaphore(value: 0)
var authStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined

SFSpeechRecognizer.requestAuthorization { status in
    authStatus = status
    semaphore.signal()
}
semaphore.wait()

guard authStatus == .authorized else {
    fputs("ERROR: Speech Recognition permission denied in macOS System Settings -> Privacy & Security -> Speech Recognition\n", stderr)
    exit(1)
}

var recognizer: SFSpeechRecognizer?
var audioEngine: AVAudioEngine?
var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
var recognitionTask: SFSpeechRecognitionTask?
var restartTimer: Timer?
var watchdogTimer: Timer?
var isDetected = false
var isRestartScheduled = false
var hasStartedOnce = false
var lastReportedMicName = ""
var currentPeak: Float = 0.0
var currentRms: Float = 0.0
var lastPeakPrintTime = Date()
var lastAudioBufferTime = Date()
var lastNonZeroRmsTime = Date()
var heartbeatTimer: Timer?

func teardownAudioPipeline() {
    recognitionRequest?.endAudio()
    recognitionTask?.cancel()
    recognitionTask = nil
    recognitionRequest = nil

    if let engine = audioEngine {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        engine.reset()
        audioEngine = nil
    }
    recognizer = nil
}

func stopEngineAndExit(code: Int32) {
    restartTimer?.invalidate()
    restartTimer = nil
    watchdogTimer?.invalidate()
    watchdogTimer = nil
    heartbeatTimer?.invalidate()
    heartbeatTimer = nil
    teardownAudioPipeline()
    exit(code)
}

func schedulePipelineRebuild(delaySec: Double, reason: String) {
    if isDetected || isRestartScheduled { return }
    isRestartScheduled = true
    DispatchQueue.main.asyncAfter(deadline: .now() + delaySec) {
        isRestartScheduled = false
        if !isDetected {
            rebuildAndStartPipeline(reason: reason)
        }
    }
}

func startListeningCycle() {
    if isDetected { return }
    guard let activeRecognizer = recognizer, activeRecognizer.isAvailable else {
        schedulePipelineRebuild(delaySec: errorRetryDelaySec, reason: "RECOGNIZER_UNAVAILABLE")
        return
    }

    recognitionRequest?.endAudio()
    recognitionTask?.cancel()
    recognitionTask = nil

    let request = SFSpeechAudioBufferRecognitionRequest()
    // 強制即時回報部分辨識結果，邊講邊比對喚醒詞
    request.shouldReportPartialResults = true
    request.contextualStrings = contextualHints
    if #available(macOS 10.15, *) {
        request.requiresOnDeviceRecognition = activeRecognizer.supportsOnDeviceRecognition
    }
    recognitionRequest = request

    recognitionTask = activeRecognizer.recognitionTask(with: request) { result, error in
        if isDetected { return }

        if let result = result {
            let rawTranscript = result.bestTranscription.formattedString
            let stage = result.isFinal ? "FINAL" : "PARTIAL"
            print("HEARD_STAGE:\(stage)")
            print("HEARD:\(rawTranscript)")

            let wakeMatch = extractWakeCommand(rawTranscript)
            if wakeMatch.matched {
                isDetected = true
                if !wakeMatch.command.isEmpty {
                    print("WAKE_COMMAND:\(wakeMatch.command)")
                }
                print("WAKE_DETECTED:\(rawTranscript)")
                stopEngineAndExit(code: 0)
                return
            }
        }

        if error != nil && !isDetected {
            schedulePipelineRebuild(delaySec: errorRetryDelaySec, reason: "RECOGNITION_ERROR")
        }
    }
}

func rebuildAndStartPipeline(reason: String) {
    if isDetected { return }
    isRestartScheduled = false

    teardownAudioPipeline()

    guard let newRecognizer = SFSpeechRecognizer(locale: Locale(identifier: recognizerLocale)),
          newRecognizer.isAvailable else {
        if !hasStartedOnce {
            fputs("ERROR: On-device SFSpeechRecognizer (\(recognizerLocale)) is not available on this Mac\n", stderr)
            exit(1)
        }
        schedulePipelineRebuild(delaySec: errorRetryDelaySec, reason: "RECOGNIZER_RETRY")
        return
    }
    recognizer = newRecognizer
    var onDeviceSupported = false
    if #available(macOS 10.15, *) {
        onDeviceSupported = newRecognizer.supportsOnDeviceRecognition
    }
    let effectiveRestartSec = onDeviceSupported ? restartIntervalSec : min(restartIntervalSec, 25.0)
    restartTimer?.invalidate()
    restartTimer = Timer.scheduledTimer(withTimeInterval: effectiveRestartSec, repeats: true) { _ in
        if !isDetected {
            rebuildAndStartPipeline(reason: "SCHEDULED_RESTART")
        }
    }

    let maxStartRetries = 3
    var startedEngine: AVAudioEngine? = nil
    var activeMicName = getDefaultInputDeviceName()
    var lastStartErrorMsg = ""

    for attempt in 0...maxStartRetries {
        if attempt > 0 {
            fputs("WARN: AudioEngine/Mic not ready, retrying (\(attempt)/\(maxStartRetries)) after 300ms...\n", stderr)
            Thread.sleep(forTimeInterval: 0.3)
        }

        let micName = getDefaultInputDeviceName()
        activeMicName = micName
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let recordingFormat = inputNode.outputFormat(forBus: 0)

        guard recordingFormat.sampleRate > 0 else {
            lastStartErrorMsg = "No valid microphone input device detected (\(micName))"
            engine.stop()
            engine.reset()
            continue
        }

        inputNode.installTap(onBus: 0, bufferSize: micBufferSize, format: recordingFormat) { buffer, _ in
            lastAudioBufferTime = Date()

            // 計算即時音量峰值與 RMS，並依 WAKEWORD_INPUT_GAIN 進行安全增益放大
            var maxVal: Float = 0.0
            var sumSquares: Float = 0.0
            let frameLength = Int(buffer.frameLength)
            let channelCount = Int(buffer.format.channelCount)

            if let floatData = buffer.floatChannelData, frameLength > 0 {
                for ch in 0..<channelCount {
                    let samples = floatData[ch]
                    for i in 0..<frameLength {
                        var sample = samples[i]
                        if inputGain != 1.0 {
                            sample = max(-1.0, min(1.0, sample * inputGain))
                            samples[i] = sample
                        }
                        if ch == 0 {
                            let absVal = abs(sample)
                            if absVal > maxVal { maxVal = absVal }
                            sumSquares += sample * sample
                        }
                    }
                }
            }

            let rms = frameLength > 0 ? sqrt(sumSquares / Float(frameLength)) : 0.0
            currentRms = rms
            if rms > 0.0 {
                lastNonZeroRmsTime = Date()
            }
            if rmsThreshold <= 0.0 || rms >= rmsThreshold {
                recognitionRequest?.append(buffer)
            }
            if maxVal > currentPeak { currentPeak = maxVal }

            let now = Date()
            if now.timeIntervalSince(lastPeakPrintTime) >= 2.0 {
                print(String(format: "PEAK:%.4f", currentPeak))
                currentPeak = 0.0
                lastPeakPrintTime = now
            }
        }

        do {
            engine.prepare()
            try engine.start()
            startedEngine = engine
            break
        } catch {
            lastStartErrorMsg = "AudioEngine failed to start: \(error.localizedDescription)"
            inputNode.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
        }
    }

    if let engine = startedEngine {
        audioEngine = engine
        lastAudioBufferTime = Date()
        lastNonZeroRmsTime = Date()

        if !hasStartedOnce || activeMicName != lastReportedMicName {
            print("MIC_DEVICE:\(activeMicName)")
            lastReportedMicName = activeMicName
        }
        if !hasStartedOnce {
            print("RECOGNITION_MODE:\(onDeviceSupported ? "ON_DEVICE" : "ONLINE")")
            print("LISTENING_STARTED")
            hasStartedOnce = true
        }
        startListeningCycle()
    } else {
        if !hasStartedOnce {
            fputs("ERROR: \(lastStartErrorMsg)\n", stderr)
            exit(1)
        }
        teardownAudioPipeline()
        schedulePipelineRebuild(delaySec: errorRetryDelaySec, reason: "ENGINE_START_RETRY")
    }
}

rebuildAndStartPipeline(reason: "INITIAL_START")

// 每 10 秒輸出高頻心跳與當前 RMS，供 Node.js 父進程看門狗監控
heartbeatTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { _ in
    if !isDetected {
        print(String(format: "HEARTBEAT:rms=%.4f", currentRms))
    }
}

// Audio Tap Watchdog：每 2 秒檢查一次麥克風音訊流
// a) 超過 4.0 秒無回調 -> 立即 exit(1)
// b) 連續 15.0 秒所有音訊幀 rms == 0.0（硬體假死）-> 立即 exit(1)
watchdogTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in
    if isDetected { return }
    let now = Date()
    if now.timeIntervalSince(lastAudioBufferTime) > 4.0 {
        fputs("ERROR: Audio tap stalled (>4.0s without callback), exiting for clean respawn\n", stderr)
        stopEngineAndExit(code: 1)
    } else if now.timeIntervalSince(lastNonZeroRmsTime) > 15.0 {
        fputs("ERROR: CoreAudio dead mic detected (rms == 0.0 for >15.0s), exiting for clean respawn\n", stderr)
        stopEngineAndExit(code: 1)
    }
}

RunLoop.main.run()