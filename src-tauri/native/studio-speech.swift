// Turns a recorded WAV into words with macOS's own speech recognition, on this Mac where it can.
// Built by scripts/desktop-speech.mjs and bundled in Resources/bin; Studio runs it once per recording.
import Foundation
import Speech

func fail(_ message: String, _ code: Int32) -> Never {
    fputs("\(message)\n", stderr)
    exit(code)
}

let args = CommandLine.arguments
guard args.count >= 3, args[1] == "transcribe" else {
    fail("Usage: studio-speech transcribe <wav-path> [locale]", 2)
}

if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
    let answered = DispatchSemaphore(value: 0)
    SFSpeechRecognizer.requestAuthorization { _ in answered.signal() }
    _ = answered.wait(timeout: .now() + 45)
}
guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
    fail("Allow OvertCMS Studio in System Settings > Privacy & Security > Speech Recognition, then try again.", 3)
}

let locale = args.count >= 4 && !args[3].isEmpty ? Locale(identifier: args[3]) : Locale.current
guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(), recognizer.isAvailable else {
    fail("Speech recognition is not available right now.", 4)
}
// Results arrive on the main queue unless told otherwise, and the main thread waits for them below.
let results = OperationQueue()
results.maxConcurrentOperationCount = 1
recognizer.queue = results

let request = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: args[2]))
request.shouldReportPartialResults = false
request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition

let done = DispatchSemaphore(value: 0)
var words = ""
var problem: String?
let task = recognizer.recognitionTask(with: request) { result, error in
    if let result = result {
        words = result.bestTranscription.formattedString
        if result.isFinal { done.signal() }
    } else if let error = error {
        problem = error.localizedDescription
        done.signal()
    }
}
if done.wait(timeout: .now() + 45) == .timedOut {
    task.cancel()
    fail("Transcribing took too long. Try a shorter recording.", 5)
}
if let problem = problem, words.isEmpty {
    fail(problem, 6)
}
guard let data = try? JSONSerialization.data(withJSONObject: ["text": words]), let line = String(data: data, encoding: .utf8) else {
    fail("The transcript could not be read.", 7)
}
print(line)
