import Foundation
import AVFoundation
import Speech
import CoreAudio

setbuf(stdout, nil)

let args = CommandLine.arguments
let wakePhrase = (args.count > 1 ? args[1] : "lucky ai").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)

let triggerVariants = [
    wakePhrase,
    "lucky a i",
    "lucky a.i.",
    "lucky eye",
    "lucky i",
    "locky ai",
    "loki ai",
    "looky ai",
    "lucky",
    "樂奇"
]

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

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), recognizer.isAvailable else {
    fputs("ERROR: On-device SFSpeechRecognizer is not available on this Mac\n", stderr)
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
    request.shouldReportPartialResults = true
    if #available(macOS 10.15, *) {
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
    }
    recognitionRequest = request

    recognitionTask = recognizer.recognitionTask(with: request) { result, error in
        if isDetected { return }

        if let result = result {
            let transcript = result.bestTranscription.formattedString.lowercased()
            print("HEARD:\(transcript)")

            for variant in triggerVariants {
                if !variant.isEmpty && transcript.contains(variant) {
                    isDetected = true
                    print("WAKE_DETECTED:\(transcript)")
                    stopEngineAndExit(code: 0)
                    return
                }
            }
        }

        if error != nil && !isDetected {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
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

inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
    recognitionRequest?.append(buffer)

    // 計算即時音量峰值供診斷收音靈敏度
    if let channelData = buffer.floatChannelData?[0] {
        let frameLength = Int(buffer.frameLength)
        var maxVal: Float = 0.0
        for i in 0..<frameLength {
            let absVal = abs(channelData[i])
            if absVal > maxVal { maxVal = absVal }
        }
        if maxVal > currentPeak { currentPeak = maxVal }
    }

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

    restartTimer = Timer.scheduledTimer(withTimeInterval: 45.0, repeats: true) { _ in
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