/**
 * .detoxrc.js — Detox configuration for Halqa mobile (Detox 20.51.4)
 *
 * iOS  : ios.sim.debug  — referenced by e2e-consent.yml mobile-ios-consent job
 * Android: android.emu.debug — referenced by e2e-consent.yml mobile-android-consent job
 *
 * BLOCKED (local): Android emulator is unavailable in the local dev environment.
 * Android configuration is defined here so the CI emulator-runner job resolves it.
 * iOS configuration requires a macOS host with Xcode installed.
 */

/** @type {import('detox').DetoxConfig} */
module.exports = {
  testRunner: {
    args: {
      $0: 'jest',
      config: 'e2e/jest.config.js',
    },
    jest: {
      setupTimeout: 120000,
    },
  },

  apps: {
    'ios.debug': {
      type: 'ios.app',
      // Built by `detox build --configuration ios.sim.debug`
      // Uses the Expo-managed build output path.
      binaryPath: 'ios/build/Build/Products/Debug-iphonesimulator/HalqaMobile.app',
      build:
        'xcodebuild -workspace ios/HalqaMobile.xcworkspace -scheme HalqaMobile -configuration Debug -sdk iphonesimulator -derivedDataPath ios/build',
    },
    'android.debug': {
      type: 'android.apk',
      // Built by `detox build --configuration android.emu.debug`
      binaryPath: 'android/app/build/outputs/apk/debug/app-debug.apk',
      build:
        'cd android && ./gradlew assembleDebug assembleAndroidTest -DtestBuildType=debug && cd ..',
      reversePorts: [
        // Reverse-forward the backend port so the emulator can reach the host.
        5000,
      ],
    },
  },

  devices: {
    'ios.simulator': {
      type: 'ios.simulator',
      device: {
        type: 'iPhone 15',
        os: 'iOS 17.5',
      },
    },
    'android.emulator': {
      type: 'android.emulator',
      device: {
        // Must match the AVD name created by reactivecircus/android-emulator-runner
        // in CI (api-level: 33, profile: pixel_5 → AVD name "Pixel_5_API_33").
        avdName: 'Pixel_5_API_33',
      },
    },
  },

  configurations: {
    /**
     * iOS simulator — debug build
     * Used by: mobile-ios-consent CI job
     *   npx detox build  --configuration ios.sim.debug
     *   npx detox test   --configuration ios.sim.debug e2e/voice-consent.e2e.ts
     */
    'ios.sim.debug': {
      device: 'ios.simulator',
      app: 'ios.debug',
    },

    /**
     * Android emulator — debug build
     * Used by: mobile-android-consent CI job
     *   npx detox build  --configuration android.emu.debug
     *   npx detox test   --configuration android.emu.debug e2e/voice-consent.android.e2e.ts
     *
     * BLOCKED locally: no emulator available in this environment.
     */
    'android.emu.debug': {
      device: 'android.emulator',
      app: 'android.debug',
    },
  },
};
