# Pizza Density — Android shell

Tiny WebView wrapper (one activity, ~150 lines Kotlin, no business logic).
Everything visual and all data live in the web app; this shell only adds:

- **Location on launch**: asks once, passes `?lat=&lon=` → the landing map opens
  centered on your area with a "You are here" dot (see index.html handshake).
- App behavior: dark splash, pull-to-refresh, back = browser back, external links
  open in the real browser, orange progress bar.
- `Config.kt` holds the single `URL` constant — **change it when the real domain
  replaces the Olares preview URL.**

## Why a WebView shell now, TWA later
While the site lives on a preview URL this is the honest minimal wrapper.
Once on a real domain + PWA manifest, switch to a **Trusted Web Activity**
(`bubblewrap init --manifest https://pizzadensity.com/manifest.webmanifest`) for
Play Store compliance, automatic updates and shared cookies — the shell folder
then only keeps `asset_statements`.

## Build
1. Open `android-app/` in Android Studio (it will generate the Gradle wrapper).
   CLI alternative: `gradle wrapper --gradle-version 8.7 && ./gradlew assembleDebug`
2. `adb install app/build/outputs/apk/debug/app-debug.apk`

## Structure
```
android-app/
  app/src/main/java/com/pizzadensity/app/
    MainActivity.kt   WebView + permissions + back/refresh
    Config.kt         the URL you're wrapping
  app/src/main/res/   theme + adaptive pizza-slice icon
```

Not included on purpose: Firebase, analytics, login, push. Push becomes relevant
with `place_history` (Phase 4 of architecture.md) — via web push first.
