/*
 * Builds the standalone Samsung Tizen .wgt package from the shared Monu source:
 *  - Syncs version from package.json into tizen-wgt/config.xml
 *  - Copies app/index.html into tizen-wgt/index.html with $WEBAPIS/webapis/webapis.js + tizen-boot.js
 *  - Copies service/service.js into tizen-wgt/service/service.js
 *  - Packages tizen-wgt/ contents into dist/Monu-unsigned.wgt (ready for signing!)
 */
'use strict';

var fs = require('fs');
var path = require('path');
var cp = require('child_process');

var ROOT = path.join(__dirname, '..');
var WGT_DIR = path.join(ROOT, 'tizen-wgt');
var DIST_DIR = path.join(ROOT, 'dist');

var pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
var ver = pkg.version || '1.6.0';

// 1. Sync version in config.xml (<widget ... version="x.y.z">, never touch <?xml version="1.0"?>)
var cfgPath = path.join(WGT_DIR, 'config.xml');
var cfgXml = fs.readFileSync(cfgPath, 'utf8');
cfgXml = cfgXml.replace(/(<widget\b[^>]*\bversion=")[^"]+(")/, '$1' + ver + '$2');
fs.writeFileSync(cfgPath, cfgXml, 'utf8');

// 2. Build tizen-wgt/index.html with Samsung webapis.js + standalone boot shim
var html = fs.readFileSync(path.join(ROOT, 'app', 'index.html'), 'utf8');
var inject = '\n<script type="text/javascript" src="$WEBAPIS/webapis/webapis.js"></script>\n' +
             '<script type="text/javascript" src="tizen-boot.js"></script>\n';
if (html.indexOf('$WEBAPIS/webapis/webapis.js') === -1) {
  html = html.replace('</head>', inject + '</head>');
}
fs.writeFileSync(path.join(WGT_DIR, 'index.html'), html, 'utf8');

// 3. Copy latest backend service into tizen-wgt/service/service.js
var svcDestDir = path.join(WGT_DIR, 'service');
if (!fs.existsSync(svcDestDir)) fs.mkdirSync(svcDestDir, { recursive: true });
fs.copyFileSync(path.join(ROOT, 'service', 'service.js'), path.join(svcDestDir, 'service.js'));

// 4. Create dist/Monu-unsigned.wgt (ZIP archive with config.xml at root)
if (!fs.existsSync(DIST_DIR)) fs.mkdirSync(DIST_DIR, { recursive: true });
var zipPath = path.join(DIST_DIR, 'Monu-unsigned.zip');
var wgtPath = path.join(DIST_DIR, 'Monu-unsigned.wgt');
try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) {}
try { if (fs.existsSync(wgtPath)) fs.unlinkSync(wgtPath); } catch (e) {}

// Include only widget runtime files (exclude INSTALL.md)
var stageDir = path.join(DIST_DIR, '_stage');
try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (e) {}
fs.mkdirSync(stageDir, { recursive: true });
fs.mkdirSync(path.join(stageDir, 'service'), { recursive: true });
fs.copyFileSync(path.join(WGT_DIR, 'config.xml'), path.join(stageDir, 'config.xml'));
fs.copyFileSync(path.join(WGT_DIR, 'icon.png'), path.join(stageDir, 'icon.png'));
fs.copyFileSync(path.join(WGT_DIR, 'index.html'), path.join(stageDir, 'index.html'));
fs.copyFileSync(path.join(WGT_DIR, 'tizen-boot.js'), path.join(stageDir, 'tizen-boot.js'));
fs.copyFileSync(path.join(WGT_DIR, 'service', 'index.js'), path.join(stageDir, 'service', 'index.js'));
fs.copyFileSync(path.join(WGT_DIR, 'service', 'service.js'), path.join(stageDir, 'service', 'service.js'));

if (process.platform === 'win32') {
  // Use .NET ZipFile with forward-slash entry names (Tizen-safe) and avoid Write-Progress console buffer errors
  var psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.IO.Compression",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "$stage = '" + stageDir.replace(/'/g, "''") + "'",
    "$zipPath = '" + zipPath.replace(/'/g, "''") + "'",
    "if (Test-Path $zipPath) { Remove-Item $zipPath -Force }",
    "$zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)",
    "try {",
    "  Get-ChildItem -Path $stage -Recurse -File | ForEach-Object {",
    "    $rel = $_.FullName.Substring($stage.Length + 1).Replace('\\', '/')",
    "    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null",
    "  }",
    "} finally {",
    "  $zip.Dispose()",
    "}"
  ].join('; ');
  cp.execFileSync('powershell', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
} else {
  cp.execFileSync('zip', ['-r', zipPath, '.'], { cwd: stageDir, stdio: 'inherit' });
}
fs.renameSync(zipPath, wgtPath);
try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (e) {}

var sizeKb = Math.round(fs.statSync(wgtPath).size / 1024);
console.log('\n[build-wgt] Built standalone Tizen widget: dist/Monu-unsigned.wgt (' + sizeKb + ' KB, v' + ver + ')');
console.log('[build-wgt] Next: sign & install using Tizen Studio CLI or see tizen-wgt/INSTALL.md');
