import AVFoundation
import ExpoModulesCore
import Speech
import UIKit

public final class OctSpeechModule: Module {
  private let audioEngine = AVAudioEngine()
  private let tapLock = NSLock()
  private var tapRequest: SFSpeechAudioBufferRecognitionRequest?
  private var tapBuffering: Bool = false
  private var pendingBuffers: [AVAudioPCMBuffer] = []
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
  private var consecutiveServiceErrors: Int = 0

  private var restartWorkItem: DispatchWorkItem?
  private var stopTimeoutWorkItem: DispatchWorkItem?
  private var stopDrainRetryWorkItem: DispatchWorkItem?
  private var pendingStopDrainBuffers: [AVAudioPCMBuffer] = []
  private var awaitingFinalDrainCompletion: Bool = false
  private var lastEmittedState: String = ""
  private var observersInstalled: Bool = false

  private static let rapidEmptyWindowSeconds: TimeInterval = 0.6
  private static let taskRolloverMinimumSeconds: TimeInterval = 50.0
  private static let maxServiceRetries = 4
  private static let maxPendingBuffers = 120

  private enum SpeechErrorDisposition {
    case silence
    case onDeviceUnavailable
    case taskDurationLimit
    case transientService
    case fatal
  }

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
        guard UIApplication.shared.applicationState != .background else {
          promise.reject("E_BACKGROUND", "Voice dictation can only start while the app is open.")
          return
        }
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
          self.activeRecognizer = recognizer
          self.useOnDeviceForSession = recognizer.supportsOnDeviceRecognition && ((options?["preferOffline"] as? Bool) ?? true)
          self.sessionActive = true
          self.isListening = true
          self.userStopped = false
          self.committedTranscript = ""
          self.currentTaskTranscript = ""
          self.hadSpeechInTask = false
          self.consecutiveRapidEmptyErrors = 0
          self.consecutiveServiceErrors = 0

          try self.configureAndStartAudioEngine(for: sessionId)
          self.startRecognitionTask(for: sessionId)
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
        // Stop live capture without discarding buffered handoff frames yet.
        self.updateTapState(request: nil, buffering: false, clearPending: false, sessionId: sessionId, listening: false)
        if self.audioEngine.isRunning {
          self.audioEngine.stop()
        }
        self.audioEngine.inputNode.removeTap(onBus: 0)

        if self.activeTaskId > 0, let request = self.recognitionRequest {
          self.clearPendingBuffers()
          request.endAudio()
          self.scheduleStopTimeout(for: sessionId, reportUnflushedOnTimeout: false)
        } else {
          let buffered = self.drainPendingBuffers()
          if !buffered.isEmpty {
            self.pendingStopDrainBuffers = buffered
            self.awaitingFinalDrainCompletion = true
            if self.startFinalDrainTask(for: sessionId, buffers: buffered) {
              self.pendingStopDrainBuffers.removeAll()
              self.scheduleStopTimeout(for: sessionId, reportUnflushedOnTimeout: true)
            } else {
              // Recognizer is temporarily unavailable; keep retrying briefly until it returns or stop timeout fires.
              self.scheduleStopDrainRetry(for: sessionId)
              self.scheduleStopTimeout(for: sessionId, reportUnflushedOnTimeout: true)
            }
          } else {
            self.commitCurrentTaskTranscript(for: sessionId)
            self.teardown(emitEnded: true)
          }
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
      selector: #selector(handleAudioEngineConfigurationChange(_:)),
      name: .AVAudioEngineConfigurationChange,
      object: audioEngine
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
    NotificationCenter.default.removeObserver(self, name: .AVAudioEngineConfigurationChange, object: audioEngine)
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

  @objc private func handleAudioEngineConfigurationChange(_ notification: Notification) {
    DispatchQueue.main.async {
      guard self.sessionActive, self.isListening, !self.userStopped else { return }
      let sessionId = self.activeSessionId
      self.clearRestartWorkItem()
      self.commitCurrentTaskTranscript(for: sessionId)
      self.finishCurrentTaskOnly()
      // Format may have changed (e.g., Bluetooth/headset route switch); drop incompatible buffers and rebuild.
      self.updateTapState(request: nil, buffering: false, clearPending: true, sessionId: sessionId, listening: true)
      do {
        try self.configureAndStartAudioEngine(for: sessionId)
        self.startRecognitionTask(for: sessionId)
      } catch {
        self.sendEvent("onSpeechError", [
          "code": (error as NSError).code,
          "message": "Microphone input changed and could not be restored.",
          "recoverable": false,
          "sessionId": sessionId
        ])
        self.teardown(emitEnded: true)
      }
    }
  }

  @objc private func handleDidEnterBackground() {
    DispatchQueue.main.async {
      guard self.sessionActive else { return }
      self.commitCurrentTaskTranscript(for: self.activeSessionId)
      self.teardown(emitEnded: true)
    }
  }

  private func configureAndStartAudioEngine(for sessionId: Int) throws {
    let audioSession = AVAudioSession.sharedInstance()
    try audioSession.setCategory(.record, mode: .measurement, options: [])
    try audioSession.setActive(true)

    if audioEngine.isRunning {
      audioEngine.stop()
    }
    let inputNode = audioEngine.inputNode
    inputNode.removeTap(onBus: 0)
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      throw NSError(
        domain: AVFoundationErrorDomain,
        code: -11800,
        userInfo: [NSLocalizedDescriptionKey: "Microphone audio input is unavailable."]
      )
    }

    inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      guard let self = self else { return }
      self.tapLock.lock()
      let isCurrent = self.tapSessionId == sessionId && self.tapListening
      let activeRequest = isCurrent ? self.tapRequest : nil
      let shouldBuffer = isCurrent && activeRequest == nil && self.tapBuffering
      if shouldBuffer, let copy = Self.copyPCMBuffer(buffer) {
        if self.pendingBuffers.count >= Self.maxPendingBuffers {
          self.pendingBuffers.removeFirst()
        }
        self.pendingBuffers.append(copy)
      }
      self.tapLock.unlock()

      if let request = activeRequest {
        request.append(buffer)
      }
      if isCurrent {
        let level = Self.computeBufferLevel(buffer)
        self.sendEvent("onSpeechVolume", ["level": level, "sessionId": sessionId])
      }
    }

    audioEngine.prepare()
    try audioEngine.start()
  }

  private func updateTapState(
    request: SFSpeechAudioBufferRecognitionRequest?,
    buffering: Bool,
    clearPending: Bool,
    sessionId: Int,
    listening: Bool
  ) {
    tapLock.lock()
    tapRequest = request
    tapBuffering = buffering
    if clearPending {
      pendingBuffers.removeAll()
    }
    tapSessionId = sessionId
    tapListening = listening
    tapLock.unlock()
  }

  private func drainPendingBuffers() -> [AVAudioPCMBuffer] {
    tapLock.lock()
    let drained = pendingBuffers
    pendingBuffers.removeAll()
    tapLock.unlock()
    return drained
  }

  private func clearPendingBuffers() {
    tapLock.lock()
    pendingBuffers.removeAll()
    tapLock.unlock()
  }

  private func attachRequestAndReplayPending(_ request: SFSpeechAudioBufferRecognitionRequest, for sessionId: Int) {
    // Drain initial handoff buffers outside the lock so the audio thread stays unblocked.
    let initialReplay = drainPendingBuffers()
    for buf in initialReplay {
      request.append(buf)
    }

    // Atomically drain any buffer that arrived during replay and switch live tap delivery to `request`.
    tapLock.lock()
    let tailReplay = pendingBuffers
    pendingBuffers.removeAll()
    for buf in tailReplay {
      request.append(buf)
    }
    tapRequest = request
    tapBuffering = false
    tapSessionId = sessionId
    tapListening = true
    tapLock.unlock()
  }

  private func emitState(_ state: String, sessionId: Int) {
    lastEmittedState = state
    sendEvent("onSpeechState", ["state": state, "sessionId": sessionId])
  }

  private func scheduleStopTimeout(for sessionId: Int, reportUnflushedOnTimeout: Bool) {
    clearStopTimeoutWorkItem()
    let timeout = DispatchWorkItem { [weak self] in
      guard let self = self, self.activeSessionId == sessionId, self.sessionActive else { return }
      self.clearStopDrainRetryWorkItem()
      let hadUnflushedAudio = !self.pendingStopDrainBuffers.isEmpty || self.awaitingFinalDrainCompletion
      self.pendingStopDrainBuffers.removeAll()
      self.awaitingFinalDrainCompletion = false
      self.commitCurrentTaskTranscript(for: sessionId)
      if reportUnflushedOnTimeout && hadUnflushedAudio {
        self.sendEvent("onSpeechError", [
          "code": -1,
          "message": "Speech recognition was temporarily unavailable to finish transcribing.",
          "recoverable": true,
          "sessionId": sessionId
        ])
      }
      self.teardown(emitEnded: true)
    }
    stopTimeoutWorkItem = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9, execute: timeout)
  }

  private func scheduleStopDrainRetry(for sessionId: Int) {
    clearStopDrainRetryWorkItem()
    let retry = DispatchWorkItem { [weak self] in
      guard let self = self, self.activeSessionId == sessionId, self.sessionActive, self.userStopped else { return }
      self.stopDrainRetryWorkItem = nil
      guard !self.pendingStopDrainBuffers.isEmpty else { return }
      let buffers = self.pendingStopDrainBuffers
      if self.startFinalDrainTask(for: sessionId, buffers: buffers) {
        self.pendingStopDrainBuffers.removeAll()
        // Give the newly started drain task a full window to finish transcribing buffered audio.
        self.scheduleStopTimeout(for: sessionId, reportUnflushedOnTimeout: true)
      } else {
        self.scheduleStopDrainRetry(for: sessionId)
      }
    }
    stopDrainRetryWorkItem = retry
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: retry)
  }

  private func startFinalDrainTask(for sessionId: Int, buffers: [AVAudioPCMBuffer]) -> Bool {
    guard let recognizer = activeRecognizer, recognizer.isAvailable else { return false }
    finishCurrentTaskOnly()

    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    if useOnDeviceForSession && recognizer.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }
    for buf in buffers {
      request.append(buf)
    }
    request.endAudio()

    taskCounter += 1
    let taskId = taskCounter
    activeTaskId = taskId
    recognitionRequest = request
    currentTaskTranscript = ""

    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, self.activeSessionId == sessionId, self.activeTaskId == taskId else { return }
        if let result = result {
          let transcript = Self.cleanTranscript(result.bestTranscription.formattedString)
          if !transcript.isEmpty {
            self.currentTaskTranscript = transcript
          }
          if result.isFinal {
            self.activeTaskId = 0
            self.awaitingFinalDrainCompletion = false
            self.commitCurrentTaskTranscript(for: sessionId)
            self.teardown(emitEnded: true)
            return
          }
        }
        if error != nil {
          self.activeTaskId = 0
          let hadText = !self.currentTaskTranscript.isEmpty
          self.awaitingFinalDrainCompletion = false
          self.commitCurrentTaskTranscript(for: sessionId)
          if !hadText, let nsError = error as NSError?, nsError.code != 1110 {
            self.sendEvent("onSpeechError", [
              "code": -1,
              "message": "Speech recognition could not finish transcribing the last phrase.",
              "recoverable": true,
              "sessionId": sessionId
            ])
          }
          self.teardown(emitEnded: true)
        }
      }
    }
    return true
  }

  private func clearRestartWorkItem() {
    restartWorkItem?.cancel()
    restartWorkItem = nil
  }

  private func clearStopTimeoutWorkItem() {
    stopTimeoutWorkItem?.cancel()
    stopTimeoutWorkItem = nil
  }

  private func clearStopDrainRetryWorkItem() {
    stopDrainRetryWorkItem?.cancel()
    stopDrainRetryWorkItem = nil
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
    guard UIApplication.shared.applicationState != .background else {
      commitCurrentTaskTranscript(for: sessionId)
      teardown(emitEnded: true)
      return
    }
    guard SFSpeechRecognizer.authorizationStatus() == .authorized,
          AVAudioSession.sharedInstance().recordPermission == .granted else {
      sendEvent("onSpeechError", [
        "code": 1700,
        "message": "Microphone and speech permissions are required for voice dictation.",
        "recoverable": false,
        "sessionId": sessionId
      ])
      teardown(emitEnded: true)
      return
    }
    guard let recognizer = activeRecognizer, recognizer.isAvailable else {
      // Transient recognizer unavailability (e.g. route/network blip) uses bounded recovery.
      consecutiveServiceErrors += 1
      if consecutiveServiceErrors <= Self.maxServiceRetries {
        if lastEmittedState != "starting" {
          emitState("starting", sessionId: sessionId)
        }
        let delay: TimeInterval = consecutiveServiceErrors == 1
          ? 0.25
          : (consecutiveServiceErrors == 2 ? 0.5 : 1.0)
        scheduleTaskRestart(for: sessionId, delay: delay)
      } else {
        sendEvent("onSpeechError", [
          "code": -1,
          "message": "Speech recognition became unavailable.",
          "recoverable": true,
          "sessionId": sessionId
        ])
        teardown(emitEnded: true)
      }
      return
    }

    if !audioEngine.isRunning {
      do {
        try configureAndStartAudioEngine(for: sessionId)
      } catch {
        sendEvent("onSpeechError", [
          "code": (error as NSError).code,
          "message": "Microphone audio input could not be restored.",
          "recoverable": false,
          "sessionId": sessionId
        ])
        teardown(emitEnded: true)
        return
      }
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
    attachRequestAndReplayPending(request, for: sessionId)
    if lastEmittedState != "listening" {
      emitState("listening", sessionId: sessionId)
    }

    recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self = self, self.activeSessionId == sessionId, self.activeTaskId == taskId else { return }

        if let result = result {
          let transcript = Self.cleanTranscript(result.bestTranscription.formattedString)
          if !transcript.isEmpty {
            self.hadSpeechInTask = true
            self.consecutiveRapidEmptyErrors = 0
            self.consecutiveServiceErrors = 0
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
              self.scheduleTaskRestart(for: sessionId, delay: 0.05)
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
          let disposition = self.classifyError(nsError, elapsed: elapsed)

          switch disposition {
          case .silence:
            // Keep listening on the current backend; never auto-end on silence.
            let rapidEmpty = !self.hadSpeechInTask && elapsed < Self.rapidEmptyWindowSeconds
            self.consecutiveRapidEmptyErrors = rapidEmpty ? self.consecutiveRapidEmptyErrors + 1 : 0
            let delay: TimeInterval = !rapidEmpty
              ? 0.08
              : (self.consecutiveRapidEmptyErrors == 1 ? 0.25 : self.consecutiveRapidEmptyErrors == 2 ? 0.5 : 1.0)
            self.scheduleTaskRestart(for: sessionId, delay: delay)
            return

          case .onDeviceUnavailable:
            self.useOnDeviceForSession = false
            self.consecutiveServiceErrors = 0
            self.scheduleTaskRestart(for: sessionId, delay: 0.15)
            return

          case .taskDurationLimit:
            // Expected ~60s Apple speech task ceiling after demonstrated speech; continue seamlessly.
            self.scheduleTaskRestart(for: sessionId, delay: 0.05)
            return

          case .transientService:
            self.consecutiveServiceErrors += 1
            if self.consecutiveServiceErrors <= Self.maxServiceRetries {
              let delay: TimeInterval = self.consecutiveServiceErrors == 1
                ? 0.25
                : (self.consecutiveServiceErrors == 2 ? 0.5 : 1.0)
              self.scheduleTaskRestart(for: sessionId, delay: delay)
              return
            }

          case .fatal:
            break
          }

          self.sendEvent("onSpeechError", [
            "code": nsError.code,
            "message": error.localizedDescription,
            "recoverable": disposition != .fatal,
            "sessionId": sessionId
          ])
          self.teardown(emitEnded: true)
        }
      }
    }
  }

  private func scheduleTaskRestart(for sessionId: Int, delay: TimeInterval) {
    clearRestartWorkItem()
    // Buffer incoming audio frames during handoff so the start of the next phrase is never dropped.
    updateTapState(request: nil, buffering: true, clearPending: false, sessionId: sessionId, listening: true)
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
    clearStopDrainRetryWorkItem()
    pendingStopDrainBuffers.removeAll()
    awaitingFinalDrainCompletion = false
    lastEmittedState = ""
    sessionActive = false
    isListening = false
    userStopped = false
    activeTaskId = 0
    committedTranscript = ""
    currentTaskTranscript = ""
    hadSpeechInTask = false
    consecutiveRapidEmptyErrors = 0
    consecutiveServiceErrors = 0
    updateTapState(request: nil, buffering: false, clearPending: true, sessionId: 0, listening: false)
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

  private func classifyError(_ error: NSError, elapsed: TimeInterval) -> SpeechErrorDisposition {
    if SFSpeechRecognizer.authorizationStatus() != .authorized ||
       AVAudioSession.sharedInstance().recordPermission != .granted {
      return .fatal
    }

    let domain = error.domain
    let code = error.code

    // Audio hardware / session failures are fatal regardless of elapsed duration.
    if domain == AVFoundationErrorDomain || domain == NSOSStatusErrorDomain {
      return .fatal
    }

    // Assistant / Speech framework authorization, disabled dictation, or hardware codes are fatal.
    let fatalAssistantCodes: Set<Int> = [201, 1102, 1103, 1700]
    if fatalAssistantCodes.contains(code) {
      return .fatal
    }

    // Only 1110 ("No speech detected") is pure silence; keep on the current backend.
    if code == 1110 {
      return .silence
    }

    // If on-device recognition failed before producing any speech with a non-silence, non-fatal error,
    // fall back to standard recognition once.
    if useOnDeviceForSession && !hadSpeechInTask {
      return .onDeviceUnavailable
    }

    // Expected ~60s task ceiling only applies to task-limit/cancel codes after sustained speech,
    // never to speech-process disconnects (1101/1107) or generic recognition errors (203).
    let taskRolloverCodes: Set<Int> = [209, 216, 301]
    if hadSpeechInTask && elapsed >= Self.taskRolloverMinimumSeconds && taskRolloverCodes.contains(code) {
      return .taskDurationLimit
    }

    let transientServiceCodes: Set<Int> = [203, 209, 216, 301, 1100, 1101, 1107]
    if domain == NSURLErrorDomain || transientServiceCodes.contains(code) {
      return .transientService
    }

    return .fatal
  }

  private static func copyPCMBuffer(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard buffer.frameLength > 0,
          let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else {
      return nil
    }
    copy.frameLength = buffer.frameLength
    let channelCount = Int(buffer.format.channelCount)
    let frameCount = Int(buffer.frameLength)
    if let src = buffer.floatChannelData, let dst = copy.floatChannelData {
      for ch in 0..<channelCount {
        dst[ch].update(from: src[ch], count: frameCount)
      }
      return copy
    }
    if let src = buffer.int16ChannelData, let dst = copy.int16ChannelData {
      for ch in 0..<channelCount {
        dst[ch].update(from: src[ch], count: frameCount)
      }
      return copy
    }
    if let src = buffer.int32ChannelData, let dst = copy.int32ChannelData {
      for ch in 0..<channelCount {
        dst[ch].update(from: src[ch], count: frameCount)
      }
      return copy
    }
    return nil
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
