# Local interaction budget

Aim for less than 100 ms from a discrete input to its visible result. Measure on a release build with realistic local data. For the meal composer, target less than 50 ms to open it and to confirm an addition. Check first visits separately from repeated actions and report individual misses even when the median is low.

## Controller benchmark

Run this from the repository root on an idle machine.

```sh
OCT_BENCH=1 npm test -- localPerformance --reporter=verbose --silent=false
```

The benchmark uses in-memory SQLite, 365 days with 12 confirmed entries each, 125 personal foods and the USDA starter pack. Each operation runs 20 times. The test reports the median, p95 and maximum and fails if any timed sample reaches 100 ms. The Breakfast case has a 50 ms limit and includes saving, reading the day and running Undo. It runs separately from the functional suite because host load affects timings. It excludes setup, migration, device storage latency and UI rendering.

## Android release check

Use a hardware-accelerated Android 10 or newer device. On a clean checkout (or after changing Expo plugins), generate the native Android project first with `npx expo prebuild --platform android`. The optional `oct-frame-probe` native module lives in `tools/perf-modules/oct-frame-probe` and is autolinked via `plugins/withFrameProbe.js` only when `EXPO_PUBLIC_PROFILE_INTERACTIONS=1`, so normal production builds omit it completely.

The profiling build uses its own application ID and data directory. From the `android` directory, build a local test APK with the following command.

```sh
NODE_ENV=production EXPO_PUBLIC_PROFILE_INTERACTIONS=1 OCT_ALLOW_DEBUG_RELEASE_SIGNING=true \
  ./gradlew :app:createBundleReleaseJsAndAssets --rerun :app:assembleRelease \
  -I ../scripts/profile-android.gradle
```

Check that the output application ID ends in `.perftest` before installing. Reuse the same test data for every run. The device exercise uses 365 days of 12 confirmed entries each, 125 personal foods and a local pack with a matching food. Use synthetic data and the same keyboard, device refresh rate and build type throughout. The host benchmark above seeds only its own database.

1. Start the test build in Today. Use Add to Breakfast, search for a local food, expand it, confirm the portion and check the updated total. Undo the addition. Repeat once.
2. In History, repeat for Breakfast. Repeat for Lunch with a broad search that matches personal foods. Undo each addition.
3. Search in Library, expand a result, add it to Breakfast and Undo. Allow two seconds for any incomplete samples to be logged.

Capture one process at a time. From the repository root, run the following while the app is still open. When multiple devices are connected, select one with `ANDROID_SERIAL`.

```sh
pid=$(adb shell pidof -s org.opencalorietracker.app.perftest)
test -n "$pid" && adb logcat -d --pid="$pid" -v brief ReactNativeJS:I OctFrame:I '*:S' | \
  node scripts/check-meal-profile.mjs --suite
```

The checker exits unsuccessfully on a missing, duplicate, incomplete or over-budget measurement. It also reports any search or Progress commit that takes at least 100 ms. The suite checks for the minimum number of samples per screen and action. Omit `--suite` for a single interaction. Labels omit food names, meal names and operation IDs, so verify the actual selections and totals during the run.

- `release-to-frame` starts at Android's touch release timestamp. A view in the same React Native mount as the result registers a frame commit callback at pre-draw. The callback measures frame submission, including dispatch, async work, rendering and callback scheduling. It cannot measure physical display scanout. Always report first and repeat timings separately.
- For an open, the composer must be open. For a save, the editor must be closed and every submitted idempotency key must be present in that screen's committed data. Changes in row count alone do not qualify. The serial number joins log records without exposing the keys.
- `handler-to-commit` is the JavaScript portion. `save-transaction` times the local database transaction, including any queue wait. Neither alone verifies the 50 ms target. `[input-event]` lines report individual events which may overlap and finish before the save.
- `search-to-commit` and `progress-to-commit` are diagnostic JavaScript timings for the matching query and range. They do not establish frame latency. The Android frame check does not cover iOS or web.

Exercise the calendar, all Progress ranges, rapid typing, Show more, portion edits, water, settings and returning to an earlier tab after a write. Check the displayed values and use platform frame traces to assess the 100 ms budget outside the instrumented flows.

Before distributing, remove the profiling flag, init script and debug signing override. Rerun `:app:createBundleReleaseJsAndAssets --rerun` with the normal release tasks because Gradle can reuse the previous bundle across flag changes.

## Android emulator observations, December 30, 2026

The original timer could pass an add that took 42.9 ms from handler to React commit and 75 ms from touch release to frame submission. It also accepted an entry count change without checking the submitted operations. The frame measurements below use the corrected start and end points on the same arm64 Android emulator with the local data described above. The baseline predates the save and rendering changes in this pass. Two baseline samples also logged a spurious timeout after Undo, which was fixed by tracking completed serial numbers.

All times are milliseconds from touch release to Android frame submission. The second run used the same installed build after relaunch. The last column includes three more Today trials after returning from Library.

| Action | Baseline | After install | After relaunch |
| --- | --- | --- | --- |
| Today, open Breakfast | 77, 46 | 138, 52 | 91, 66, 43, 48, 76 |
| Today, save Breakfast | 75, 74 | 98, 60 | 62, 56, 92, 90, 57 |
| History, open Breakfast | 45 | 58 | 47 |
| History, save Breakfast | 90 | 76 | 56 |
| History, open Lunch | 48 | 50 | 40 |
| History, save Lunch | 93 | 71 | 58 |
| Library, save Breakfast | 64 | 69 | 81 |

The final build missed the 50 ms threshold on all 13 saves. The coldest open reached 138 ms. One search reached React commit in 113.5 ms. The broad History search reached React commit in 65.5 and 55.8 ms in the final runs. Warm-up and host load varied, so these small samples establish individual misses and cannot certify a device-wide speedup.
