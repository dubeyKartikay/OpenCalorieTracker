import AVFoundation
import ExpoModulesCore
import Speech
import UIKit

public final class OctSpeechModule: Module {
  private let audioEngine = AVAudioEngine()
  private let tapLock = NSLock()
  private var tapRequest: SFSpeechAudioBufferRecognitionRequest?
  private var tapSessionId: Int = 0
  private var tapListening: Bool = false

  private var activeRecognizer: SFSpeechRecognizer?
  private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
  private var recognitionTask: SFSpeechRecognitionTask?
  private var activeSessionId: Int = 0
  private var sessionCounter: Int = 0
  private var taskCounter: Int = 0
  private var activeTaskId: Int = 0

  private var sessionActive: Bool = false
  private var isListening: Bool = false
  private var userStopped: Bool = false
  private var useOnDeviceForSession: Bool = false
  private var committedTranscript: String = ""
  private var currentTaskTranscript: String = ""
  private var taskStartedAt: TimeInterval = 0
  private var hadSpeechInTask: Bool = false
  private var consecutiveRapidEmptyErrors: Int = 0
  private var consecutiveTransientErrors: Int = 0

  private var restartWorkItem: DispatchWorkItem?
  private var stopTimeoutWorkItem: DispatchWorkItem?
  private var observersInstalled: Bool = false

  private static let rapidEmptyWindowSeconds: TimeInterval = 0.6

  public func definition() -> ModuleDefinition {
    Name("OctSpeech")

    Events(
      "onSpeechState",
      "onSpeechVolume",
      "onSpeechPartial",
      "onSpeechResult",
      "onSpeechError"
    )

    OnCreate {
      DispatchQueue.main.async {
        self.installObserversIfNeeded()
      }
    }

    Function("getCapability") { () -> [String: Any?] in
      let recognizer = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
      let available = recognizer?.isAvailable ?? false
      let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
      return [
        "available": available,
        "onDeviceAvailable": onDevice,
        "platform": "ios",
        "reason": available ? nil : "Speech recognition is currently unavailable on this iOS device."
      ]
    }

    AsyncFunction("getPermissionAsync") { () -> Bool in
      let speechOk = SFSpeechRecognizer.authorizationStatus() == .authorized
      let micOk = AVAudioSession.sharedInstance().recordPermission == .granted
      return speechOk && micOk
    }

    AsyncFunction("requestPermissionAsync") { (promise: Promise) in
      SFSpeechRecognizer.requestAuthorization { speechStatus in
        guard speechStatus == .authorized else {
          promise.resolve(false)
          return
        }
        AVAudioSession.sharedInstance().requestRecordPermission { micGranted in
          promise.resolve(micGranted)
        }
      }
    }

    AsyncFunction("startListeningAsync") { (options: [String: Any]?, promise: Promise) in
      DispatchQueue.main.async {
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
              AVAudioSession.sharedInstance().recordPermission == .granted else {
          promise.reject("E_PERMISSION", "Microphone and speech permissions are required for voice dictation.")
          return
        }

        self.installObserversIfNeeded()
        self.teardown(emitEnded: false)

        let requestedSessionId = (options?["sessionId"] as? NSNumber)?.intValue
        let sessionId = self.allocateSessionId(requestedSessionId)
        self.activeSessionId = sessionId

        let localeId = (options?["locale"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let locale = (localeId != nil && !localeId!.isEmpty) ? Locale(identifier: localeId!) : Locale.current
        guard let recognizer = SFSpeechRecognizer(locale: locale) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.isAvailable else {
          promise.reject("E_UNAVAILABLE", "Speech recognition is unavailable for this language.")
          return
        }

        do {
          let audioSession = AVAudioSession.sharedInstance()
          try audioSession.setCategory(.record, mode: .measurement, options: [])
          try audioSession.setActive(true)

          self.activeRecognizer = recognizer
          self.useOnDeviceForSession = recognizer.supportsOnDeviceRecognition && ((options?["preferOffline"] as? Bool) ?? true)
          self.sessionActive = true
          self.isListening = true
          self.userStopped = false
          self.committedTranscript = ""
          self.currentTaskTranscript = ""
          self.hadSpeechInTask = false
          self.consecutiveRapidEmptyErrors = 0
          self.consecutiveTransientErrors = 0

          self.startRecognitionTask(for: sessionId)

          let inputNode = self.audioEngine.inputNode
          let format = inputNode.outputFormat(forBus: 0)
          inputNode.removeTap(onBus: 0)
          inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.tapLock.lock()
            let activeRequest = (self.tapSessionId == sessionId && self.tapListening) ? self.tapRequest : nil
            self.tapLock.unlock()
            guard let request = activeRequest else { return }
            request.append(buffer)
            let level = Self.computeBufferLevel(buffer)
            self.sendEvent("onSpeechVolume", ["level": level, "sessionId": sessionId])
          }

          self.audioEngine.prepare()
          try self.audioEngine.start()
          self.sendEvent("onSpeechState", ["state": "listening", "sessionId": sessionId])
          promise.resolve(["sessionId": sessionId])
        } catch {
          self.teardown(emitEnded: false)
          promise.reject("E_START_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("stopListeningAsync") { (targetSessionId: Int?, promise: Promise) in
      DispatchQueue.main.async {
        if let target = targetSessionId, target > 0, self.activeSessionId != target {
          promise.resolve(nil)
          return
        }
        guard self.sessionActive else {
          promise.resolve(nil)
          return
        }
        let sessionId = self.activeSessionId
        self.clearRestartWorkItem()
        self.userStopped = true
        self.isListening = false
        self.updateTapState(request: nil, sessionId: sessionId, listening: false)
        if self.audioEngine.isRunning {
          self.audioEngine.stop()
        }
        self.audioEngine.inputNode.removeTap(onBus: 0)

        if self.activeTaskId > 0, let request = self.recognitionRequest {
          request.endAudio()
          self.clearStopTimeoutWorkItem()
          let timeout = DispatchWorkItem { [weak self] in
            guard let self = self, self.activeSessionId == sessionId, self.sessionActive else { return }
            self.commitCurrentTaskTranscript(for: sessionId)
            self.teardown(emitEnded: true)
          }
          self.stopTimeoutWorkItem = timeout
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.9, execute: timeout)
        } else {
          self.commitCurrentTaskTranscript(for: sessionId)
          self.teardown(emitEnded: true)
        }
        promise.resolve(nil)
      }
    }

    AsyncFunction("cancelListeningAsync") { (targetSessionId: Int?, promise: Promise) in
      DispatchQueue.main.async {
        if let target = targetSessionId, target > 0, self.activeSessionId != target {
          promise.resolve(nil)
          return
        }
        self.teardown(emitEnded: true)
        promise.resolve(nil)
      }
    }

    OnDestroy {
      DispatchQueue.main.async {
        self.removeObservers()
        self.teardown(emitEnded: false)
      }
    }
  }

  private func allocateSessionId(_ requested: Int?) -> Int {
    if let requested = requested, requested > 0 {
      sessionCounter = max(sessionCounter, requested)
      return requested
    }
    sessionCounter += 1
    return sessionCounter
  }

  private func installObserversIfNeeded() {
    guard !observersInstalled else { return }
    observersInstalled = true
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleAudioInterruption(_:)),
      name: AVAudioSession.interruptionNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleDidEnterBackground),
      name: UIApplication.didEnterBackgroundNotification,
      object: nil
    )
  }

  private func removeObservers() {
    guard observersInstalled else { return }
    observersInstalled = false
    NotificationCenter.default.removeObserver(self, name: AVAudioSession.interruptionNotification, object: nil)
    NotificationCenter.default.removeObserver(self, name: UIApplication.didEnterBackgroundNotification, object: nil)
  }

  @objc private func handleAudioInterruption(_ notification: Notification) {
    guard let typeValue = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: typeValue),
          type == .began else {
      return
    }
    DispatchQueue.main.async {
      guard self.sessionActive else { return }
      self.commitCurrentTaskTranscript(for: self.activeSessionId)
      self.teardown(emitEnded: true)
    }
  }

  @objc private func handleDidEnterBackground() {
    DispatchQueue.main.async {
      guard self.sessionActive else { return }
      self.commitCurrentTaskTranscript(for: self.activeSessionId)
      self.teardown(emitEnded: true)
    }
  }

  private func updateTapState(request: SFSpeechAudioBufferRecognitionRequest?, sessionId: Int, listening: Bool) {
    tapLock.lock()
    tapRequest = request
    tapSessionId = sessionId
    tapListening = listening
    tapLock.unlock()
  }

  private func clearRestartWorkItem() {
    restartWorkItem?.cancel()
    restartWorkItem = nil
  }

  private func clearStopTimeoutWorkItem() {
    stopTimeoutWorkItem?.cancel()
    stopTimeoutWorkItem = nil
  }

  private func commitCurrentTaskTranscript(for sessionId: Int) {
    let merged = Self.mergeTranscript(committedTranscript, currentTaskTranscript)
    currentTaskTranscript = ""
    if !merged.isEmpty && merged != committedTranscript {
      committedTranscript = merged
      sendEvent("onSpeechResult", ["text": committedTranscript, "sessionId": sessionId])
    }
  }

  private func finishCurrentTaskOnly() {
    activeTaskId = 0
    recognitionRequest?.endAudio()
    recognitionRequest = nil
    recognitionTask?.cancel()
    recognitionTask = nil
  }

  private func startRecognitionTask(for sessionId: Int) {
    guard activeSessionId == sessionId, sessionActive, isListening, !userStopped else {
      return
    }
    guard let recognizer = activeRecognizer, recognizer.isAvailable else {
      sendEvent("onSpeechError", [
        "code": -1,
        "message": "Speech recognition became unavailable.",
        "recoverable": true,
        "sessionId": sessionId
      ])
      teardown(emitEnded: true)
      return
    }

    finishCurrentTaskOnly()

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    if useOnDeviceForSession && recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }

    taskCounter += 1
    let taskId = taskCounter
    activeTaskId = taskId
    recognitionRequest = request
    currentTaskTranscript = ""
    hadSpeechInTask = false
    taskStartedAt = ProcessInfo.processInfo.systemUptime
    updateTapState(request: request, sessionId: sessionId, listening: true)

    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, self.activeSessionId == sessionId, self.activeTaskId == taskId else { return }

        if let result = result {
          let transcript = Self.cleanTranscript(result.bestTranscription.formattedString)
          if !transcript.isEmpty {
            self.hadSpeechInTask = true
            self.consecutiveRapidEmptyErrors = 0
            self.consecutiveTransientErrors = 0
            self.currentTaskTranscript = transcript
            if !result.isFinal {
              let cumulative = Self.mergeTranscript(self.committedTranscript, transcript)
              self.sendEvent("onSpeechPartial", ["text": cumulative, "sessionId": sessionId])
            }
          }

          if result.isFinal {
            self.activeTaskId = 0
            self.commitCurrentTaskTranscript(for: sessionId)
            if self.userStopped || !self.sessionActive || !self.isListening {
              self.teardown(emitEnded: true)
            } else {
              self.scheduleTaskRestart(for: sessionId, delay: 0.08)
            }
            return
          }
        }

        if let error = error {
          self.activeTaskId = 0
          self.commitCurrentTaskTranscript(for: sessionId)

          if self.userStopped || !self.sessionActive || !self.isListening {
            self.teardown(emitEnded: true)
            return
          }

          let nsError = error as NSError
          let elapsed = max(0, ProcessInfo.processInfo.systemUptime - self.taskStartedAt)

          // If on-device recognition failed before any speech arrived, retry with standard recognition.
          if self.useOnDeviceForSession && !self.hadSpeechInTask && self.consecutiveTransientErrors == 0 {
            self.useOnDeviceForSession = false
            self.consecutiveTransientErrors += 1
            self.scheduleTaskRestart(for: sessionId, delay: 0.15)
            return
          }

          // Never auto-end dictation on silence, task duration limits, or transient service resets.
          if Self.isSilenceOrNoSpeechError(nsError) {
            let rapidEmpty = !self.hadSpeechInTask && elapsed < Self.rapidEmptyWindowSeconds
            self.consecutiveRapidEmptyErrors = rapidEmpty ? self.consecutiveRapidEmptyErrors + 1 : 0
            self.consecutiveTransientErrors = 0
            let delay: TimeInterval = !rapidEmpty
              ? 0.12
              : (self.consecutiveRapidEmptyErrors == 1 ? 0.25 : self.consecutiveRapidEmptyErrors == 2 ? 0.5 : 1.0)
            self.scheduleTaskRestart(for: sessionId, delay: delay)
            return
          } else if Self.isTransientOrTimeoutError(nsError, elapsed: elapsed) {
            let longRunReset = elapsed >= 20.0
            self.consecutiveTransientErrors = longRunReset ? 0 : self.consecutiveTransientErrors + 1
            let delay: TimeInterval = longRunReset
              ? 0.1
              : (self.consecutiveTransientErrors == 1 ? 0.25 : self.consecutiveTransientErrors == 2 ? 0.5 : 1.0)
            self.scheduleTaskRestart(for: sessionId, delay: delay)
            return
          }

          self.sendEvent("onSpeechError", [
            "code": nsError.code,
            "message": error.localizedDescription,
            "recoverable": true,
            "sessionId": sessionId
          ])
          self.teardown(emitEnded: true)
        }
      }
    }
  }

  private func scheduleTaskRestart(for sessionId: Int, delay: TimeInterval) {
    clearRestartWorkItem()
    updateTapState(request: nil, sessionId: sessionId, listening: true)
    let item = DispatchWorkItem { [weak self] in
      guard let self = self, self.activeSessionId == sessionId, self.sessionActive, self.isListening, !self.userStopped else {
        return
      }
      self.restartWorkItem = nil
      self.startRecognitionTask(for: sessionId)
    }
    restartWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
  }

  private func teardown(emitEnded: Bool) {
    let endedSession = activeSessionId
    clearRestartWorkItem()
    clearStopTimeoutWorkItem()
    sessionActive = false
    isListening = false
    userStopped = false
    activeTaskId = 0
    committedTranscript = ""
    currentTaskTranscript = ""
    hadSpeechInTask = false
    consecutiveRapidEmptyErrors = 0
    consecutiveTransientErrors = 0
    updateTapState(request: nil, sessionId: 0, listening: false)
    if audioEngine.isRunning {
      audioEngine.stop()
    }
    audioEngine.inputNode.removeTap(onBus: 0)
    recognitionRequest?.endAudio()
    recognitionRequest = nil
    recognitionTask?.cancel()
    recognitionTask = nil
    activeRecognizer = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    if emitEnded && endedSession > 0 {
      sessionCounter += 1
      activeSessionId = sessionCounter
      sendEvent("onSpeechState", ["state": "ended", "sessionId": endedSession])
    }
  }

  private static func isSilenceOrNoSpeechError(_ error: NSError) -> Bool {
    // kAFAssistantErrorDomain: 1110 = No speech detected, 203 = Retry / empty utterance
    return error.code == 1110 || error.code == 203
  }

  private static func isTransientOrTimeoutError(_ error: NSError, elapsed: TimeInterval) -> Bool {
    if elapsed >= 20.0 {
      // Apple speech tasks hit an internal ~60s ceiling; restart seamlessly to continue dictating.
      return true
    }
    // Common transient SFSpeechRecognizer / Assistant error codes:
    // 209, 216, 301 (canceled), 1100, 1101, 1107 (service connection reset).
    let transientCodes: Set<Int> = [209, 216, 301, 1100, 1101, 1107]
    return transientCodes.contains(error.code)
  }

  private static func cleanTranscript(_ text: String) -> String {
    text
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .components(separatedBy: .whitespacesAndNewlines)
      .filter { !$0.isEmpty }
      .joined(separator: " ")
  }

  private static func mergeTranscript(_ committed: String, _ addition: String) -> String {
    let base = cleanTranscript(committed)
    let next = cleanTranscript(addition)
    if next.isEmpty { return base }
    if base.isEmpty { return next }
    return "\(base) \(next)"
  }

  private static func computeBufferLevel(_ buffer: AVAudioPCMBuffer) -> Double {
    guard let channelData = buffer.floatChannelData?[0] else { return 0 }
    let frameLength = Int(buffer.frameLength)
    if frameLength <= 0 { return 0 }
    var sum: Float = 0
    for i in 0..<frameLength {
      let sample = channelData[i]
      sum += sample * sample
    }
    let rms = sqrt(sum / Float(frameLength))
    let db = 20 * log10(max(rms, 0.00001))
    return Double(min(max((db + 50) / 45, 0), 1))
  }
}
