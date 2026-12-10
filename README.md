# OpenCalorieTracker

An open-source calorie tracker.

## Send the Android APK with T3 Code

Run **Send latest Android APK to Pixel 7a** from T3 Code’s Project actions. It downloads the newest published Android APK, including pre-alpha builds, verifies its SHA-256, and sends it over Taildrop. The machine running the action needs Node.js and the Tailscale CLI on its `PATH`, with Taildrop available to the phone.

To send to another device, run `node scripts/taildrop-latest-apk.mjs <tailscale-device-name>`.
