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

let defaultVariants = [
    wakePhrase,
    "lucky ai",
    "lucky a i",
    "lucky a.i.",
    "lucky eye",
    "lucky i",
    "lucky hi",
    "lucky ay",
    "lucky hey",
    "locky ai",
    "locky",
    "loki ai",
    "loki",
    "looky ai",
    "looky",
    "laki",
    "la ki",
    "la key",
    "luckily",
    "lucky",
    "樂奇",
    "拉奇",
    "六奇",
    "勒奇",
    "落奇",
    "樂其",
    "拉其",
    "六其",
    "lucky愛",
    "lucky哀",
    "lucky唉",
    "lucky矮",
    "阿奇"
]

let extraVariants = (env["WAKEWORD_EXTRA_VARIANTS"] ?? "")
    .split(separator: ",")
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    .filter { !$0.isEmpty }

let triggerVariants = Array(Set(defaultVariants + extraVariants)).filter { !$0.isEmpty }

func normalizeTranscript(_ text: String) -> String {
    let lowered = text.lowercased()
    let cleaned = lowered.replacingOccurrences(of: "[^\\p{L}\\p{N}\\s]", with: " ", options: .regularExpression)
    return cleaned.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func matchesWakeVariant(_ transcript: String) -> Bool {
    let normalized = normalizeTranscript(transcript)
    for variant in triggerVariants {
        let normVariant = normalizeTranscript(variant)
        if !normVariant.isEmpty && (transcript.contains(variant) || normalized.contains(normVariant)) {
            return true
        }
    }
    return false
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

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: recognizerLocale)), recognizer.isAvailable else {
    fputs("ERROR: On-device SFSpeechRecognizer (\(recognizerLocale)) is not available on this Mac\n", stderr)
    exit(1)
}

let audioEngine = AVAudioEngine()
var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
var recognitionTask: SFSpeechRecognitionTask?
var restartTimer: Timer?
var isDetected = false
var currentPeak: Float = 0.0
var lastPeakPrintTime = Date()

func stopEngineAndExit(code: Int32) {
    restartTimer?.invalidate()
    audioEngine.stop()
    audioEngine.inputNode.removeTap(onBus: 0)
    recognitionRequest?.endAudio()
    recognitionTask?.cancel()
    exit(code)
}

func startListeningCycle() {
    if isDetected { return }

    recognitionTask?.cancel()
    recognitionTask = nil

    let request = SFSpeechAudioBufferRecognitionRequest()
    // 強制即時回報部分辨識結果，邊講邊比對喚醒詞
    request.shouldReportPartialResults = true
    request.contextualStrings = triggerVariants
    if #available(macOS 10.15, *) {
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
    }
    recognitionRequest = request

    recognitionTask = recognizer.recognitionTask(with: request) { result, error in
        if isDetected { return }

        if let result = result {
            let transcript = result.bestTranscription.formattedString.lowercased()
            print("HEARD:\(transcript)")

            if matchesWakeVariant(transcript) {
                isDetected = true
                print("WAKE_DETECTED:\(transcript)")
                stopEngineAndExit(code: 0)
                return
            }
        }

        if error != nil && !isDetected {
            DispatchQueue.main.asyncAfter(deadline: .now() + errorRetryDelaySec) {
                if !isDetected {
                    recognitionRequest?.endAudio()
                    startListeningCycle()
                }
            }
        }
    }
}

let micName = getDefaultInputDeviceName()
let inputNode = audioEngine.inputNode
let recordingFormat = inputNode.outputFormat(forBus: 0)

guard recordingFormat.sampleRate > 0 else {
    fputs("ERROR: No valid microphone input device detected (\(micName))\n", stderr)
    exit(1)
}

inputNode.installTap(onBus: 0, bufferSize: micBufferSize, format: recordingFormat) { buffer, _ in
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
    audioEngine.prepare()
    try audioEngine.start()
    print("MIC_DEVICE:\(micName)")
    print("LISTENING_STARTED")
    startListeningCycle()

    restartTimer = Timer.scheduledTimer(withTimeInterval: restartIntervalSec, repeats: true) { _ in
        if !isDetected {
            recognitionRequest?.endAudio()
            startListeningCycle()
        }
    }

    RunLoop.main.run()
} catch {
    fputs("ERROR: AudioEngine failed to start: \(error.localizedDescription)\n", stderr)
    exit(1)
}