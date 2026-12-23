# Install **Monu** as a Standalone Samsung TV App (`.wgt`)

This gives **Monu** its own dedicated **`M` app icon** right on your Samsung TV Home row next to Netflix, Prime Video, and YouTube — completely independent of TizenBrew!

> **Good news**: Once installed, future updates (`v1.7.0`, `v2.0.0`, etc.) STILL appear inside **Monu** via the built-in **OTA Update Pop-Up** — you do **not** need to re-sideload the `.wgt` for normal updates!

---

## Step 1: Turn on Developer Mode on Your Samsung TV
1. Go to **Apps** on your Samsung TV.
2. Press **`1 2 3 4 5`** on your remote (number pad / on-screen numbers).
3. Switch **Developer Mode** to **ON**.
4. Enter your **PC's local IP address** (find it on Windows with `ipconfig` → `IPv4 Address`).
5. **Hold the Power button** on your remote until the TV fully reboots.

---

## Step 2: Install Tizen Studio (CLI or Full) + Samsung Certificate
1. Install **Tizen Studio** (or **Tizen Studio CLI**): https://developer.tizen.org/development/tizen-studio/download
2. In **Package Manager**, install:
   - **TV Extensions** (Samsung TV SDK)
   - **Samsung Certificate Extension**
3. Connect to your TV from Command Prompt / PowerShell:
   ```powershell
   sdb connect YOUR_TV_IP
   sdb devices
   ```
   *(Replace `YOUR_TV_IP` with your TV's IP from Settings → Network → Network Status.)*
4. Open **Tizen Certificate Manager**:
   - Create a **Samsung** certificate profile (e.g. name it `monu`).
   - Sign in with a free Samsung account.
   - Select your connected TV's **DUID** (auto-detected when connected via `sdb`).
   - Privilege level: **Public** (all privileges in `config.xml` are `public`-level!).

---

## Step 3: Build, Sign & Install **Monu**
From the root of this repository (`Monu_App`):

```powershell
# 1. Build unsigned .wgt (bundles latest app/index.html + service/service.js + icon.png + config.xml)
npm run build:wgt

# 2. Sign with your Samsung certificate profile (replace "monu" if you named it differently)
tizen package -t wgt -s monu -- tizen-wgt -o dist

# 3. Install directly onto your Samsung TV!
tizen install -n Monu.wgt -t YOUR_TV_NAME -- dist
```

*(You can see `YOUR_TV_NAME` by running `sdb devices`.)*

---

## Step 4: Launch & Pin **Monu**
1. On your Samsung TV, open **Apps** → scroll to **Downloaded App** / recent apps.
2. You'll see the **Monu** tile with its custom **`M`** icon!
3. Highlight **Monu** → press **Down** → **Add to Home** so it sits right next to Netflix & YouTube!
4. Launch **Monu** — the bundled background `MonuService` starts automatically, and native **Samsung AVPlay** (`$WEBAPIS/webapis/webapis.js`) is enabled out of the box!

---

## Notes & Troubleshooting
- **Same port `:8787` as TizenBrew**: If you still have TizenBrew's Monu open in the background, Monu automatically checks ports `8787–8790` and picks a free one (or you can exit TizenBrew completely so standalone Monu owns `:8787`).
- **Tizen 3.0–9.0 compatible**: `config.xml` targets `required_version="3.0"`, and both `app/index.html` and `service/service.js` are strict ES5.
- **Re-signing tip**: If `tizen install` fails with `Signature Invalid`, verify your TV's exact **DUID** is listed in your Samsung Distributor Certificate (`certificate.xml`).
