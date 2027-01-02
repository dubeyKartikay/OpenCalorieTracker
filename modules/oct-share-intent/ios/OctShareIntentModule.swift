import ExpoModulesCore

public final class OctShareIntentModule: Module {
  public func definition() -> ModuleDefinition {
    Name("OctShareIntent")

    Events("onSharedImageAvailable", "onSharedImageError")

    Function("isAvailable") { () -> Bool in
      return false
    }

    AsyncFunction("consumePendingSharedImageAsync") { () -> [String: Any?]? in
      return nil
    }
  }
}
