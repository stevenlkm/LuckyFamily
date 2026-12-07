import Foundation
import AVFoundation
import Speech

// 禁用 stdout 緩衝，確保 Node.js 立即收到偵測訊號
setbuf(stdout, nil)

let args = CommandLine.arguments
let wakePhrase = (args.count > 1 ? args[1] : "lucky ai").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)

// 同時支援英文與常見同音辨識變體
let triggerVariants = [wakePhrase, "lucky a i", "lucky a.i.", "樂奇 ai", "樂奇ai"]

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
            for variant in triggerVariants {
                if transcript.contains(variant) {
                    isDetected = true
                    print("WAKE_DETECTED:\(transcript)")
                    stopEngineAndExit(code: 0)
                    return
                }
            }
        }

        if error != nil && !isDetected {
            // 發生超時或靜音重置時，於 0.5 秒後無縫重啟識別週期
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                if !isDetected {
                    recognitionRequest?.endAudio()
                    startListeningCycle()
                }
            }
        }
    }
}

let inputNode = audioEngine.inputNode
let recordingFormat = inputNode.outputFormat(forBus: 0)

guard recordingFormat.sampleRate > 0 else {
    fputs("ERROR: No valid microphone input device detected\n", stderr)
    exit(1)
}

inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { buffer, _ in
    recognitionRequest?.append(buffer)
}

do {
    audioEngine.prepare()
    try audioEngine.start()
    print("LISTENING_STARTED")
    startListeningCycle()

    // Apple Speech API 單次識別上限約 60 秒，每 45 秒主動刷新一次識別請求避免累積記憶體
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