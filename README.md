# Monu for TizenBrew (Samsung Tizen OS)

> **Unofficial modification of Vega.**  
> Based on Vega, developed by Vega Org and its contributors.  
> Original project: https://github.com/vega-org/vega-app  
> Licensed under the [Vega Noncommercial Share-Alike License 1.0](LICENSE).

A zero-dependency, ES5-compatible **TizenBrew application module** that brings the Vega experience to Samsung Tizen OS TVs (Tizen 3.0 – 9.0) with:

- **Zero install headaches**: Valid `package.json` matching TizenBrew's exact `moduleLoader.js` specification, strict ES5 `service.js` using only Node.js built-in modules (no npm installs needed on TV!), and a single self-contained `app/index.html` immune to TizenBrew proxy MIME issues.
- **Built-in working open media providers** (ready immediately after launch, no setup required):
  1. **Vega Open Cinema** — Curated open-source & public domain HD movies (Big Buck Bunny, Tears of Steel, Sintel, Elephants Dream, Night of the Living Dead, His Girl Friday, Charade, Nosferatu, The General, etc.).
  2. **Internet Archive** — Live search & browsing across 30,000+ free movies, sci-fi, horror, film noir, comedy, documentaries, cartoons & classic TV with direct MP4 streams & subtitles.
  3. **NASA Media** — Live HD space missions, Artemis, James Webb, ISS, Mars rovers & Apollo footage with VTT captions.
  4. **Free Live TV** — Free-to-air public live HLS channels worldwide via `iptv-org` (News, Movies, Documentary, Science, Music, Kids, Sports).
- **Full Vega custom provider compatibility**: Add any Vega-compatible provider repository right inside **Providers & Extensions** (`username`, `user/repo`, `user@cb`, `user@gl`, `user@bb`, GitHub/Codeberg/GitLab/Bitbucket URL, or custom `manifest.json` URL).
- **Built-in TV Backend Service (`service/service.js`)**:
  - Local CORS-bypassing HTTP/HTTPS proxy (`/proxy`) with custom `Referer`/`Origin`/`User-Agent`/`Cookie` & `Range` seeking support
  - Smart HLS (`.m3u8`) playlist rewriter (`/hls`) so header-protected HLS streams play natively on Samsung TV
  - Subtitle proxy & SRT → WebVTT converter (`/sub`)
  - Sandboxed Vega provider runtime with `axios`, `cheerio`-compatible HTML parser, `fetch`, `Crypto`, cookie jar, `getBaseUrl`, and `kvStore`
  - Persistent disk storage with automatic in-memory + `localStorage` fallback
- **Authentic Vega 10-foot TV UI**:
  - Full Samsung remote D-Pad spatial navigation + color shortcuts (`Red`: Providers, `Green`: Search, `Yellow`: Library, `Blue`: Settings) + media playback keys
  - On-screen TV keyboard for Search (single provider or **All Providers**!)
  - Continue Watching with resume & Watchlist
  - Dual-engine video player: HTML5 `<video>` + automatic **Samsung AVPlay** fallback for older Tizen 3.0/4.0 TVs lacking native HLS
  - 5 Vega accent seed themes (White, Tomato, Blue, Lavender, Gray)

---

## How to Install via TizenBrew (Zero Issues)

1. **Upload this folder to a public GitHub repository** (for example `mohit-harne/Monu_App`):
   ```bash
   git init
   git add .
   git commit -m "Initial Monu TizenBrew module"
   git branch -M main
   git remote add origin https://github.com/mohit-harne/Monu_App.git
   git push -u origin main
   ```
   *(Make sure `package.json`, `app/index.html`, and `service/service.js` sit directly at the root of your repo.)*

2. **Install in TizenBrew on your Samsung TV**:
   - Open **TizenBrew** on your Samsung TV.
   - Go to **Module Manager** → **Add GitHub Module**.
   - Enter:
     ```
     mohit-harne/Monu_App
     ```
   - Press OK / Enter. TizenBrew fetches `package.json`, `app/index.html`, and `service/service.js` automatically from jsDelivr (`https://cdn.jsdelivr.net/gh/mohit-harne/Monu_App/...`).
   - Return to **Home** and launch **Monu**!

> **Tip**: If jsDelivr caches an older commit after you push updates, you can tag a release or install with `@branch` / `@v1.1.0` (e.g. `mohit-harne/Monu_App@v1.1.0`).

---

## Adding Custom Vega Provider Repositories

Inside **Vega TV** on your TV:
1. Open **Providers** (or press the **Red** button on your remote).
2. Scroll to **Add Custom Vega Provider Repository**.
3. Enter any Vega-compatible source:
   - GitHub username (automatically resolves `<user>/vega-providers`)
   - `username/repo`
   - Full GitHub / Codeberg / GitLab / Bitbucket repo URL
   - Direct `https://.../manifest.json` URL
4. Select **Fetch Manifest**, then click any provider to install it.
5. Switch back to **Home** — your installed provider loads with the exact same Vega UI, search, info, episode list, and proxy-enabled video player!

> Note on older TVs (Tizen 3.0–5.0 / Node v4.4.3): The Vega TV app and its 4 built-in providers are strictly ES5 and work on every Tizen version. Third-party external Vega provider scripts compiled with ES2017+ (`async/await`) require Tizen 5.5+ (2020 or newer Samsung TVs) with a newer Node.js runtime.

---

## Local Preview & Verification on Windows

```bash
# Run automated verification (package.json, strict ES5 checks, live providers, HLS proxy)
npm test

# Preview the TV app + live local service in your browser at http://127.0.0.1:3000
npm run dev
```

Use arrow keys, `Enter`, and `Esc` to navigate exactly like a Samsung TV remote!

---

## Remote Control Shortcuts

| Key | Action |
|---|---|
| `D-Pad Arrows` | Navigate posters, menus, and on-screen keyboard |
| `OK / Enter` | Select / Play / Pause |
| `Back / Return` | Close modal/player/info, return to Home |
| `Play / Pause` | Toggle playback |
| `Rewind / Fast Forward` | Seek -15s / +15s |
| `Red` | Open Providers |
| `Green` | Open Search |
| `Yellow` | Open Library |
| `Blue` | Open Settings |

---

## License & Attribution

- **Vega Noncommercial Share-Alike License 1.0** — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
- Based on **Vega**, developed by Vega Org and its contributors: https://github.com/vega-org/vega-app.
- **Unofficial modification of Vega** created for Samsung Tizen TV / TizenBrew compatibility.
- This project does not host or distribute copyrighted media. Built-in providers connect only to legal, open/public-domain sources (Blender/Archive.org, NASA, iptv-org public broadcasts).
