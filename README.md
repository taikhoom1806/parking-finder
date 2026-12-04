# Parking Finder

Forget where you parked? Tap one button when you leave your car, and Parking Finder remembers the spot.

<p align="center">
  <img src="docs/screenshot-main.png" alt="Parking Finder main screen with a saved spot: time saved, address and map preview" width="300">
</p>

- **One-tap save:** stores your car's GPS position, with the time it was saved.
- **Address and map preview:** shows the street address and a small map of the spot.
- **Floor and bay number:** for multi-storey car parks and garages.
- **Walk back to it:** tap the map to open the spot in your maps app (default maps, Google Maps or Waze).
- **Works offline:** saving needs only GPS. The address and map fill in once you're back online.
- **History:** spots you saved before are kept, so an accidental save can be undone or restored.

Built with React Native and TypeScript. Android is the main target.

## Install it on your Android phone

You need a computer to build the app once. After that, the app runs on your phone on its own.

### 1. Set up your computer (one time)

- [Node.js](https://nodejs.org) 22.11 or newer
- [Android Studio](https://developer.android.com/studio). It includes the Android SDK and the Java JDK the build needs. Follow React Native's [environment setup guide](https://reactnative.dev/docs/set-up-your-environment?platform=android) (Android tab) to set `ANDROID_HOME` and `JAVA_HOME`.

### 2. Get the code and a map key

```sh
git clone https://github.com/taikhoom1806/parking-finder.git
cd parking-finder
npm install
```

> **Windows:** clone into a short folder path, such as `C:\dev\parking-finder`. The release build compiles native code, and from a deep folder (for example inside `Desktop\Projects\...`) some of the files it generates go past Windows' 260-character path limit. The build then fails with `Filename longer than 260 characters`.

The map preview uses [Geoapify](https://myprojects.geoapify.com). Its free plan is enough. Create a project there, then copy the example config and paste your API key into it:

```sh
cp config.example.ts config.ts     # Windows PowerShell: Copy-Item config.example.ts config.ts
```

`config.ts` is gitignored, so your key stays out of git. The app won't build without this file.

You can also put a contact email in `NOMINATIM_CONTACT`. This is optional. It's sent with the address lookups, which OpenStreetMap's usage policy asks for.

### 3. Build the app

```sh
cd android
./gradlew assembleRelease          # Windows: .\gradlew.bat assembleRelease
```

The finished app is at `android/app/build/outputs/apk/release/app-release.apk`.

### 4. Put it on your phone

**Option A: copy the file over (no cable setup)**

1. Send `app-release.apk` to your phone, for example by email, Google Drive or a USB file transfer.
2. Open it on the phone. Android asks you to allow installing apps from that source (Files, Chrome, Drive and so on). Allow it, then tap **Install**.
3. If Play Protect warns that it doesn't recognise the app, choose **Install anyway**. It does this for any app that doesn't come from the Play Store.

**Option B: install over USB**

1. On the phone, turn on **Developer options**: open **Settings > About phone** and tap **Build number** seven times.
2. In **Settings > System > Developer options**, turn on **USB debugging**.
3. Connect the phone with a USB cable and accept the "Allow USB debugging?" prompt.
4. Check that the computer can see the phone, then install the app:

```sh
adb devices                        # your phone should be listed as "device"
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

`adb` comes with Android Studio, in `<Android SDK>/platform-tools`.

The first time you save a spot, allow location access. "While using the app" is enough, and either precise or approximate location works.

> This build is signed with React Native's shared debug key. That's fine for installing on your own phone, but not for the Play Store. To publish there, follow [Publishing to Google Play](https://reactnative.dev/docs/signed-apk-android) to create your own signing key.

## iPhone

The iOS project is included, but it isn't the main target and hasn't been tested much. It needs a Mac with Xcode:

```sh
bundle install
cd ios && bundle exec pod install && cd ..
npm run ios -- --device            # with the iPhone connected by cable
```

With a free Apple ID, Xcode can sign the app for your own iPhone. That kind of install stops working after 7 days.

## Development

While you're working on the code, run the debug build. It reloads as soon as you save a file.

```sh
npm start                          # Metro bundler, keep it running
npm run android                    # build and install on a connected phone or emulator
```

A phone connected over USB with USB debugging works just like an emulator here.

```sh
npm test                           # Jest tests
npm run lint                       # ESLint
npx tsc --noEmit                   # type-check
```

All of the app's code is in `App.tsx`. [`CLAUDE.md`](CLAUDE.md) describes how it's put together.

## Credits

- Addresses: [OpenStreetMap Nominatim](https://nominatim.org) (© OpenStreetMap contributors)
- Map previews: [Geoapify](https://www.geoapify.com)
