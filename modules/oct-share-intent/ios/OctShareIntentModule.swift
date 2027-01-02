import ExpoModulesCore

/// No-op iOS stub so Apple builds resolve cleanly. OS Share Sheet intake is currently Android-only;
/// iOS support requires a separate Xcode Share Extension target + App Group entitlement.
public final class OctShareIntentModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OctShareIntent")

    Events("onSharedImageAvailable")

    Function("isAvailable") { () -> Bool in
      return false
    }

    AsyncFunction("consumePendingSharedImageAsync") { () -> [String: Any?]? in
      return nil
    }
  }
}
