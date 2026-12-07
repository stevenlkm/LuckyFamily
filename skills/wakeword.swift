import Foundation
import AVFoundation
import Speech

setbuf(stdout, nil)

let args = CommandLine.arguments
let wakePhrase = (args.count > 1 ? args[1] : "lucky ai").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)

// 針對香港口音與離線模型常見同音字擴充匹配列表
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
            // 印出即時辨識片段供偵錯確認咪高風有正常收音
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