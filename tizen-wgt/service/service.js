/* eslint-disable */
/*
 * Vega TV TizenBrew Service (ES5 compatible - Node.js v4.4.3+)
 * Zero external runtime dependencies: uses only Node.js built-in modules.
 *
 * Provides:
 *  - CORS-bypassing HTTP/HTTPS proxy with custom headers & Range support (/proxy)
 *  - HLS (.m3u8) playlist rewriter & segment proxy (/hls)
 *  - Subtitle fetcher & SRT->VTT converter (/sub)
 *  - Full Vega provider repo loader, installer & sandbox runner (/api/provider/*)
 *  - Built-in working open media providers (Open Cinema, Internet Archive, NASA Media, Free Live TV)
 *  - Persistent JSON storage fallback (/api/storage)
 *
 * Based on Vega, developed by Vega Org and its contributors.
 * Original project: https://github.com/vega-org/vega-app
 */
'use strict';

(function () {
  var http = require('http');
  var https = require('https');
  var urlMod = require('url');
  var querystring = require('querystring');
  var zlib = require('zlib');
  var crypto = require('crypto');
  var vm = require('vm');
  var fs = require('fs');
  var path = require('path');
  var os = require('os');

  // Guard against double-starting inside the same TizenBrew vm context
  if (typeof global !== 'undefined' && global.__VEGA_TV_SERVICE_STARTED__) {
    return;
  }

  var SERVICE_VERSION = '2.0.0';
  var MONU_REPO = 'mohit-harne/Monu_App';
  var DEFAULT_PORTS = [8787, 8788, 8789, 8790];
  var activePort = 8787;

  var COMMON_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  // =========================================================================
  // ES5 Utility Helpers
  // =========================================================================
  function strStartsWith(str, prefix) {
    return String(str || '').indexOf(prefix) === 0;
  }

  function strEndsWith(str, suffix) {
    var s = String(str || '');
    var suf = String(suffix || '');
    return s.length >= suf.length && s.indexOf(suf, s.length - suf.length) === s.length - suf.length;
  }

  function strContains(str, sub) {
    return String(str || '').indexOf(sub) !== -1;
  }

  function arrIncludes(arr, item) {
    if (!arr) return false;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i] === item) return true;
    }
    return false;
  }

  function assignObj(target) {
    var out = target || {};
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src || typeof src !== 'object') continue;
      for (var k in src) {
        if (Object.prototype.hasOwnProperty.call(src, k)) {
          out[k] = src[k];
        }
      }
    }
    return out;
  }

  function cloneHeaders(h) {
    var out = {};
    if (!h || typeof h !== 'object') return out;
    for (var k in h) {
      if (Object.prototype.hasOwnProperty.call(h, k) && h[k] !== undefined && h[k] !== null) {
        out[k] = String(h[k]);
      }
    }
    return out;
  }

  function hasHeader(headers, name) {
    var lower = name.toLowerCase();
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === lower) {
        return true;
      }
    }
    return false;
  }

  function getHeader(headers, name) {
    var lower = name.toLowerCase();
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === lower) {
        return headers[k];
      }
    }
    return undefined;
  }

  function setHeaderCI(headers, name, value) {
    var lower = name.toLowerCase();
    for (var k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === lower) {
        delete headers[k];
      }
    }
    headers[name] = value;
  }

  function safeJsonParse(str, fallback) {
    try {
      return JSON.parse(str);
    } catch (e) {
      return fallback;
    }
  }

  function resolveUrl(base, relative) {
    if (!relative) return base;
    if (/^https?:\/\//i.test(relative)) return relative;
    if (/^\/\//.test(relative)) {
      var bp = urlMod.parse(base);
      return (bp.protocol || 'https:') + relative;
    }
    try {
      return urlMod.resolve(base, relative);
    } catch (e) {
      return relative;
    }
  }

  function encodeB64(str) {
    try {
      if (typeof Buffer.from === 'function') {
        return Buffer.from(String(str), 'utf8').toString('base64');
      }
    } catch (e) {}
    return new Buffer(String(str), 'utf8').toString('base64');
  }

  function decodeB64(str) {
    try {
      if (typeof Buffer.from === 'function') {
        return Buffer.from(String(str), 'base64').toString('utf8');
      }
    } catch (e) {}
    return new Buffer(String(str), 'base64').toString('utf8');
  }

  function bufFrom(data, enc) {
    try {
      if (typeof Buffer.from === 'function') {
        return enc ? Buffer.from(data, enc) : Buffer.from(data);
      }
    } catch (e) {}
    return enc ? new Buffer(data, enc) : new Buffer(data);
  }

  // Minimal Promise polyfill for Node v4 (Node v4.4.3 actually has native Promise, this is just a safeguard)
  var PromiseImpl = typeof Promise !== 'undefined' ? Promise : null;

  // =========================================================================
  // Simple Persistent Storage (disk with in-memory fallback)
  // =========================================================================
  var storeData = {
    kv: {},
    providers: {}, // key: author + '::' + value -> providerRecord
    providerKv: {}, // key: author + '/' + value -> { k: v }
    baseUrlCache: {}, // key: providerValue -> { url, time }
    ota: null // { version, tag, html, serviceCode, updatedAt }
  };

  var storeFilePath = null;
  function detectStorePath() {
    var candidates = [];
    try {
      var home = os.homedir ? os.homedir() : '';
      if (home) candidates.push(path.join(home, '.vega-tv-store.json'));
    } catch (e) {}
    try {
      candidates.push(path.join(os.tmpdir(), 'vega-tv-store.json'));
    } catch (e) {}
    for (var i = 0; i < candidates.length; i++) {
      try {
        var testFile = candidates[i];
        var dir = path.dirname(testFile);
        if (fs.existsSync(dir)) {
          fs.writeFileSync(testFile + '.tmp', 'ok');
          fs.unlinkSync(testFile + '.tmp');
          return testFile;
        }
      } catch (e) {}
    }
    return null;
  }

  function loadStore() {
    storeFilePath = detectStorePath();
    if (!storeFilePath) return;
    try {
      if (fs.existsSync(storeFilePath)) {
        var raw = fs.readFileSync(storeFilePath, 'utf8');
        var parsed = safeJsonParse(raw, null);
        if (parsed && typeof parsed === 'object') {
          if (parsed.kv) storeData.kv = parsed.kv;
          if (parsed.providers) storeData.providers = parsed.providers;
          if (parsed.providerKv) storeData.providerKv = parsed.providerKv;
          if (parsed.baseUrlCache) storeData.baseUrlCache = parsed.baseUrlCache;
          if (parsed.ota && typeof parsed.ota === 'object') storeData.ota = parsed.ota;
        }
      }
    } catch (e) {}
  }

  var saveTimer = null;
  function scheduleSaveStore() {
    if (!storeFilePath) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      try {
        fs.writeFileSync(storeFilePath, JSON.stringify(storeData), 'utf8');
      } catch (e) {}
    }, 300);
  }

  loadStore();

  // =========================================================================
  // Simple In-Memory Cookie Jar (per author + host)
  // =========================================================================
  var cookieJar = {}; // author -> host -> { name: value }

  function storeCookiesFromResponse(author, targetUrl, headers) {
    if (!author || !headers) return;
    var setCookie = getHeader(headers, 'set-cookie');
    if (!setCookie) return;
    var list = Array.isArray(setCookie) ? setCookie : [setCookie];
    var parsed = urlMod.parse(targetUrl);
    var host = (parsed.hostname || '').toLowerCase();
    if (!host) return;
    if (!cookieJar[author]) cookieJar[author] = {};
    if (!cookieJar[author][host]) cookieJar[author][host] = {};
    for (var i = 0; i < list.length; i++) {
      var line = String(list[i] || '').split(';')[0];
      var eq = line.indexOf('=');
      if (eq > 0) {
        var name = line.slice(0, eq).trim();
        var val = line.slice(eq + 1).trim();
        if (name) cookieJar[author][host][name] = val;
      }
    }
  }

  function getCookiesMap(author, targetUrl) {
    if (!author || !cookieJar[author]) return {};
    var parsed = urlMod.parse(targetUrl);
    var host = (parsed.hostname || '').toLowerCase();
    var out = {};
    for (var storedHost in cookieJar[author]) {
      if (!Object.prototype.hasOwnProperty.call(cookieJar[author], storedHost)) continue;
      if (host === storedHost || strEndsWith(host, '.' + storedHost)) {
        assignObj(out, cookieJar[author][storedHost]);
      }
    }
    return out;
  }

  function getCookieHeader(author, targetUrl) {
    var map = getCookiesMap(author, targetUrl);
    var parts = [];
    for (var k in map) {
      if (Object.prototype.hasOwnProperty.call(map, k)) {
        parts.push(k + '=' + map[k]);
      }
    }
    return parts.join('; ');
  }

  // =========================================================================
  // Core HTTP/HTTPS Request Engine (redirects, gzip/deflate, timeout, cookies)
  // =========================================================================
  function decompressBuffer(buf, encoding, cb) {
    var enc = String(encoding || '').toLowerCase();
    if (enc === 'gzip') {
      zlib.gunzip(buf, function (err, res) { cb(null, err ? buf : res); });
    } else if (enc === 'deflate') {
      zlib.inflate(buf, function (err, res) {
        if (!err) return cb(null, res);
        zlib.inflateRaw(buf, function (err2, res2) { cb(null, err2 ? buf : res2); });
      });
    } else if (enc === 'br' && typeof zlib.brotliDecompress === 'function') {
      zlib.brotliDecompress(buf, function (err, res) { cb(null, err ? buf : res); });
    } else {
      cb(null, buf);
    }
  }

  function httpRequest(opts, cb) {
    var targetUrl = opts.url;
    var method = (opts.method || 'GET').toUpperCase();
    var headers = cloneHeaders(opts.headers);
    var body = opts.body;
    var timeout = opts.timeout || 15000;
    var maxRedirects = typeof opts.maxRedirects === 'number' ? opts.maxRedirects : 8;
    var redirectCount = opts._redirectCount || 0;
    var cookieAuthor = opts.cookieAuthor || '';

    if (!/^https?:\/\//i.test(targetUrl)) {
      return cb(new Error('Invalid URL: ' + targetUrl));
    }

    if (!hasHeader(headers, 'user-agent')) {
      headers['User-Agent'] = COMMON_HEADERS['User-Agent'];
    }
    if (!hasHeader(headers, 'accept-language')) {
      headers['Accept-Language'] = COMMON_HEADERS['Accept-Language'];
    }
    if (!hasHeader(headers, 'accept-encoding') && !opts.rawStream) {
      headers['Accept-Encoding'] = typeof zlib.brotliDecompress === 'function' ? 'gzip, deflate, br' : 'gzip, deflate';
    }
    if (cookieAuthor && !hasHeader(headers, 'cookie')) {
      var ck = getCookieHeader(cookieAuthor, targetUrl);
      if (ck) headers['Cookie'] = ck;
    }

    var bodyBuf = null;
    if (body !== undefined && body !== null && method !== 'GET' && method !== 'HEAD') {
      if (Buffer.isBuffer(body)) {
        bodyBuf = body;
      } else if (typeof body === 'string') {
        bodyBuf = bufFrom(body, 'utf8');
      } else if (typeof body === 'object') {
        var ct = String(getHeader(headers, 'content-type') || '');
        if (strContains(ct, 'x-www-form-urlencoded')) {
          bodyBuf = bufFrom(querystring.stringify(body), 'utf8');
        } else {
          bodyBuf = bufFrom(JSON.stringify(body), 'utf8');
          if (!ct) headers['Content-Type'] = 'application/json';
        }
      }
      if (bodyBuf && !hasHeader(headers, 'content-length')) {
        headers['Content-Length'] = String(bodyBuf.length);
      }
    }

    var parsed;
    try {
      parsed = urlMod.parse(targetUrl);
    } catch (e) {
      return cb(e);
    }

    var isHttps = parsed.protocol === 'https:';
    var transport = isHttps ? https : http;
    var reqOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.path || '/',
      method: method,
      headers: headers,
      rejectUnauthorized: false
    };

    var done = false;
    function finish(err, res) {
      if (done) return;
      done = true;
      cb(err, res);
    }

    var req = transport.request(reqOpts, function (res) {
      storeCookiesFromResponse(cookieAuthor, targetUrl, res.headers);
      var status = res.statusCode || 0;
      var loc = res.headers['location'];

      if (loc && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && redirectCount < maxRedirects) {
        var nextUrl = resolveUrl(targetUrl, loc);
        res.resume();
        var nextMethod = (status === 303 || ((status === 301 || status === 302) && method === 'POST')) ? 'GET' : method;
        var nextHeaders = cloneHeaders(headers);
        delete nextHeaders['Host'];
        delete nextHeaders['host'];
        if (nextMethod === 'GET') {
          delete nextHeaders['Content-Length'];
          delete nextHeaders['content-length'];
          delete nextHeaders['Content-Type'];
          delete nextHeaders['content-type'];
        }
        return httpRequest({
          url: nextUrl,
          method: nextMethod,
          headers: nextHeaders,
          body: nextMethod === 'GET' ? null : bodyBuf,
          timeout: timeout,
          maxRedirects: maxRedirects,
          _redirectCount: redirectCount + 1,
          cookieAuthor: cookieAuthor,
          rawStream: opts.rawStream
        }, finish);
      }

      if (opts.rawStream) {
        return finish(null, {
          status: status,
          statusText: res.statusMessage || '',
          headers: res.headers,
          url: targetUrl,
          stream: res
        });
      }

      // Guard: never buffer huge binary media/download responses into RAM during scraper calls!
      // (e.g. providers that follow a 302 redirect only to read res.url / responseUrl of a signed video URL)
      var resCt = String(res.headers['content-type'] || '').toLowerCase();
      var resDisp = String(res.headers['content-disposition'] || '').toLowerCase();
      var resLen = parseInt(res.headers['content-length'] || '0', 10) || 0;
      var isPlaylist = strContains(resCt, 'mpegurl') || /\.m3u8(\?|$)/i.test(targetUrl);
      var isLargeMedia = !isPlaylist && (
        (strStartsWith(resCt, 'video/') || strStartsWith(resCt, 'audio/') ||
          (strContains(resDisp, 'attachment') && /\.(mkv|mp4|avi|mov|webm|zip|iso)(\?|$)/i.test(targetUrl + resDisp)) ||
          (resCt === 'application/octet-stream' && resLen > 5 * 1024 * 1024)) &&
        !opts.allowLargeBody
      );
      if (method === 'HEAD' || isLargeMedia || resLen > 20 * 1024 * 1024) {
        try { req.abort(); } catch (e) {}
        try { res.destroy(); } catch (e) {}
        return finish(null, {
          status: status,
          statusText: res.statusMessage || '',
          headers: res.headers,
          url: targetUrl,
          buffer: bufFrom('', 'utf8'),
          text: ''
        });
      }

      var chunks = [];
      var bufferedBytes = 0;
      var MAX_BUFFER_BYTES = 10 * 1024 * 1024;
      res.on('data', function (chunk) {
        bufferedBytes += chunk.length;
        if (bufferedBytes > MAX_BUFFER_BYTES) {
          try { req.abort(); } catch (e) {}
          try { res.destroy(); } catch (e) {}
          return finish(null, {
            status: status,
            statusText: res.statusMessage || '',
            headers: res.headers,
            url: targetUrl,
            buffer: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString('utf8')
          });
        }
        chunks.push(chunk);
      });
      res.on('error', function (err) { finish(err); });
      res.on('end', function () {
        var rawBuf = Buffer.concat(chunks);
        decompressBuffer(rawBuf, res.headers['content-encoding'], function (err, buf) {
          finish(null, {
            status: status,
            statusText: res.statusMessage || '',
            headers: res.headers,
            url: targetUrl,
            buffer: buf,
            text: buf.toString('utf8')
          });
        });
      });
    });

    req.setTimeout(timeout, function () {
      req.abort();
      finish(new Error('Request timed out: ' + targetUrl));
    });
    req.on('error', function (err) { finish(err); });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  }

  function httpPromise(opts) {
    return new PromiseImpl(function (resolve, reject) {
      httpRequest(opts, function (err, res) {
        if (err) reject(err);
        else resolve(res);
      });
    });
  }

  function fetchJson(url, headers, timeout) {
    return httpPromise({
      url: url,
      headers: headers || COMMON_HEADERS,
      timeout: timeout || 12000
    }).then(function (res) {
      if (res.status < 200 || res.status >= 300) {
        throw new Error('HTTP ' + res.status + ' for ' + url);
      }
      return JSON.parse(res.text);
    });
  }

  // =========================================================================
  // Pure-ES5 Lightweight Cheerio-Compatible HTML Parser
  // Supports common scraping selectors used by Vega providers
  // =========================================================================
  var HTML_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', copy: '\u00a9',
    reg: '\u00ae', trade: '\u2122', lsquo: '\u2018', rsquo: '\u2019',
    ldquo: '\u201c', rdquo: '\u201d'
  };

  function decodeEntities(str) {
    if (!str) return '';
    return String(str).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, function (m, ent) {
      if (ent.charAt(0) === '#') {
        var code = (ent.charAt(1) === 'x' || ent.charAt(1) === 'X')
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
        if (!isNaN(code)) return String.fromCharCode(code);
        return m;
      }
      return HTML_ENTITIES[ent.toLowerCase()] || m;
    });
  }

  function encodeEntities(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  var VOID_TAGS = {
    area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1,
    link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1
  };
  var RAW_TEXT_TAGS = { script: 1, style: 1, textarea: 1, title: 1 };

  function parseAttributes(attrStr) {
    var attrs = {};
    if (!attrStr) return attrs;
    var re = /([^\s=/>"'\x60]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\x60=<>]+)))?/g;
    var m;
    while ((m = re.exec(attrStr)) !== null) {
      var key = m[1].toLowerCase();
      var val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
      attrs[key] = decodeEntities(val);
    }
    return attrs;
  }

  function parseHtml(html) {
    var src = String(html || '');
    var root = { type: 'root', tagName: '#root', attrs: {}, children: [], parent: null };
    var stack = [root];
    var pos = 0;
    var len = src.length;

    while (pos < len) {
      var lt = src.indexOf('<', pos);
      if (lt === -1) {
        var tail = src.slice(pos);
        if (tail) stack[stack.length - 1].children.push({ type: 'text', data: tail, parent: stack[stack.length - 1] });
        break;
      }
      if (lt > pos) {
        stack[stack.length - 1].children.push({ type: 'text', data: src.slice(pos, lt), parent: stack[stack.length - 1] });
      }
      // Comment
      if (src.slice(lt, lt + 4) === '<!--') {
        var cEnd = src.indexOf('-->', lt + 4);
        pos = cEnd === -1 ? len : cEnd + 3;
        continue;
      }
      // Doctype / PI
      if (src.charAt(lt + 1) === '!' || src.charAt(lt + 1) === '?') {
        var dEnd = src.indexOf('>', lt + 2);
        pos = dEnd === -1 ? len : dEnd + 1;
        continue;
      }
      var gt = src.indexOf('>', lt + 1);
      if (gt === -1) break;
      var rawTag = src.slice(lt + 1, gt);
      pos = gt + 1;

      if (rawTag.charAt(0) === '/') {
        var closeName = rawTag.slice(1).trim().toLowerCase();
        for (var i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === closeName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }

      var selfClose = rawTag.charAt(rawTag.length - 1) === '/';
      if (selfClose) rawTag = rawTag.slice(0, -1);
      var m = /^\s*([a-zA-Z0-9:-]+)([\s\S]*)$/.exec(rawTag);
      if (!m) continue;
      var tagName = m[1].toLowerCase();
      var attrs = parseAttributes(m[2]);
      var node = {
        type: 'tag',
        tagName: tagName,
        name: tagName,
        attrs: attrs,
        attribs: attrs,
        children: [],
        parent: stack[stack.length - 1]
      };
      stack[stack.length - 1].children.push(node);

      if (!selfClose && !VOID_TAGS[tagName]) {
        if (RAW_TEXT_TAGS[tagName]) {
          var closeRe = new RegExp('<\\/' + tagName + '\\s*>', 'i');
          var rest = src.slice(pos);
          var cm = closeRe.exec(rest);
          var rawContent = cm ? rest.slice(0, cm.index) : rest;
          if (rawContent) node.children.push({ type: 'text', data: rawContent, parent: node });
          pos = cm ? pos + cm.index + cm[0].length : len;
        } else {
          stack.push(node);
        }
      }
    }
    return root;
  }

  function nodeText(node) {
    if (!node) return '';
    if (node.type === 'text') return decodeEntities(node.data);
    var out = '';
    var ch = node.children || [];
    for (var i = 0; i < ch.length; i++) out += nodeText(ch[i]);
    return out;
  }

  function nodeInnerHtml(node) {
    if (!node || !node.children) return '';
    var out = '';
    for (var i = 0; i < node.children.length; i++) {
      out += serializeNode(node.children[i]);
    }
    return out;
  }

  function serializeNode(node) {
    if (node.type === 'text') return node.data;
    if (node.type === 'root') return nodeInnerHtml(node);
    var s = '<' + node.tagName;
    for (var k in node.attrs) {
      if (Object.prototype.hasOwnProperty.call(node.attrs, k)) {
        s += ' ' + k + '="' + encodeEntities(node.attrs[k]) + '"';
      }
    }
    if (VOID_TAGS[node.tagName]) return s + ' />';
    return s + '>' + nodeInnerHtml(node) + '</' + node.tagName + '>';
  }

  function getSiblingElements(node) {
    if (!node || !node.parent) return [];
    var out = [];
    var ch = node.parent.children || [];
    for (var i = 0; i < ch.length; i++) {
      if (ch[i].type === 'tag') out.push(ch[i]);
    }
    return out;
  }

  function parseSimpleSelector(sel) {
    var s = sel.trim();
    var info = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
    if (!s || s === '*') return info;
    var i = 0;
    while (i < s.length) {
      var c = s.charAt(i);
      if (c === '#') {
        var idm = /^#([a-zA-Z0-9_-]+)/.exec(s.slice(i));
        if (idm) { info.id = idm[1]; i += idm[0].length; continue; }
      } else if (c === '.') {
        var clm = /^\.([a-zA-Z0-9_-]+)/.exec(s.slice(i));
        if (clm) { info.classes.push(clm[1]); i += clm[0].length; continue; }
      } else if (c === '[') {
        var endB = s.indexOf(']', i);
        if (endB !== -1) {
          var inner = s.slice(i + 1, endB).trim();
          var am = /^([a-zA-Z0-9_:-]+)(?:\s*(\*=|\^=|\$=|~=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(inner);
          if (am) {
            info.attrs.push({
              name: am[1].toLowerCase(),
              op: am[2] || null,
              val: am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : (am[5] !== undefined ? am[5].trim() : ''))
            });
          }
          i = endB + 1;
          continue;
        }
      } else if (c === ':') {
        var pm = /^:([a-zA-Z-]+)(?:\(([^)]*)\))?/.exec(s.slice(i));
        if (pm) {
          info.pseudos.push({ name: pm[1].toLowerCase(), arg: pm[2] !== undefined ? pm[2] : null });
          i += pm[0].length;
          continue;
        }
      } else if (/[a-zA-Z0-9*-]/.test(c)) {
        var tm = /^([a-zA-Z0-9*-]+)/.exec(s.slice(i));
        if (tm) {
          if (tm[1] !== '*') info.tag = tm[1].toLowerCase();
          i += tm[0].length;
          continue;
        }
      }
      i++;
    }
    return info;
  }

  function matchesSimple(node, simple) {
    if (!node || node.type !== 'tag') return false;
    if (simple.tag && node.tagName !== simple.tag) return false;
    if (simple.id && (node.attrs.id || '') !== simple.id) return false;
    if (simple.classes.length > 0) {
      var nc = (' ' + (node.attrs['class'] || '').replace(/\s+/g, ' ') + ' ');
      for (var i = 0; i < simple.classes.length; i++) {
        if (nc.indexOf(' ' + simple.classes[i] + ' ') === -1) return false;
      }
    }
    for (var j = 0; j < simple.attrs.length; j++) {
      var a = simple.attrs[j];
      var has = Object.prototype.hasOwnProperty.call(node.attrs, a.name);
      if (!has) return false;
      if (a.op) {
        var av = String(node.attrs[a.name] || '');
        if (a.op === '=' && av !== a.val) return false;
        if (a.op === '*=' && av.indexOf(a.val) === -1) return false;
        if (a.op === '^=' && av.indexOf(a.val) !== 0) return false;
        if (a.op === '$=' && !strEndsWith(av, a.val)) return false;
        if (a.op === '~=' && (' ' + av + ' ').indexOf(' ' + a.val + ' ') === -1) return false;
      }
    }
    for (var p = 0; p < simple.pseudos.length; p++) {
      var ps = simple.pseudos[p];
      if (ps.name === 'first-child') {
        var sibs1 = getSiblingElements(node);
        if (sibs1[0] !== node) return false;
      } else if (ps.name === 'last-child') {
        var sibs2 = getSiblingElements(node);
        if (sibs2[sibs2.length - 1] !== node) return false;
      } else if (ps.name === 'nth-child' && ps.arg) {
        var idx = getSiblingElements(node).indexOf(node) + 1;
        var n = parseInt(ps.arg, 10);
        if (!isNaN(n) && idx !== n) return false;
      } else if (ps.name === 'contains' && ps.arg !== null) {
        var needle = ps.arg.replace(/^["']|["']$/g, '');
        if (nodeText(node).indexOf(needle) === -1) return false;
      } else if (ps.name === 'not' && ps.arg) {
        if (matchesFullSelector(node, ps.arg)) return false;
      } else if (ps.name === 'has' && ps.arg) {
        if (querySelectorAll([node], ps.arg).length === 0) return false;
      } else if (ps.name === 'empty') {
        var chE = node.children || [];
        var hasContent = false;
        for (var e = 0; e < chE.length; e++) {
          if (chE[e].type === 'tag' || (chE[e].type === 'text' && chE[e].data.trim())) { hasContent = true; break; }
        }
        if (hasContent) return false;
      }
    }
    return true;
  }

  function matchesFullSelector(node, selector) {
    if (!node || node.type !== 'tag' || !selector) return false;
    var groups = splitSelectorGroups(String(selector));
    for (var g = 0; g < groups.length; g++) {
      var tokens = tokenizeCombinators(groups[g]);
      if (tokens.length === 1) {
        if (matchesSimple(node, parseSimpleSelector(tokens[0].val))) return true;
      } else if (tokens.length > 1) {
        // Walk up to root and test selector matching for full combinator accuracy
        var rootNode = node;
        while (rootNode.parent) rootNode = rootNode.parent;
        if (querySelectorAll([rootNode], groups[g]).indexOf(node) !== -1) return true;
      }
    }
    return false;
  }

  function cloneDomNode(node, newParent) {
    if (node.type === 'text') {
      return { type: 'text', data: node.data, parent: newParent || null };
    }
    var attrsCopy = assignObj({}, node.attrs || node.attribs);
    var copy = {
      type: node.type,
      tagName: node.tagName,
      name: node.name || node.tagName,
      attrs: attrsCopy,
      attribs: attrsCopy,
      children: [],
      parent: newParent || null
    };
    var ch = node.children || [];
    for (var i = 0; i < ch.length; i++) {
      copy.children.push(cloneDomNode(ch[i], copy));
    }
    return copy;
  }

  function parseHtmlFragmentNodes(content) {
    if (!content) return [];
    if (content._nodes) return content._nodes.slice();
    if (typeof content === 'object' && (content.type === 'tag' || content.type === 'text')) return [content];
    var s = String(content);
    if (s.indexOf('<') === -1) return [{ type: 'text', data: s, parent: null }];
    var frag = parseHtml(s);
    return (frag.children || []).slice();
  }

  function removeNodeFromParent(node) {
    if (!node || !node.parent || !node.parent.children) return;
    var idx = node.parent.children.indexOf(node);
    if (idx !== -1) node.parent.children.splice(idx, 1);
    node.parent = null;
  }

  function splitSelectorGroups(selector) {
    var groups = [];
    var cur = '';
    var depth = 0;
    var quote = null;
    for (var i = 0; i < selector.length; i++) {
      var c = selector.charAt(i);
      if (quote) {
        cur += c;
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
        cur += c;
      } else if (c === '(' || c === '[') {
        depth++;
        cur += c;
      } else if (c === ')' || c === ']') {
        depth--;
        cur += c;
      } else if (c === ',' && depth === 0) {
        if (cur.trim()) groups.push(cur.trim());
        cur = '';
      } else {
        cur += c;
      }
    }
    if (cur.trim()) groups.push(cur.trim());
    return groups;
  }

  function tokenizeCombinators(sel) {
    var tokens = [];
    var cur = '';
    var depth = 0;
    var quote = null;
    var i = 0;
    while (i < sel.length) {
      var c = sel.charAt(i);
      if (quote) {
        cur += c;
        if (c === quote) quote = null;
        i++;
      } else if (c === '"' || c === "'") {
        quote = c; cur += c; i++;
      } else if (c === '(' || c === '[') {
        depth++; cur += c; i++;
      } else if (c === ')' || c === ']') {
        depth--; cur += c; i++;
      } else if (depth === 0 && (c === '>' || c === '+' || c === '~')) {
        if (cur.trim()) tokens.push({ type: 'sel', val: cur.trim() });
        tokens.push({ type: 'comb', val: c });
        cur = '';
        i++;
      } else if (depth === 0 && /\s/.test(c)) {
        if (cur.trim()) {
          tokens.push({ type: 'sel', val: cur.trim() });
          tokens.push({ type: 'comb', val: ' ' });
          cur = '';
        }
        while (i < sel.length && /\s/.test(sel.charAt(i))) i++;
      } else {
        cur += c;
        i++;
      }
    }
    if (cur.trim()) tokens.push({ type: 'sel', val: cur.trim() });
    // Collapse trailing/redundant space combinators around >,+,~
    var cleaned = [];
    for (var j = 0; j < tokens.length; j++) {
      var t = tokens[j];
      if (t.type === 'comb' && t.val === ' ') {
        var prev = cleaned[cleaned.length - 1];
        var next = tokens[j + 1];
        if (!prev || !next || prev.type === 'comb' || next.type === 'comb') continue;
      }
      cleaned.push(t);
    }
    return cleaned;
  }

  function collectDescendants(node, out) {
    var ch = node.children || [];
    for (var i = 0; i < ch.length; i++) {
      if (ch[i].type === 'tag') {
        out.push(ch[i]);
        collectDescendants(ch[i], out);
      }
    }
  }

  function uniqNodes(nodes) {
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      if (out.indexOf(nodes[i]) === -1) out.push(nodes[i]);
    }
    return out;
  }

  function querySelectorAll(roots, selector) {
    var groups = splitSelectorGroups(selector);
    var allResults = [];
    for (var g = 0; g < groups.length; g++) {
      var tokens = tokenizeCombinators(groups[g]);
      if (tokens.length === 0) continue;
      var current = [];
      for (var r = 0; r < roots.length; r++) {
        collectDescendants(roots[r], current);
      }
      var posFilter = null;
      var firstSel = tokens[0].val;
      var eqMatch = /:eq\((\d+)\)$/.exec(firstSel);
      var isFirst = strEndsWith(firstSel, ':first');
      var isLast = strEndsWith(firstSel, ':last');
      if (eqMatch) {
        posFilter = parseInt(eqMatch[1], 10);
        firstSel = firstSel.slice(0, eqMatch.index);
      } else if (isFirst) {
        posFilter = 'first';
        firstSel = firstSel.slice(0, -6);
      } else if (isLast) {
        posFilter = 'last';
        firstSel = firstSel.slice(0, -5);
      }
      var s0 = parseSimpleSelector(firstSel);
      var matched = [];
      for (var i = 0; i < current.length; i++) {
        if (matchesSimple(current[i], s0)) matched.push(current[i]);
      }
      if (posFilter === 'first') matched = matched.length ? [matched[0]] : [];
      else if (posFilter === 'last') matched = matched.length ? [matched[matched.length - 1]] : [];
      else if (typeof posFilter === 'number') matched = matched[posFilter] ? [matched[posFilter]] : [];

      for (var t = 1; t < tokens.length; t += 2) {
        var comb = tokens[t].val;
        var nextTok = tokens[t + 1];
        if (!nextTok) break;
        var nextSelStr = nextTok.val;
        var nextPos = null;
        var neq = /:eq\((\d+)\)$/.exec(nextSelStr);
        if (neq) { nextPos = parseInt(neq[1], 10); nextSelStr = nextSelStr.slice(0, neq.index); }
        else if (strEndsWith(nextSelStr, ':first')) { nextPos = 'first'; nextSelStr = nextSelStr.slice(0, -6); }
        else if (strEndsWith(nextSelStr, ':last')) { nextPos = 'last'; nextSelStr = nextSelStr.slice(0, -5); }
        var ns = parseSimpleSelector(nextSelStr);
        var nextMatched = [];
        for (var m = 0; m < matched.length; m++) {
          var base = matched[m];
          if (comb === ' ') {
            var desc = [];
            collectDescendants(base, desc);
            for (var d = 0; d < desc.length; d++) {
              if (matchesSimple(desc[d], ns)) nextMatched.push(desc[d]);
            }
          } else if (comb === '>') {
            var ch = base.children || [];
            for (var c = 0; c < ch.length; c++) {
              if (ch[c].type === 'tag' && matchesSimple(ch[c], ns)) nextMatched.push(ch[c]);
            }
          } else if (comb === '+') {
            var sibs = getSiblingElements(base);
            var si = sibs.indexOf(base);
            if (si >= 0 && sibs[si + 1] && matchesSimple(sibs[si + 1], ns)) nextMatched.push(sibs[si + 1]);
          } else if (comb === '~') {
            var sibs2 = getSiblingElements(base);
            var si2 = sibs2.indexOf(base);
            for (var s = si2 + 1; s < sibs2.length; s++) {
              if (matchesSimple(sibs2[s], ns)) nextMatched.push(sibs2[s]);
            }
          }
        }
        matched = uniqNodes(nextMatched);
        if (nextPos === 'first') matched = matched.length ? [matched[0]] : [];
        else if (nextPos === 'last') matched = matched.length ? [matched[matched.length - 1]] : [];
        else if (typeof nextPos === 'number') matched = matched[nextPos] ? [matched[nextPos]] : [];
      }
      for (var z = 0; z < matched.length; z++) allResults.push(matched[z]);
    }
    return uniqNodes(allResults);
  }

  function cheerioLoad(html) {
    var root = parseHtml(html);

    function wrap(nodes) {
      var col = {
        length: nodes.length,
        _nodes: nodes
      };
      for (var i = 0; i < nodes.length; i++) col[i] = nodes[i];

      col.find = function (sel) { return wrap(querySelectorAll(nodes, sel)); };
      col.children = function (sel) {
        var out = [];
        var simple = sel ? parseSimpleSelector(sel) : null;
        for (var i = 0; i < nodes.length; i++) {
          var ch = nodes[i].children || [];
          for (var j = 0; j < ch.length; j++) {
            if (ch[j].type === 'tag' && (!simple || matchesSimple(ch[j], simple))) out.push(ch[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.parent = function () {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          if (nodes[i].parent && nodes[i].parent.type === 'tag') out.push(nodes[i].parent);
        }
        return wrap(uniqNodes(out));
      };
      col.closest = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var cur = nodes[i];
          while (cur && cur.type === 'tag') {
            if (matchesFullSelector(cur, sel)) { out.push(cur); break; }
            cur = cur.parent;
          }
        }
        return wrap(uniqNodes(out));
      };
      col.parents = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var cur = nodes[i].parent;
          while (cur && cur.type === 'tag') {
            if (!sel || matchesFullSelector(cur, sel)) out.push(cur);
            cur = cur.parent;
          }
        }
        return wrap(uniqNodes(out));
      };
      col.parentsUntil = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var cur = nodes[i].parent;
          while (cur && cur.type === 'tag') {
            if (sel && matchesFullSelector(cur, sel)) break;
            out.push(cur);
            cur = cur.parent;
          }
        }
        return wrap(uniqNodes(out));
      };
      col.next = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          if (idx >= 0 && sibs[idx + 1] && (!sel || matchesFullSelector(sibs[idx + 1], sel))) out.push(sibs[idx + 1]);
        }
        return wrap(uniqNodes(out));
      };
      col.prev = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          if (idx > 0 && (!sel || matchesFullSelector(sibs[idx - 1], sel))) out.push(sibs[idx - 1]);
        }
        return wrap(uniqNodes(out));
      };
      col.nextAll = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          for (var j = idx + 1; j < sibs.length; j++) {
            if (!sel || matchesFullSelector(sibs[j], sel)) out.push(sibs[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.prevAll = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          for (var j = idx - 1; j >= 0; j--) {
            if (!sel || matchesFullSelector(sibs[j], sel)) out.push(sibs[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.nextUntil = function (sel, filter) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          for (var j = idx + 1; j < sibs.length; j++) {
            if (sel && matchesFullSelector(sibs[j], sel)) break;
            if (!filter || matchesFullSelector(sibs[j], filter)) out.push(sibs[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.prevUntil = function (sel, filter) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          var idx = sibs.indexOf(nodes[i]);
          for (var j = idx - 1; j >= 0; j--) {
            if (sel && matchesFullSelector(sibs[j], sel)) break;
            if (!filter || matchesFullSelector(sibs[j], filter)) out.push(sibs[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.siblings = function (sel) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var sibs = getSiblingElements(nodes[i]);
          for (var j = 0; j < sibs.length; j++) {
            if (sibs[j] !== nodes[i] && (!sel || matchesFullSelector(sibs[j], sel))) out.push(sibs[j]);
          }
        }
        return wrap(uniqNodes(out));
      };
      col.contents = function () {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          var ch = nodes[i].children || [];
          for (var j = 0; j < ch.length; j++) out.push(ch[j]);
        }
        return wrap(out);
      };
      col.first = function () { return wrap(nodes.length ? [nodes[0]] : []); };
      col.last = function () { return wrap(nodes.length ? [nodes[nodes.length - 1]] : []); };
      col.eq = function (idx) {
        var i = idx < 0 ? nodes.length + idx : idx;
        return wrap(nodes[i] ? [nodes[i]] : []);
      };
      col.slice = function (a, b) { return wrap(nodes.slice(a, b)); };
      col.get = function (idx) { return idx === undefined ? nodes.slice() : nodes[idx]; };
      col.toArray = function () { return nodes.slice(); };
      col.each = function (fn) {
        var snapshot = nodes.slice();
        for (var i = 0; i < snapshot.length; i++) {
          if (fn.call(snapshot[i], i, snapshot[i]) === false) break;
        }
        return col;
      };
      col.map = function (fn) {
        var out = [];
        var snapshot = nodes.slice();
        for (var i = 0; i < snapshot.length; i++) {
          var r = fn.call(snapshot[i], i, snapshot[i]);
          if (r !== null && r !== undefined) {
            if (Array.isArray(r)) {
              for (var k = 0; k < r.length; k++) out.push(r[k]);
            } else {
              out.push(r);
            }
          }
        }
        return {
          get: function () { return out; },
          toArray: function () { return out; },
          each: function (f) { for (var j = 0; j < out.length; j++) { if (f.call(out[j], j, out[j]) === false) break; } return this; },
          length: out.length
        };
      };
      col.filter = function (selOrFn) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          if (typeof selOrFn === 'function') {
            if (selOrFn.call(nodes[i], i, nodes[i])) out.push(nodes[i]);
          } else if (matchesFullSelector(nodes[i], selOrFn)) {
            out.push(nodes[i]);
          }
        }
        return wrap(out);
      };
      col.not = function (selOrFn) {
        var out = [];
        for (var i = 0; i < nodes.length; i++) {
          if (typeof selOrFn === 'function') {
            if (!selOrFn.call(nodes[i], i, nodes[i])) out.push(nodes[i]);
          } else if (!matchesFullSelector(nodes[i], selOrFn)) {
            out.push(nodes[i]);
          }
        }
        return wrap(out);
      };
      col.is = function (selOrFn) {
        for (var i = 0; i < nodes.length; i++) {
          if (typeof selOrFn === 'function') {
            if (selOrFn.call(nodes[i], i, nodes[i])) return true;
          } else if (matchesFullSelector(nodes[i], selOrFn)) {
            return true;
          }
        }
        return false;
      };
      col.add = function (selOrNodes) {
        var extra = typeof selOrNodes === 'string'
          ? querySelectorAll([root], selOrNodes)
          : (selOrNodes && selOrNodes._nodes ? selOrNodes._nodes : (selOrNodes ? [selOrNodes] : []));
        return wrap(uniqNodes(nodes.concat(extra)));
      };
      col.index = function (el) {
        if (!nodes[0]) return -1;
        if (!el) return getSiblingElements(nodes[0]).indexOf(nodes[0]);
        var target = el._nodes ? el._nodes[0] : el;
        return nodes.indexOf(target);
      };
      col.hasClass = function (cls) {
        if (!nodes[0] || !nodes[0].attrs) return false;
        return (' ' + (nodes[0].attrs['class'] || '').replace(/\s+/g, ' ') + ' ').indexOf(' ' + cls + ' ') !== -1;
      };
      col.addClass = function (cls) {
        var names = String(cls || '').split(/\s+/).filter(Boolean);
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].attrs) continue;
          var cur = String(nodes[i].attrs['class'] || '').split(/\s+/).filter(Boolean);
          for (var j = 0; j < names.length; j++) {
            if (cur.indexOf(names[j]) === -1) cur.push(names[j]);
          }
          nodes[i].attrs['class'] = cur.join(' ');
        }
        return col;
      };
      col.removeClass = function (cls) {
        var names = String(cls || '').split(/\s+/).filter(Boolean);
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].attrs) continue;
          var cur = String(nodes[i].attrs['class'] || '').split(/\s+/).filter(Boolean);
          nodes[i].attrs['class'] = cur.filter(function (c) { return names.indexOf(c) === -1; }).join(' ');
        }
        return col;
      };
      col.toggleClass = function (cls) {
        var names = String(cls || '').split(/\s+/).filter(Boolean);
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].attrs) continue;
          var cur = String(nodes[i].attrs['class'] || '').split(/\s+/).filter(Boolean);
          for (var j = 0; j < names.length; j++) {
            var idx = cur.indexOf(names[j]);
            if (idx === -1) cur.push(names[j]); else cur.splice(idx, 1);
          }
          nodes[i].attrs['class'] = cur.join(' ');
        }
        return col;
      };
      col.attr = function (name, val) {
        if (val !== undefined) {
          var key = String(name).toLowerCase();
          for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].attrs) nodes[i].attrs[key] = String(val);
          }
          return col;
        }
        if (!nodes[0] || !nodes[0].attrs) return undefined;
        if (name === undefined) return assignObj({}, nodes[0].attrs);
        return nodes[0].attrs[String(name).toLowerCase()];
      };
      col.removeAttr = function (name) {
        var key = String(name || '').toLowerCase();
        for (var i = 0; i < nodes.length; i++) {
          if (nodes[i].attrs) delete nodes[i].attrs[key];
        }
        return col;
      };
      col.prop = function (name, val) {
        if (!nodes[0]) return undefined;
        var pn = String(name || '').toLowerCase();
        if (pn === 'tagname' || pn === 'nodename') return nodes[0].tagName ? nodes[0].tagName.toUpperCase() : undefined;
        return col.attr(name, val);
      };
      col.data = function (name, val) {
        return col.attr('data-' + name, val);
      };
      col.val = function (v) {
        if (v !== undefined) return col.attr('value', v);
        return col.attr('value') || '';
      };
      col.remove = function (sel) {
        var snapshot = nodes.slice();
        for (var i = 0; i < snapshot.length; i++) {
          if (!sel || matchesFullSelector(snapshot[i], sel)) {
            removeNodeFromParent(snapshot[i]);
          }
        }
        return col;
      };
      col.empty = function () {
        for (var i = 0; i < nodes.length; i++) {
          if (nodes[i].children) nodes[i].children.length = 0;
        }
        return col;
      };
      col.clone = function () {
        var out = [];
        for (var i = 0; i < nodes.length; i++) out.push(cloneDomNode(nodes[i], null));
        return wrap(out);
      };
      col.append = function (content) {
        var kids = parseHtmlFragmentNodes(content);
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].children) continue;
          for (var j = 0; j < kids.length; j++) {
            var k = i === 0 ? kids[j] : cloneDomNode(kids[j], nodes[i]);
            k.parent = nodes[i];
            nodes[i].children.push(k);
          }
        }
        return col;
      };
      col.prepend = function (content) {
        var kids = parseHtmlFragmentNodes(content);
        for (var i = 0; i < nodes.length; i++) {
          if (!nodes[i].children) continue;
          for (var j = kids.length - 1; j >= 0; j--) {
            var k = i === 0 ? kids[j] : cloneDomNode(kids[j], nodes[i]);
            k.parent = nodes[i];
            nodes[i].children.unshift(k);
          }
        }
        return col;
      };
      col.before = function (content) {
        var kids = parseHtmlFragmentNodes(content);
        for (var i = 0; i < nodes.length; i++) {
          var p = nodes[i].parent;
          if (!p || !p.children) continue;
          var idx = p.children.indexOf(nodes[i]);
          if (idx === -1) continue;
          for (var j = 0; j < kids.length; j++) {
            var k = i === 0 ? kids[j] : cloneDomNode(kids[j], p);
            k.parent = p;
            p.children.splice(idx + j, 0, k);
          }
        }
        return col;
      };
      col.after = function (content) {
        var kids = parseHtmlFragmentNodes(content);
        for (var i = 0; i < nodes.length; i++) {
          var p = nodes[i].parent;
          if (!p || !p.children) continue;
          var idx = p.children.indexOf(nodes[i]);
          if (idx === -1) continue;
          for (var j = 0; j < kids.length; j++) {
            var k = i === 0 ? kids[j] : cloneDomNode(kids[j], p);
            k.parent = p;
            p.children.splice(idx + 1 + j, 0, k);
          }
        }
        return col;
      };
      col.replaceWith = function (content) {
        var kids = parseHtmlFragmentNodes(content);
        for (var i = 0; i < nodes.length; i++) {
          var p = nodes[i].parent;
          if (!p || !p.children) continue;
          var idx = p.children.indexOf(nodes[i]);
          if (idx === -1) continue;
          var replacements = [];
          for (var j = 0; j < kids.length; j++) {
            var k = i === 0 ? kids[j] : cloneDomNode(kids[j], p);
            k.parent = p;
            replacements.push(k);
          }
          Array.prototype.splice.apply(p.children, [idx, 1].concat(replacements));
          nodes[i].parent = null;
        }
        return col;
      };
      col.text = function (val) {
        if (val !== undefined) {
          for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].type === 'text') nodes[i].data = String(val);
            else nodes[i].children = [{ type: 'text', data: String(val), parent: nodes[i] }];
          }
          return col;
        }
        var out = '';
        for (var j = 0; j < nodes.length; j++) out += nodeText(nodes[j]);
        return out;
      };
      col.html = function (val) {
        if (val !== undefined) {
          var kids = parseHtmlFragmentNodes(val);
          for (var i = 0; i < nodes.length; i++) {
            if (!nodes[i].children) continue;
            nodes[i].children = [];
            for (var j = 0; j < kids.length; j++) {
              var k = i === 0 ? kids[j] : cloneDomNode(kids[j], nodes[i]);
              k.parent = nodes[i];
              nodes[i].children.push(k);
            }
          }
          return col;
        }
        return nodes[0] ? nodeInnerHtml(nodes[0]) : '';
      };
      // Make Cheerio collections iterable (for..of, spread, Array.from)
      if (typeof Symbol !== 'undefined' && Symbol.iterator) {
        col[Symbol.iterator] = function () {
          var idx = 0;
          return {
            next: function () {
              if (idx < nodes.length) {
                return { value: nodes[idx++], done: false };
              }
              return { value: undefined, done: true };
            }
          };
        };
      }
      return col;
    }

    function $(selector, context) {
      if (!selector) return wrap([]);
      if (typeof selector === 'string') {
        var trimmed = selector.trim();
        if (trimmed.charAt(0) === '<') {
          var frag = parseHtml(trimmed);
          var els = [];
          for (var i = 0; i < frag.children.length; i++) {
            if (frag.children[i].type === 'tag') els.push(frag.children[i]);
          }
          return wrap(els);
        }
        var roots = context ? (context._nodes ? context._nodes : [context]) : [root];
        return wrap(querySelectorAll(roots, trimmed));
      }
      if (selector._nodes) return selector;
      if (selector.type === 'tag' || selector.type === 'root' || selector.type === 'text') return wrap([selector]);
      return wrap([]);
    }

    $.root = function () { return wrap([root]); };
    $.html = function (el) {
      if (el) return el._nodes ? el._nodes.map(serializeNode).join('') : serializeNode(el);
      return nodeInnerHtml(root);
    };
    $.text = function (el) {
      if (el) return el.text ? el.text() : nodeText(el);
      return nodeText(root);
    };
    $.parseHTML = function (s) { return parseHtmlFragmentNodes(s); };
    $.load = cheerioLoad;
    return $;
  }

  var cheerioShim = { load: cheerioLoad };

  function toJsDelivrBase(rawUrl) {
    // Convert https://raw.githubusercontent.com/<user>/<repo>/refs/heads/<branch> -> https://cdn.jsdelivr.net/gh/<user>/<repo>@<branch>
    var m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/?$/i.exec(String(rawUrl || ''));
    if (m) return 'https://cdn.jsdelivr.net/gh/' + m[1] + '/' + m[2] + '@' + m[3];
    return '';
  }

  function fetchTextWithFallback(urls, timeoutMs) {
    var i = 0;
    var lastErr = null;
    function tryNext() {
      if (i >= urls.length) {
        return PromiseImpl.reject(lastErr || new Error('All download mirrors failed'));
      }
      var target = urls[i++];
      return httpPromise({ url: target, headers: COMMON_HEADERS, timeout: timeoutMs || 12000 }).then(function (up) {
        if (up.status >= 200 && up.status < 300 && up.text && up.text.trim()) {
          return { text: up.text, url: target, status: up.status };
        }
        lastErr = new Error('HTTP ' + up.status + ' from ' + target);
        if (up.status === 404 || up.status === 410) {
          // Try next mirror if available, otherwise bubble 404 cleanly
          return tryNext();
        }
        return tryNext();
      }).catch(function (err) {
        lastErr = err;
        return tryNext();
      });
    }
    return tryNext();
  }

  function fetchSingleModule(sourceUrl, providerValue, folderPath, moduleName, timeoutMs) {
    var cleanBase = String(sourceUrl || '').replace(/\/+$/, '');
    var relPath = folderPath
      ? String(folderPath).split('/').filter(Boolean).join('/')
      : ('dist/' + providerValue);
    var cdnBase = toJsDelivrBase(cleanBase);
    var urls = [];
    if (cdnBase) urls.push(cdnBase + '/' + relPath + '/' + moduleName + '.js');
    urls.push(cleanBase + '/' + relPath + '/' + moduleName + '.js');
    // Retry once if the first pass fails on flaky TV Wi-Fi
    return fetchTextWithFallback(urls, timeoutMs || 12000).catch(function () {
      return fetchTextWithFallback(urls, timeoutMs || 14000);
    });
  }

  function installProviderModules(baseUrl, prov, folderPath) {
    var cleanBase = String(baseUrl || '').replace(/\/+$/, '');
    var relPath = folderPath
      ? String(folderPath).split('/').filter(Boolean).join('/')
      : ('dist/' + prov.value);
    var cdnBase = toJsDelivrBase(cleanBase);
    var coreFiles = ['catalog', 'posts', 'meta', 'stream'];
    var optFiles = ['episodes', 'settings'];
    var allFiles = coreFiles.concat(optFiles);
    var modules = {};
    var errors = [];

    // Download sequentially (1 at a time) with 1 retry for core files so TV Wi-Fi never drops meta.js/stream.js!
    var idx = 0;
    function nextFile() {
      if (idx >= allFiles.length) return PromiseImpl.resolve(modules);
      var name = allFiles[idx++];
      var isOpt = optFiles.indexOf(name) !== -1;
      var urls = [];
      if (cdnBase) urls.push(cdnBase + '/' + relPath + '/' + name + '.js');
      urls.push(cleanBase + '/' + relPath + '/' + name + '.js');
      var attempt = fetchTextWithFallback(urls, isOpt ? 7000 : 12000);
      if (!isOpt) {
        attempt = attempt.catch(function () {
          return fetchTextWithFallback(urls, 14000);
        });
      }
      return attempt.then(function (res) {
        modules[name] = res.text;
        return nextFile();
      }).catch(function (err) {
        if (!isOpt) errors.push(name + '.js: ' + (err && err.message ? err.message : String(err)));
        return nextFile();
      });
    }

    return nextFile().then(function () {
      return { modules: modules, errors: errors, folderUrl: (cdnBase || cleanBase) + '/' + relPath };
    });
  }

  // =========================================================================
  // Vega Provider Source Parser (mirrors vega-org/vega-app helpers.ts)
  // =========================================================================
  var HOST_SUFFIXES = {
    gh: 'github',
    cb: 'codeberg',
    bb: 'bitbucket',
    gl: 'gitlab'
  };

  function buildRawUrl(parsed) {
    if (parsed.host === 'codeberg') {
      return 'https://codeberg.org/' + parsed.author + '/' + parsed.repo + '/raw/branch/' + parsed.branch;
    }
    if (parsed.host === 'bitbucket') {
      return 'https://bitbucket.org/' + parsed.author + '/' + parsed.repo + '/raw/' + parsed.branch;
    }
    if (parsed.host === 'gitlab') {
      return 'https://gitlab.com/' + parsed.author + '/' + parsed.repo + '/-/raw/' + parsed.branch;
    }
    return 'https://raw.githubusercontent.com/' + parsed.author + '/' + parsed.repo + '/refs/heads/' + parsed.branch;
  }

  function buildSourceKey(host, author) {
    if (host === 'github') return author;
    for (var k in HOST_SUFFIXES) {
      if (HOST_SUFFIXES[k] === host) return author + '@' + k;
    }
    return author;
  }

  function createProviderSource(inputRaw) {
    var input = String(inputRaw || '').trim();
    if (!input) throw new Error('Provider source value is required');

    if (/^https?:\/\//i.test(input)) {
      var u = urlMod.parse(input);
      var host = String(u.hostname || '').toLowerCase().replace(/^www\./, '');
      var segs = String(u.pathname || '').split('/').filter(Boolean);
      if (segs.length && segs[segs.length - 1] === 'manifest.json') segs.pop();

      if (host === 'raw.githubusercontent.com' && segs.length >= 4) {
        var b1 = (segs[2] === 'refs' && segs[3] === 'heads' && segs.length > 4) ? segs.slice(4).join('/') : (segs[2] || 'main');
        return { author: segs[0], url: buildRawUrl({ host: 'github', author: segs[0], repo: segs[1], branch: b1 }) };
      }
      if (host === 'github.com' && segs.length >= 2) {
        var b2 = (segs[2] === 'tree' && segs.length > 3) ? segs.slice(3).join('/') : 'main';
        return { author: segs[0], url: buildRawUrl({ host: 'github', author: segs[0], repo: segs[1], branch: b2 }) };
      }
      if (host === 'codeberg.org' && segs.length >= 2) {
        var b3 = ((segs[2] === 'src' || segs[2] === 'raw') && segs[3] === 'branch' && segs.length > 4) ? segs.slice(4).join('/') : 'main';
        return { author: buildSourceKey('codeberg', segs[0]), url: buildRawUrl({ host: 'codeberg', author: segs[0], repo: segs[1], branch: b3 }) };
      }
      if (host === 'bitbucket.org' && segs.length >= 2) {
        var b4 = ((segs[2] === 'src' || segs[2] === 'raw') && segs.length > 3) ? segs.slice(3).join('/') : 'main';
        return { author: buildSourceKey('bitbucket', segs[0]), url: buildRawUrl({ host: 'bitbucket', author: segs[0], repo: segs[1], branch: b4 }) };
      }
      if (host === 'gitlab.com' && segs.length >= 2) {
        var sep = segs.indexOf('-');
        var proj = sep >= 0 ? segs.slice(0, sep) : segs;
        var repo = proj[proj.length - 1];
        var auth = proj.slice(0, -1).join('/');
        var b5 = (sep >= 0 && segs.length > sep + 2) ? segs.slice(sep + 2).join('/') : 'main';
        return { author: buildSourceKey('gitlab', auth), url: buildRawUrl({ host: 'gitlab', author: auth, repo: repo, branch: b5 }) };
      }

      // Custom HTTP/HTTPS manifest URL
      var fullSegs = String(u.pathname || '').split('/').filter(Boolean);
      var manifestFile = (fullSegs.length > 0 && /\.json$/i.test(fullSegs[fullSegs.length - 1])) ? fullSegs.pop() : 'manifest.json';
      var folder = fullSegs.length > 0 ? '/' + fullSegs.join('/') : '';
      var origin = (u.protocol || 'https:') + '//' + u.host;
      return {
        author: String(u.host || '').toLowerCase() + folder,
        url: origin + folder,
        manifestUrl: origin + folder + '/' + manifestFile + (u.search || '')
      };
    }

    // Short form: "username", "username/repo", "username@cb", "username@gl", "username@bb"
    var slashMatch = /^@?([^\s@/]+)\/([^\s@/]+)(?:@([a-z]+))?$/i.exec(input);
    if (slashMatch) {
      var h1 = HOST_SUFFIXES[(slashMatch[3] || 'gh').toLowerCase()] || 'github';
      return {
        author: buildSourceKey(h1, slashMatch[1]),
        url: buildRawUrl({ host: h1, author: slashMatch[1], repo: slashMatch[2], branch: 'main' })
      };
    }

    var shortMatch = /^@?([^\s@/]+)(?:@([a-z]+))?$/i.exec(input);
    if (shortMatch) {
      var h2 = HOST_SUFFIXES[(shortMatch[2] || 'gh').toLowerCase()];
      if (!h2) throw new Error('Unknown host suffix: ' + shortMatch[2]);
      return {
        author: buildSourceKey(h2, shortMatch[1]),
        url: buildRawUrl({ host: h2, author: shortMatch[1], repo: 'vega-providers', branch: 'main' })
      };
    }

    throw new Error('Invalid provider source: ' + input);
  }

  function parseManifestPayload(data) {
    var items = [];
    var name = '';
    if (Array.isArray(data)) {
      for (var i = 0; i < data.length; i++) {
        var entry = data[i];
        if (entry && typeof entry === 'object' && !entry.value && String(entry.type || '').toLowerCase() === 'source') {
          if (!name && entry.name) name = String(entry.name).trim();
          continue;
        }
        items.push(entry);
      }
      return { items: items, name: name };
    }
    if (data && typeof data === 'object' && Array.isArray(data.providers)) {
      name = data.name || (data.source && data.source.name) || '';
      var parsed = parseManifestPayload(data.providers);
      return { items: parsed.items, name: String(name || parsed.name || '').trim() };
    }
    throw new Error('Invalid manifest format');
  }

  // =========================================================================
  // Vega Provider Runtime Sandbox (axios, fetch, cheerio, Crypto, kvStore, etc.)
  // =========================================================================
  function createAxiosShim(cookieAuthor) {
    function AxiosHeaders(init) {
      this._map = {};
      if (init && typeof init === 'object') {
        for (var k in init) {
          if (Object.prototype.hasOwnProperty.call(init, k)) {
            this.set(k, init[k]);
          }
        }
      }
    }
    AxiosHeaders.prototype.set = function (k, v) { this._map[String(k).toLowerCase()] = v; this[String(k).toLowerCase()] = v; };
    AxiosHeaders.prototype.get = function (k) { return this._map[String(k).toLowerCase()]; };
    AxiosHeaders.prototype.has = function (k) { return Object.prototype.hasOwnProperty.call(this._map, String(k).toLowerCase()); };

    function request(configOrUrl, maybeConfig) {
      var config = {};
      if (typeof configOrUrl === 'string') {
        config = assignObj({}, maybeConfig, { url: configOrUrl });
      } else {
        config = assignObj({}, configOrUrl);
      }
      var reqUrl = config.url || '';
      if (config.baseURL && !/^https?:/i.test(reqUrl)) {
        reqUrl = config.baseURL.replace(/\/+$/, '') + '/' + reqUrl.replace(/^\/+/, '');
      }
      if (config.params && typeof config.params === 'object') {
        var qs = querystring.stringify(config.params);
        if (qs) reqUrl += (strContains(reqUrl, '?') ? '&' : '?') + qs;
      }
      var reqHeaders = assignObj({}, this && this.defaults && this.defaults.headers, config.headers);
      var method = (config.method || 'GET').toUpperCase();
      var timeout = config.timeout || 15000;
      var maxRedirects = typeof config.maxRedirects === 'number' ? config.maxRedirects : 8;

      if (config.signal && typeof config.signal === 'object' && config.signal.aborted) {
        return PromiseImpl.reject(new Error('Request aborted'));
      }
      return httpPromise({
        url: reqUrl,
        method: method,
        headers: reqHeaders,
        body: config.data,
        timeout: timeout,
        maxRedirects: maxRedirects,
        cookieAuthor: cookieAuthor
      }).then(function (res) {
        var resHeaders = new AxiosHeaders(res.headers);
        var setCookies = res.headers['set-cookie'];
        if (setCookies) {
          var arr = Array.isArray(setCookies) ? setCookies : [setCookies];
          resHeaders.set('set-cookie', arr);
          resHeaders.set('x-set-cookie', arr);
        }
        var data;
        if (config.responseType === 'arraybuffer') {
          data = res.buffer.buffer.slice(res.buffer.byteOffset, res.buffer.byteOffset + res.buffer.byteLength);
        } else if (config.responseType === 'text') {
          data = res.text;
        } else {
          data = res.text ? safeJsonParse(res.text, res.text) : '';
        }
        var responseObj = {
          data: data,
          status: res.status,
          statusText: res.statusText,
          headers: resHeaders,
          config: config,
          request: { url: reqUrl, responseURL: res.url, res: { responseUrl: res.url } }
        };
        var ok = config.validateStatus ? config.validateStatus(res.status) : (res.status >= 200 && res.status < 300);
        if (!ok) {
          var err = new Error('Request failed with status code ' + res.status);
          err.response = responseObj;
          err.config = config;
          err.isAxiosError = true;
          throw err;
        }
        return responseObj;
      });
    }

    function makeInstance(defaults) {
      var inst = function (a, b) { return request.call(inst, a, b); };
      inst.defaults = assignObj({ headers: {} }, defaults);
      inst.request = function (cfg) { return request.call(inst, cfg); };
      inst.get = function (u, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'GET', url: u })); };
      inst.delete = function (u, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'DELETE', url: u })); };
      inst.head = function (u, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'HEAD', url: u })); };
      inst.post = function (u, data, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'POST', url: u, data: data })); };
      inst.put = function (u, data, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'PUT', url: u, data: data })); };
      inst.patch = function (u, data, cfg) { return request.call(inst, assignObj({}, cfg, { method: 'PATCH', url: u, data: data })); };
      inst.create = function (d) { return makeInstance(d); };
      inst.interceptors = {
        request: { use: function () { return 0; }, eject: function () {} },
        response: { use: function () { return 0; }, eject: function () {} }
      };
      inst.AxiosHeaders = AxiosHeaders;
      inst.isAxiosError = function (e) { return Boolean(e && e.isAxiosError); };
      return inst;
    }

    return makeInstance({});
  }

  function createFetchShim(cookieAuthor) {
    return function (input, init) {
      var targetUrl = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
      var opts = init || {};
      if (opts.signal && typeof opts.signal === 'object' && opts.signal.aborted) {
        return PromiseImpl.reject(new Error('Request aborted'));
      }
      return httpPromise({
        url: targetUrl,
        method: opts.method || (input && input.method) || 'GET',
        headers: opts.headers || (input && input.headers) || {},
        body: opts.body !== undefined ? opts.body : (input && input.body),
        maxRedirects: opts.redirect === 'manual' ? 0 : 8,
        cookieAuthor: cookieAuthor
      }).then(function (res) {
        var hdrs = {
          get: function (k) { return getHeader(res.headers, k) || null; },
          has: function (k) { return hasHeader(res.headers, k); },
          forEach: function (cb) {
            for (var k in res.headers) {
              if (Object.prototype.hasOwnProperty.call(res.headers, k)) cb(res.headers[k], k);
            }
          }
        };
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          statusText: res.statusText,
          url: res.url,
          headers: hdrs,
          rawHeaders: res.headers,
          text: function () { return PromiseImpl.resolve(res.text); },
          json: function () { return PromiseImpl.resolve(JSON.parse(res.text)); },
          arrayBuffer: function () {
            return PromiseImpl.resolve(res.buffer.buffer.slice(res.buffer.byteOffset, res.buffer.byteOffset + res.buffer.byteLength));
          }
        };
      });
    };
  }

  var CryptoShim = {
    CryptoDigestAlgorithm: {
      SHA1: 'SHA-1', SHA256: 'SHA-256', SHA384: 'SHA-384', SHA512: 'SHA-512', MD5: 'MD5'
    },
    CryptoEncoding: { HEX: 'hex', BASE64: 'base64' },
    digestStringAsync: function (algorithm, data, options) {
      return new PromiseImpl(function (resolve, reject) {
        try {
          var alg = String(algorithm || 'SHA-256').toLowerCase().replace('-', '');
          var enc = (options && options.encoding === 'base64') ? 'base64' : 'hex';
          resolve(crypto.createHash(alg).update(String(data), 'utf8').digest(enc));
        } catch (e) { reject(e); }
      });
    },
    getRandomBytesAsync: function (count) {
      return new PromiseImpl(function (resolve, reject) {
        try {
          var b = crypto.randomBytes(count || 16);
          resolve(new Uint8Array(b));
        } catch (e) { reject(e); }
      });
    },
    randomUUID: function () {
      var hex = '0123456789abcdef';
      var out = '';
      for (var i = 0; i < 36; i++) {
        if (i === 8 || i === 13 || i === 18 || i === 23) out += '-';
        else if (i === 14) out += '4';
        else out += hex.charAt(Math.floor(Math.random() * 16));
      }
      return out;
    }
  };

  function createKvStore(scope) {
    return {
      get: function (key) {
        var bucket = storeData.providerKv[scope] || {};
        return PromiseImpl.resolve(bucket[key]);
      },
      set: function (key, value) {
        if (!storeData.providerKv[scope]) storeData.providerKv[scope] = {};
        storeData.providerKv[scope][key] = value;
        scheduleSaveStore();
        return PromiseImpl.resolve();
      },
      delete: function (key) {
        if (!storeData.providerKv[scope] || !Object.prototype.hasOwnProperty.call(storeData.providerKv[scope], key)) {
          return PromiseImpl.resolve(false);
        }
        delete storeData.providerKv[scope][key];
        scheduleSaveStore();
        return PromiseImpl.resolve(true);
      },
      keys: function () {
        var bucket = storeData.providerKv[scope] || {};
        return PromiseImpl.resolve(Object.keys(bucket));
      },
      clear: function () {
        storeData.providerKv[scope] = {};
        scheduleSaveStore();
        return PromiseImpl.resolve();
      }
    };
  }

  function executeExternalProviderModule(record, moduleName, fnName, args) {
    var code = record.modules && record.modules[moduleName];
    if (!code) {
      return PromiseImpl.reject(new Error('Provider ' + record.value + ' does not have module: ' + moduleName));
    }
    var author = record.author || 'custom';
    var scope = author + '/' + record.value;
    var axiosInst = createAxiosShim(author);
    var fetchFn = createFetchShim(author);

    var providerContext = {
      axios: axiosInst,
      cheerio: cheerioShim,
      Crypto: CryptoShim,
      commonHeaders: assignObj({}, COMMON_HEADERS),
      getBaseUrl: function (pv) {
        var key = pv || record.value;
        var entry = storeData.baseUrlCache[key];
        if (entry && entry.url && Date.now() - entry.time < 3600000) {
          return PromiseImpl.resolve(entry.url);
        }
        // Dynamically resolve domain map from the installed provider's own source repository (no hardcoded third-party repos!)
        var srcBase = String(record.sourceUrl || '').replace(/\/+$/, '');
        if (!srcBase) return PromiseImpl.resolve('');
        var cdnBase = toJsDelivrBase(srcBase) || srcBase;
        var candidates = [
          cdnBase + '/domains.json',
          srcBase + '/domains.json',
          cdnBase + '/modflix.json',
          srcBase + '/modflix.json'
        ];
        return fetchTextWithFallback(candidates, 8000).then(function (resp) {
          var map = safeJsonParse(resp.text, null);
          if (map && typeof map === 'object') {
            var val = map[key] || map[String(key).toLowerCase()] || map[record.value];
            var foundUrl = typeof val === 'string' ? val : (val && typeof val.url === 'string' ? val.url : '');
            if (foundUrl) {
              storeData.baseUrlCache[key] = { url: foundUrl.replace(/\/+$/, ''), time: Date.now() };
              scheduleSaveStore();
              return foundUrl.replace(/\/+$/, '');
            }
          }
          return '';
        }).catch(function () {
          return '';
        });
      },
      getCookies: function (targetUrl) {
        return PromiseImpl.resolve(getCookiesMap(author, targetUrl));
      },
      openWebView: function (targetUrl, options) {
        var h = assignObj({}, COMMON_HEADERS, options && options.headers);
        return httpPromise({ url: targetUrl, headers: h, cookieAuthor: author }).then(function (res) {
          var cmap = getCookiesMap(author, targetUrl);
          var cstr = getCookieHeader(author, targetUrl);
          return {
            data: res.text,
            cookies: cstr,
            cookie: cstr,
            cookieMap: cmap,
            userAgent: COMMON_HEADERS['User-Agent'],
            url: res.url
          };
        });
      },
      kvStore: createKvStore(scope)
    };

    var exportsObj = {};
    var moduleObj = { exports: exportsObj };
    var fakeRequire = function (id) {
      if (id === 'axios') return axiosInst;
      if (id === 'cheerio') return cheerioShim;
      if (id === 'crypto') return crypto;
      if (id === 'buffer') return { Buffer: Buffer };
      if (id === 'querystring') return querystring;
      if (id === 'url') return urlMod;
      return {};
    };

    var sandbox = {
      exports: exportsObj,
      module: moduleObj,
      require: fakeRequire,
      console: console,
      Promise: PromiseImpl,
      Buffer: Buffer,
      setTimeout: setTimeout,
      clearTimeout: clearTimeout,
      setInterval: setInterval,
      clearInterval: clearInterval,
      fetch: fetchFn,
      atob: decodeB64,
      btoa: encodeB64,
      encodeURIComponent: encodeURIComponent,
      decodeURIComponent: decodeURIComponent,
      encodeURI: encodeURI,
      decodeURI: decodeURI,
      parseInt: parseInt,
      parseFloat: parseFloat,
      isNaN: isNaN,
      isFinite: isFinite,
      URL: typeof URL !== 'undefined' ? URL : undefined,
      URLSearchParams: typeof URLSearchParams !== 'undefined' ? URLSearchParams : undefined,
      AbortController: typeof AbortController !== 'undefined' ? AbortController : function () {
        this.signal = { aborted: false, addEventListener: function () {}, removeEventListener: function () {} };
        this.abort = function () { this.signal.aborted = true; };
      },
      providerGlobal: record._state || {}
    };

    try {
      vm.runInNewContext(code, sandbox, { filename: record.value + '/' + moduleName + '.js', timeout: 10000 });
    } catch (e) {
      return PromiseImpl.reject(new Error('Provider runtime error (' + record.value + '/' + moduleName + '): ' + (e && e.message ? e.message : String(e))));
    }

    var modExports = moduleObj.exports || {};
    var callArgs = assignObj({}, args, {
      signal: { aborted: false, addEventListener: function () {}, removeEventListener: function () {} },
      providerContext: providerContext
    });

    if (!fnName) {
      var handlerNames = ['getPosts', 'getSearchPosts', 'getDetails', 'getMetaData', 'getMeta', 'getStream', 'getEpisodes', 'getEpisodeLinks', 'onSettingsAction'];
      var keys = Object.keys(modExports);
      var out = {};
      var pending = [];
      for (var i = 0; i < keys.length; i++) {
        (function (k) {
          var v = modExports[k];
          if (typeof v === 'function' && !arrIncludes(handlerNames, k)) {
            pending.push(
              PromiseImpl.resolve().then(function () { return v(callArgs); }).then(function (r) { out[k] = r; }, function () { out[k] = v; })
            );
          } else {
            out[k] = v;
          }
        })(keys[i]);
      }
      return PromiseImpl.all(pending).then(function () { return out; });
    }

    var fn = modExports[fnName];
    if (typeof fn !== 'function') {
      return PromiseImpl.reject(new Error('Provider module ' + moduleName + ' does not export ' + fnName));
    }
    return PromiseImpl.resolve().then(function () {
      return fn(callArgs);
    }).then(function (res) {
      record._state = sandbox.providerGlobal || {};
      return res;
    });
  }

  // =========================================================================
  // No bundled built-in providers (users add their own Vega provider repo).
  // =========================================================================
  var BUILTIN_PROVIDERS = [];
  function callBuiltinProvider(value) {
    return PromiseImpl.reject(new Error('No built-in provider registered: ' + value));
  }

  // =========================================================================
  // Multi-Connection HTTP Range Chunk Accelerator (/fast)
  // Inspired by Ghost Downloader's concurrent byte-range chunking,
  // implemented in pure ES5 with bounded RAM (safe for low-RAM Samsung TVs).
  // =========================================================================
  var FAST_CHUNK_SIZE = 1024 * 1024; // 1 MB per chunk
  var FAST_MAX_WORKERS = 4;          // 4 concurrent Range connections
  var FAST_MAX_CACHE = 12;           // 12 MB cap per active stream
  var FAST_PREFETCH_AHEAD = 6;       // Keep up to 6 MB buffered ahead
  var fastMetaCache = {};            // url -> { totalSize, contentType, acceptRanges, headers, time }

  function parseContentRangeTotal(cr) {
    if (!cr) return 0;
    var m = String(cr).match(/\/(\d+)\s*$/);
    return m ? (parseInt(m[1], 10) || 0) : 0;
  }

  function probeFastMeta(targetUrl, baseHeaders, cb) {
    var cached = fastMetaCache[targetUrl];
    if (cached && (Date.now() - cached.time) < 5 * 60 * 1000) {
      return cb(null, cached);
    }
    function attempt(hdrs, canRetry) {
      var pHdr = cloneHeaders(hdrs);
      pHdr['Range'] = 'bytes=0-0';
      httpRequest({
        url: targetUrl,
        method: 'GET',
        headers: pHdr,
        rawStream: true,
        timeout: 10000
      }, function (err, up) {
        if (err) return cb(err);
        if ((up.status === 403 || up.status === 401) && canRetry && (hasHeader(hdrs, 'referer') || hasHeader(hdrs, 'origin'))) {
          try { up.stream.destroy(); } catch (e) {}
          var cleanHdr = cloneHeaders(hdrs);
          for (var ck in cleanHdr) {
            if (ck.toLowerCase() === 'referer' || ck.toLowerCase() === 'origin') delete cleanHdr[ck];
          }
          return attempt(cleanHdr, false);
        }
        try { up.stream.destroy(); } catch (e) {}
        var total = parseContentRangeTotal(up.headers['content-range']);
        var ct = up.headers['content-type'] || '';
        if (!ct) {
          if (/\.mp4(\?|$)/i.test(targetUrl)) ct = 'video/mp4';
          else if (/\.mkv(\?|$)/i.test(targetUrl)) ct = 'video/x-matroska';
          else if (/\.webm(\?|$)/i.test(targetUrl)) ct = 'video/webm';
        }
        var meta = {
          totalSize: total,
          contentType: ct,
          acceptRanges: up.status === 206 && total > 0,
          headers: hdrs,
          time: Date.now()
        };
        fastMetaCache[targetUrl] = meta;
        cb(null, meta);
      });
    }
    attempt(baseHeaders, true);
  }

  function handleFastStream(req, res, targetUrl, customHeaders) {
    var reqHeaders = cloneHeaders(customHeaders);
    var clientClosed = false;
    var activeReqs = [];
    res.on('close', function () {
      if (!res.finished && !res.writableEnded) {
        clientClosed = true;
        for (var i = 0; i < activeReqs.length; i++) {
          try { activeReqs[i].destroy(); } catch (e) {}
        }
        activeReqs = [];
      }
    });

    function fallbackProxy() {
      if (clientClosed) return;
      var pHdr = cloneHeaders(reqHeaders);
      if (req.headers.range) pHdr['Range'] = req.headers.range;
      httpRequest({
        url: targetUrl,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: pHdr,
        rawStream: true,
        timeout: 25000
      }, function (err, up) {
        if (clientClosed) { if (up && up.stream) { try { up.stream.destroy(); } catch (e) {} } return; }
        if (err) return sendJson(res, 502, { error: err.message });
        setCors(res);
        res.statusCode = up.status || 200;
        var ph = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'];
        for (var i = 0; i < ph.length; i++) { if (up.headers[ph[i]]) res.setHeader(ph[i], up.headers[ph[i]]); }
        if (!res.getHeader('accept-ranges') && (up.status === 200 || up.status === 206)) res.setHeader('accept-ranges', 'bytes');
        if (req.method === 'HEAD') { try { up.stream.destroy(); } catch (e) {} return res.end(); }
        up.stream.on('error', function () { try { res.end(); } catch (e) {} });
        up.stream.pipe(res);
      });
    }

    probeFastMeta(targetUrl, reqHeaders, function (err, meta) {
      if (clientClosed) return;
      if (err || !meta || !meta.acceptRanges || meta.totalSize < FAST_CHUNK_SIZE * 2) {
        return fallbackProxy();
      }
      var total = meta.totalSize;
      var start = 0;
      var end = total - 1;
      var isRangeReq = false;
      if (req.headers.range) {
        var rm = String(req.headers.range).match(/bytes=(\d*)-(\d*)/i);
        if (rm) {
          isRangeReq = true;
          if (rm[1]) start = parseInt(rm[1], 10) || 0;
          if (rm[2]) end = Math.min(total - 1, parseInt(rm[2], 10));
          if (!rm[1] && rm[2]) {
            var tail = parseInt(rm[2], 10) || 0;
            start = Math.max(0, total - tail);
            end = total - 1;
          }
        }
      }
      if (start >= total || start > end) {
        setCors(res);
        res.statusCode = 416;
        res.setHeader('Content-Range', 'bytes */' + total);
        return res.end();
      }

      var contentLen = (end - start) + 1;
      setCors(res);
      res.statusCode = isRangeReq ? 206 : 200;
      if (meta.contentType) res.setHeader('Content-Type', meta.contentType);
      res.setHeader('Content-Length', String(contentLen));
      res.setHeader('Accept-Ranges', 'bytes');
      if (isRangeReq) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + total);
      res.setHeader('X-Monu-Fast', 'range-4x');
      if (req.method === 'HEAD') return res.end();

      // Bounded sliding-window chunk cache (4 parallel Range workers!)
      var curByte = start;
      var curChunk = Math.floor(start / FAST_CHUNK_SIZE);
      var endChunk = Math.floor(end / FAST_CHUNK_SIZE);
      var chunkBufs = {}; // chunkIdx -> Buffer
      var inflight = {};  // chunkIdx -> true
      var workers = 0;
      var failed = false;
      var draining = false;

      function evictOldChunks(minKeep) {
        var keys = Object.keys(chunkBufs);
        if (keys.length <= FAST_MAX_CACHE) return;
        for (var i = 0; i < keys.length; i++) {
          var ci = parseInt(keys[i], 10);
          if (ci < minKeep) delete chunkBufs[ci];
        }
      }

      function fetchChunk(cIdx) {
        if (clientClosed || failed || cIdx > endChunk || chunkBufs[cIdx] || inflight[cIdx]) return;
        inflight[cIdx] = true;
        workers++;
        var cStart = cIdx * FAST_CHUNK_SIZE;
        var cEnd = Math.min(total - 1, cStart + FAST_CHUNK_SIZE - 1);
        var hdr = cloneHeaders(meta.headers);
        hdr['Range'] = 'bytes=' + cStart + '-' + cEnd;
        httpRequest({
          url: targetUrl,
          method: 'GET',
          headers: hdr,
          rawStream: true,
          timeout: 15000
        }, function (e, up) {
          if (clientClosed || failed) {
            workers--;
            delete inflight[cIdx];
            if (up && up.stream) { try { up.stream.destroy(); } catch (ex) {} }
            return;
          }
          if (e || (up.status !== 206 && up.status !== 200)) {
            workers--;
            delete inflight[cIdx];
            if (up && up.stream) { try { up.stream.destroy(); } catch (ex) {} }
            failed = true;
            try { res.end(); } catch (ex2) {}
            return;
          }
          activeReqs.push(up.stream);
          var parts = [];
          up.stream.on('data', function (d) { parts.push(d); });
          up.stream.on('error', function () {
            workers--;
            delete inflight[cIdx];
            if (!clientClosed && !failed) { failed = true; try { res.end(); } catch (ex) {} }
          });
          up.stream.on('end', function () {
            workers--;
            delete inflight[cIdx];
            if (clientClosed || failed) return;
            chunkBufs[cIdx] = Buffer.concat(parts);
            pumpWrite();
            scheduleWorkers();
          });
        });
      }

      function scheduleWorkers() {
        if (clientClosed || failed) return;
        var c = curChunk;
        while (workers < FAST_MAX_WORKERS && c <= Math.min(endChunk, curChunk + FAST_PREFETCH_AHEAD)) {
          if (!chunkBufs[c] && !inflight[c]) {
            fetchChunk(c);
          }
          c++;
        }
      }

      function pumpWrite() {
        if (clientClosed || failed || draining) return;
        while (curByte <= end) {
          var ci = Math.floor(curByte / FAST_CHUNK_SIZE);
          var buf = chunkBufs[ci];
          if (!buf) break;
          var cBase = ci * FAST_CHUNK_SIZE;
          var sliceStart = curByte - cBase;
          var sliceEnd = Math.min(buf.length, (end - cBase) + 1);
          var slice = (sliceStart === 0 && sliceEnd === buf.length) ? buf : buf.slice(sliceStart, sliceEnd);
          curByte += slice.length;
          curChunk = Math.floor(curByte / FAST_CHUNK_SIZE);
          evictOldChunks(curChunk);
          var ok = res.write(slice);
          if (!ok) {
            draining = true;
            res.once('drain', function () {
              draining = false;
              pumpWrite();
              scheduleWorkers();
            });
            return;
          }
        }
        if (curByte > end) {
          try { res.end(); } catch (e) {}
        }
      }

      scheduleWorkers();
    });
  }

  // =========================================================================
  // HLS Playlist Rewriter & SRT->VTT Converter
  // =========================================================================
  function buildProxyUrl(baseHost, route, targetUrl, headersObj) {
    var qs = 'url=' + encodeURIComponent(targetUrl);
    if (headersObj && Object.keys(headersObj).length > 0) {
      qs += '&headers=' + encodeURIComponent(JSON.stringify(headersObj));
    }
    return 'http://' + baseHost + '/' + route + '?' + qs;
  }

  function rewriteHlsPlaylist(content, playlistUrl, headersObj, baseHost) {
    var lines = String(content || '').split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.trim();
      if (!trimmed) { out.push(line); continue; }
      if (trimmed.charAt(0) === '#') {
        // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA
        var rewritten = line.replace(/URI="([^"]+)"/gi, function (m, uri) {
          var abs = resolveUrl(playlistUrl, uri);
          var route = /\.m3u8(\?|$)/i.test(abs) ? 'hls' : 'proxy';
          return 'URI="' + buildProxyUrl(baseHost, route, abs, headersObj) + '"';
        });
        out.push(rewritten);
      } else {
        var absUrl = resolveUrl(playlistUrl, trimmed);
        var isPlaylist = /\.m3u8(\?|$)/i.test(absUrl) || (i > 0 && strStartsWith(lines[i - 1].trim(), '#EXT-X-STREAM-INF'));
        out.push(buildProxyUrl(baseHost, isPlaylist ? 'hls' : 'proxy', absUrl, headersObj));
      }
    }
    return out.join('\n');
  }

  function convertSrtToVtt(text) {
    var s = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (strStartsWith(s.trim(), 'WEBVTT')) return s;
    // Convert SRT timestamps 00:01:02,345 --> 00:01:05,678 to WebVTT dots
    s = s.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    return 'WEBVTT\n\n' + s.trim() + '\n';
  }

  // =========================================================================
  // HTTP Server & API Router
  // =========================================================================
  function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, HEAD');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');
  }

  function sendJson(res, status, data) {
    setCors(res);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
  }

  function readRequestBody(req, cb) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      var raw = Buffer.concat(chunks).toString('utf8');
      cb(null, raw);
    });
    req.on('error', cb);
  }

  function saveStoreNow() {
    if (!storeFilePath) return false;
    try {
      fs.writeFileSync(storeFilePath, JSON.stringify(storeData), 'utf8');
      return true;
    } catch (e) {
      return false;
    }
  }

  function compareSemver(a, b) {
    var pa = String(a || '0').replace(/^v/i, '').split('.');
    var pb = String(b || '0').replace(/^v/i, '').split('.');
    for (var i = 0; i < 3; i++) {
      var na = parseInt(pa[i], 10) || 0;
      var nb = parseInt(pb[i], 10) || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }

  function checkGithubUpdate(currentVer) {
    var ghHeaders = assignObj({}, COMMON_HEADERS, { 'Accept': 'application/vnd.github+json' });
    return fetchJson('https://api.github.com/repos/' + MONU_REPO + '/tags?per_page=10', ghHeaders, 10000).then(function (tags) {
      if (Array.isArray(tags) && tags.length > 0) {
        var bestTag = null;
        var bestVer = '0.0.0';
        for (var i = 0; i < tags.length; i++) {
          var tn = String((tags[i] && tags[i].name) || '');
          var tv = tn.replace(/^v/i, '');
          if (!/^\d+\.\d+/.test(tv)) continue;
          if (compareSemver(tv, bestVer) > 0) {
            bestVer = tv;
            bestTag = tn;
          }
        }
        if (bestTag) {
          return {
            ok: true,
            repo: MONU_REPO,
            currentVersion: currentVer,
            latestVersion: bestVer,
            tag: bestTag,
            notes: 'New release ' + bestTag + ' is available on GitHub.',
            hasUpdate: compareSemver(bestVer, currentVer) > 0
          };
        }
      }
      throw new Error('No semver tags found');
    }).catch(function () {
      return fetchJson('https://raw.githubusercontent.com/' + MONU_REPO + '/refs/heads/main/package.json?t=' + Date.now(), COMMON_HEADERS, 10000).then(function (pkg) {
        var ver = String((pkg && pkg.version) || currentVer).replace(/^v/i, '');
        return {
          ok: true,
          repo: MONU_REPO,
          currentVersion: currentVer,
          latestVersion: ver,
          tag: 'main',
          notes: 'New version v' + ver + ' is available on main.',
          hasUpdate: compareSemver(ver, currentVer) > 0
        };
      });
    });
  }

  function applyGithubUpdate(tag, expectedVersion) {
    var ref = tag || 'main';
    var refEnc = encodeURIComponent(ref);
    var htmlUrls = [
      'https://cdn.jsdelivr.net/gh/' + MONU_REPO + '@' + refEnc + '/app/index.html',
      'https://raw.githubusercontent.com/' + MONU_REPO + '/refs/' + (ref === 'main' ? 'heads/main' : 'tags/' + refEnc) + '/app/index.html?t=' + Date.now()
    ];
    var svcUrls = [
      'https://cdn.jsdelivr.net/gh/' + MONU_REPO + '@' + refEnc + '/service/service.js',
      'https://raw.githubusercontent.com/' + MONU_REPO + '/refs/' + (ref === 'main' ? 'heads/main' : 'tags/' + refEnc) + '/service/service.js?t=' + Date.now()
    ];
    var pkgUrls = [
      'https://cdn.jsdelivr.net/gh/' + MONU_REPO + '@' + refEnc + '/package.json',
      'https://raw.githubusercontent.com/' + MONU_REPO + '/refs/' + (ref === 'main' ? 'heads/main' : 'tags/' + refEnc) + '/package.json?t=' + Date.now()
    ];

    var fetchedHtml = '';
    var fetchedSvc = '';
    var finalVersion = String(expectedVersion || ref).replace(/^v/i, '');

    return fetchTextWithFallback(pkgUrls, 10000).then(function (pkgRes) {
      var pj = safeJsonParse(pkgRes.text, null);
      if (pj && pj.version) finalVersion = String(pj.version).replace(/^v/i, '');
      return fetchTextWithFallback(htmlUrls, 20000);
    }).then(function (htmlRes) {
      fetchedHtml = htmlRes.text || '';
      if (fetchedHtml.length < 5000 || fetchedHtml.indexOf('</html>') === -1) {
        throw new Error('Downloaded app/index.html looks incomplete.');
      }
      var mVer = fetchedHtml.match(/var\s+APP_VERSION\s*=\s*'([^']+)'/);
      if (mVer && mVer[1] && compareSemver(mVer[1], finalVersion) !== 0) {
        finalVersion = String(mVer[1]).replace(/^v/i, '');
      }
      return fetchTextWithFallback(svcUrls, 20000);
    }).then(function (svcRes) {
      fetchedSvc = svcRes.text || '';
      new vm.Script(fetchedSvc, { filename: 'ota-service.js' });
      storeData.ota = {
        version: finalVersion,
        tag: ref,
        html: fetchedHtml,
        serviceCode: fetchedSvc,
        updatedAt: Date.now()
      };
      saveStoreNow();
      return {
        ok: true,
        version: finalVersion,
        tag: ref,
        html: fetchedHtml,
        savedToDisk: Boolean(storeFilePath)
      };
    });
  }


  function handleRequest(req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    var parsed = urlMod.parse(req.url || '/', true);
    var pathname = parsed.pathname || '/';
    var query = parsed.query || {};
    var hostHeader = req.headers.host || ('127.0.0.1:' + activePort);

    // Health check
    if (pathname === '/health' || pathname === '/') {
      var customCount = Object.keys(storeData.providers).length;
      return sendJson(res, 200, {
        ok: true,
        service: 'vega-tv-service',
        version: SERVICE_VERSION,
        otaVersion: (storeData.ota && storeData.ota.version) || null,
        nodeVersion: process.version,
        port: activePort,
        persistentStorage: Boolean(storeFilePath),
        builtinProviders: BUILTIN_PROVIDERS.length,
        customProviders: customCount
      });
    }

    // OTA Update Check (GitHub Tags API -> raw main fallback)
    if (pathname === '/api/check-update') {
      var curVer = String(query.current || SERVICE_VERSION);
      checkGithubUpdate(curVer).then(function (info) {
        info.otaInstalledVersion = (storeData.ota && storeData.ota.version) || null;
        info.serviceVersion = SERVICE_VERSION;
        sendJson(res, 200, info);
      }).catch(function (e) {
        sendJson(res, 502, { ok: false, error: e && e.message ? e.message : String(e) });
      });
      return;
    }

    // OTA Apply Update (downloads, validates, and saves new UI + Service to disk)
    if (pathname === '/api/apply-update' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        applyGithubUpdate(body.tag, body.version).then(function (result) {
          sendJson(res, 200, result);
        }).catch(function (e) {
          sendJson(res, 502, { ok: false, error: e && e.message ? e.message : String(e) });
        });
      });
    }

    // OTA Installed UI Payload (JSON API)
    if (pathname === '/api/ota/ui') {
      if (storeData.ota && storeData.ota.html && storeData.ota.version) {
        return sendJson(res, 200, {
          ok: true,
          ota: {
            version: storeData.ota.version,
            tag: storeData.ota.tag,
            html: storeData.ota.html,
            updatedAt: storeData.ota.updatedAt
          }
        });
      }
      return sendJson(res, 200, { ok: true, ota: null });
    }

    // OTA Clean Full-Page App Server (replaces broken document.write() with clean navigation!)
    if (pathname === '/ota/app') {
      if (storeData.ota && storeData.ota.html) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        return res.end(storeData.ota.html);
      }
      return sendJson(res, 404, { ok: false, error: 'No OTA update installed' });
    }

    // OTA Reset (failsafe revert to base build)
    if (pathname === '/api/ota/reset' && req.method === 'POST') {
      storeData.ota = null;
      saveStoreNow();
      return sendJson(res, 200, { ok: true });
    }

    // Stream Format Sniffer (detects real HLS/MP4/MKV/WebM/DASH even without extension)
    if (pathname === '/probe') {
      var probeUrl = query.url;
      if (!probeUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var probeHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      var pReqHdr = cloneHeaders(probeHeaders);
      pReqHdr['Range'] = 'bytes=0-1023';
      var probeAborted = false;
      res.on('close', function () {
        if (!res.finished && !res.writableEnded) probeAborted = true;
      });
      httpRequest({
        url: probeUrl,
        method: 'GET',
        headers: pReqHdr,
        rawStream: true,
        timeout: 5500
      }, function (err, up) {
        if (probeAborted) {
          if (up && up.stream) { try { up.stream.destroy(); } catch (e) {} }
          return;
        }
        if (err) return sendJson(res, 200, { ok: false, format: 'unknown', error: err.message });
        var ct = String(up.headers['content-type'] || '').toLowerCase();
        var finalUrl = String(up.url || probeUrl);
        var chunks = [];
        var total = 0;
        var done = false;
        function finishProbe() {
          if (done) return;
          done = true;
          try { up.stream.destroy(); } catch (e) {}
          if (probeAborted) return;
          var headText = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
          var fmt = 'unknown';
          if (strContains(headText, '#EXTM3U') || strContains(ct, 'mpegurl') || /\.m3u8(\?|$)/i.test(finalUrl)) fmt = 'hls';
          else if (strContains(ct, 'dash+xml') || /\.mpd(\?|$)/i.test(finalUrl)) fmt = 'dash';
          else if (strContains(ct, 'matroska') || /\.mkv(\?|$)/i.test(finalUrl)) fmt = 'mkv';
          else if (strContains(ct, 'webm') || /\.webm(\?|$)/i.test(finalUrl)) fmt = 'webm';
          else if (strContains(ct, 'mp4') || /\.(mp4|m4v)(\?|$)/i.test(finalUrl)) fmt = 'mp4';
          else if (strContains(ct, 'video/')) fmt = 'mp4';
          sendJson(res, 200, { ok: true, format: fmt, contentType: ct, finalUrl: finalUrl, status: up.status });
        }
        up.stream.on('data', function (c) {
          if (total < 1024) {
            chunks.push(c);
            total += c.length;
          }
          if (total >= 1024) finishProbe();
        });
        up.stream.on('end', finishProbe);
        up.stream.on('error', finishProbe);
      });
      return;
    }

    // Fast Multi-Chunk Range Streaming Accelerator (/fast)
    if (pathname === '/fast') {
      var fastUrl = query.url;
      if (!fastUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var fastHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      handleFastStream(req, res, fastUrl, fastHeaders);
      return;
    }

    // Generic CORS/Header Proxy (supports Range streaming & clean socket teardown for video!)
    if (pathname === '/proxy') {
      var targetUrl = query.url;
      if (!targetUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var customHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      var reqHeaders = cloneHeaders(customHeaders);
      if (req.headers.range) reqHeaders['Range'] = req.headers.range;
      var clientClosed = false;
      var activeUpStream = null;
      res.on('close', function () {
        if (!res.finished && !res.writableEnded) {
          clientClosed = true;
          if (activeUpStream) { try { activeUpStream.destroy(); } catch (e) {} }
        }
      });

      function pipeProxyResponse(up) {
        if (clientClosed) {
          try { up.stream.destroy(); } catch (e) {}
          return;
        }
        activeUpStream = up.stream;
        setCors(res);
        res.statusCode = up.status || 200;
        var passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'content-encoding'];
        for (var i = 0; i < passHeaders.length; i++) {
          var hk = passHeaders[i];
          if (up.headers[hk]) res.setHeader(hk, up.headers[hk]);
        }
        if (!res.getHeader('content-type')) {
          if (/\.ts(\?|$)/i.test(targetUrl)) res.setHeader('content-type', 'video/mp2t');
          else if (/\.m3u8(\?|$)/i.test(targetUrl)) res.setHeader('content-type', 'application/vnd.apple.mpegurl');
          else if (/\.mp4(\?|$)/i.test(targetUrl)) res.setHeader('content-type', 'video/mp4');
          else if (/\.mkv(\?|$)/i.test(targetUrl)) res.setHeader('content-type', 'video/x-matroska');
          else if (/\.webm(\?|$)/i.test(targetUrl)) res.setHeader('content-type', 'video/webm');
        }
        if (!res.getHeader('accept-ranges') && (up.status === 200 || up.status === 206)) {
          res.setHeader('accept-ranges', 'bytes');
        }
        if (req.method === 'HEAD') {
          try { up.stream.destroy(); } catch (e) {}
          return res.end();
        }
        // Prevent uncaught upstream stream errors from crashing the Node service!
        up.stream.on('error', function () {
          try { res.end(); } catch (e) {}
        });
        up.stream.pipe(res);
      }

      httpRequest({
        url: targetUrl,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: reqHeaders,
        rawStream: true,
        timeout: 25000
      }, function (err, up) {
        if (clientClosed) {
          if (up && up.stream) { try { up.stream.destroy(); } catch (e) {} }
          return;
        }
        if (err) return sendJson(res, 502, { error: err.message });
        // Retry once without Referer/Origin if upstream rejects with 403/401
        if ((up.status === 403 || up.status === 401) && (hasHeader(reqHeaders, 'referer') || hasHeader(reqHeaders, 'origin'))) {
          try { up.stream.destroy(); } catch (e) {}
          var cleanHdr = cloneHeaders(reqHeaders);
          for (var ck in cleanHdr) {
            if (ck.toLowerCase() === 'referer' || ck.toLowerCase() === 'origin') delete cleanHdr[ck];
          }
          return httpRequest({
            url: targetUrl,
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers: cleanHdr,
            rawStream: true,
            timeout: 25000
          }, function (err2, up2) {
            if (err2) return sendJson(res, 502, { error: err2.message });
            pipeProxyResponse(up2);
          });
        }
        pipeProxyResponse(up);
      });
      return;
    }

    // HLS .m3u8 Proxy & Playlist Rewriter
    if (pathname === '/hls') {
      var hlsUrl = query.url;
      if (!hlsUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var hlsHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      function respondHls(up) {
        var body = up.text || '';
        setCors(res);
        if (strContains(body, '#EXTM3U')) {
          var rewritten = rewriteHlsPlaylist(body, up.url || hlsUrl, hlsHeaders, hostHeader);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.end(rewritten);
        } else {
          res.statusCode = up.status || 200;
          res.setHeader('Content-Type', up.headers['content-type'] || 'application/octet-stream');
          res.end(up.buffer);
        }
      }
      httpRequest({
        url: hlsUrl,
        headers: hlsHeaders,
        timeout: 12000
      }, function (err, up) {
        if (err) return sendJson(res, 502, { error: err.message });
        if ((up.status === 403 || up.status === 401) && (hasHeader(hlsHeaders, 'referer') || hasHeader(hlsHeaders, 'origin'))) {
          var hClean = cloneHeaders(hlsHeaders);
          for (var hk2 in hClean) {
            if (hk2.toLowerCase() === 'referer' || hk2.toLowerCase() === 'origin') delete hClean[hk2];
          }
          return httpRequest({ url: hlsUrl, headers: hClean, timeout: 12000 }, function (err2, up2) {
            if (err2) return sendJson(res, 502, { error: err2.message });
            respondHls(up2);
          });
        }
        respondHls(up);
      });
      return;
    }

    // Subtitle Proxy & SRT -> WebVTT Converter
    if (pathname === '/sub') {
      var subUrl = query.url;
      if (!subUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var subHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      httpRequest({
        url: subUrl,
        headers: subHeaders,
        timeout: 12000
      }, function (err, up) {
        if (err) return sendJson(res, 502, { error: err.message });
        var vtt = convertSrtToVtt(up.text);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.end(vtt);
      });
      return;
    }

    // Storage API
    if (pathname === '/api/storage' && req.method === 'GET') {
      var key = query.key;
      if (key) return sendJson(res, 200, { key: key, value: storeData.kv[key] });
      return sendJson(res, 200, { kv: storeData.kv });
    }
    if (pathname === '/api/storage' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        if (body.delete) {
          delete storeData.kv[body.delete];
        } else if (body.key) {
          storeData.kv[body.key] = body.value;
        }
        scheduleSaveStore();
        sendJson(res, 200, { ok: true });
      });
    }

    // Provider List
    if (pathname === '/api/provider/list') {
      var installed = [];
      for (var pk in storeData.providers) {
        if (!Object.prototype.hasOwnProperty.call(storeData.providers, pk)) continue;
        var p = storeData.providers[pk];
        installed.push({
          author: p.author,
          value: p.value,
          display_name: p.display_name,
          version: p.version,
          type: p.type || 'global',
          icon: p.icon || '',
          disabled: Boolean(p.disabled),
          sourceUrl: p.sourceUrl,
          builtin: false,
          modules: Object.keys(p.modules || {})
        });
      }
      return sendJson(res, 200, { ok: true, builtin: BUILTIN_PROVIDERS, installed: installed });
    }

    // Fetch Vega Provider Manifest
    if (pathname === '/api/provider/fetch-manifest' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        var src;
        try {
          src = createProviderSource(body.source);
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
        var manifestUrls = [];
        if (src.manifestUrl) {
          manifestUrls.push(src.manifestUrl);
        } else {
          var cdnMfBase = toJsDelivrBase(src.url);
          if (cdnMfBase) manifestUrls.push(cdnMfBase + '/manifest.json');
          manifestUrls.push(src.url.replace(/\/+$/, '') + '/manifest.json');
        }
        fetchTextWithFallback(manifestUrls, 14000).then(function (up) {
          var json = JSON.parse(up.text);
          var parsedManifest = parseManifestPayload(json);
          var providers = [];
          for (var i = 0; i < parsedManifest.items.length; i++) {
            var it = parsedManifest.items[i];
            if (!it || !it.value) continue;
            providers.push({
              value: it.value,
              display_name: it.display_name || it.value,
              version: it.version || '1.0',
              icon: it.icon || '',
              type: it.type || 'global',
              disabled: Boolean(it.disabled),
              adult: Boolean(it.adult),
              path: it.path || '',
              capabilities: it.capabilities || null
            });
          }
          sendJson(res, 200, { ok: true, source: src, name: parsedManifest.name, providers: providers });
        }).catch(function (e) {
          sendJson(res, 502, { error: e.message || String(e) });
        });
      });
    }

    // Install Vega Provider
    if (pathname === '/api/provider/install' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        var src = body.source;
        var prov = body.provider;
        if (!src || !src.url || !prov || !prov.value) {
          return sendJson(res, 400, { error: 'Missing source or provider' });
        }
        installProviderModules(src.url, prov, prov.path).then(function (resObj) {
          var modules = resObj.modules;
          if (!modules.catalog && !modules.posts) {
            return sendJson(res, 502, { error: 'No valid JS modules found at ' + resObj.folderUrl + (resObj.errors.length ? (' (' + resObj.errors.join('; ') + ')') : '') });
          }
          var key = (src.author || 'custom') + '::' + prov.value;
          storeData.providers[key] = {
            author: src.author || 'custom',
            value: prov.value,
            display_name: prov.display_name || prov.value,
            version: prov.version || '1.0',
            type: prov.type || 'global',
            icon: prov.icon || '',
            path: prov.path || '',
            disabled: false,
            sourceUrl: src.url,
            modules: modules,
            installedAt: Date.now()
          };
          scheduleSaveStore();
          sendJson(res, 200, { ok: true, key: key, modules: Object.keys(modules), warnings: resObj.errors });
        }).catch(function (e) {
          sendJson(res, 500, { error: e.message || String(e) });
        });
      });
    }

    // Remove Vega Provider
    if (pathname === '/api/provider/remove' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        var key = (body.author || 'custom') + '::' + body.value;
        delete storeData.providers[key];
        scheduleSaveStore();
        sendJson(res, 200, { ok: true });
      });
    }

    // Toggle Vega Provider
    if (pathname === '/api/provider/toggle' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        var key = (body.author || 'custom') + '::' + body.value;
        if (storeData.providers[key]) {
          storeData.providers[key].disabled = Boolean(body.disabled);
          scheduleSaveStore();
        }
        sendJson(res, 200, { ok: true });
      });
    }

    // Execute Provider Call
    if (pathname === '/api/provider/call' && req.method === 'POST') {
      return readRequestBody(req, function (err, raw) {
        if (err) return sendJson(res, 400, { error: err.message });
        var body = safeJsonParse(raw, {});
        var author = body.author || 'vega-builtin';
        var value = body.value;
        var moduleName = body.module;
        var fnName = body.fn;
        var args = body.args || {};

        if (!value || !moduleName) {
          return sendJson(res, 400, { error: 'Missing value or module' });
        }

        var execPromise;
        if (author === 'vega-builtin') {
          execPromise = callBuiltinProvider(value, moduleName, fnName, args);
        } else {
          var key = author + '::' + value;
          var rec = storeData.providers[key];
          if (!rec) return sendJson(res, 404, { error: 'Provider not installed: ' + key });
          // Auto self-heal: if a provider module (like meta.js or stream.js) was missing due to an earlier timeout, fetch it automatically on-demand!
          if ((!rec.modules || !rec.modules[moduleName]) && rec.sourceUrl) {
            execPromise = fetchSingleModule(rec.sourceUrl, rec.value, rec.path || '', moduleName, 14000).then(function (fetched) {
              if (!rec.modules) rec.modules = {};
              rec.modules[moduleName] = fetched.text;
              scheduleSaveStore();
              return executeExternalProviderModule(rec, moduleName, fnName, args);
            }).catch(function (fetchErr) {
              throw new Error('Provider ' + value + ' is missing module "' + moduleName + '" and auto-download failed: ' + (fetchErr && fetchErr.message ? fetchErr.message : String(fetchErr)));
            });
          } else {
            execPromise = executeExternalProviderModule(rec, moduleName, fnName, args);
          }
        }

        execPromise.then(function (result) {
          sendJson(res, 200, { ok: true, result: result });
        }).catch(function (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        });
      });
    }

    sendJson(res, 404, { error: 'Not found: ' + pathname });
  }

  // =========================================================================
  // Start Local Server with Automatic Port Fallback
  // =========================================================================
  function startServer(portIndex) {
    if (portIndex >= DEFAULT_PORTS.length) {
      console.error('[VegaTV] Could not bind to any port in ' + DEFAULT_PORTS.join(', '));
      return;
    }
    var port = DEFAULT_PORTS[portIndex];
    var server = http.createServer(handleRequest);
    server.on('error', function (err) {
      if (err && err.code === 'EADDRINUSE') {
        console.log('[VegaTV] Port ' + port + ' already in use, trying next...');
        startServer(portIndex + 1);
      } else {
        console.error('[VegaTV] Server error:', err);
      }
    });
    server.listen(port, '127.0.0.1', function () {
      activePort = port;
      if (typeof global !== 'undefined') global.__VEGA_TV_SERVICE_STARTED__ = true;
      console.log('[Monu] Service v' + SERVICE_VERSION + ' listening on http://127.0.0.1:' + port);
    });
  }

  // Safe boot-time OTA service loader: if a newer verified service.js was installed in-app, run it instead!
  if (typeof global !== 'undefined' && !global.__MONU_OTA_SERVICE_BOOTED__ &&
      storeData.ota && storeData.ota.serviceCode && storeData.ota.version &&
      compareSemver(storeData.ota.version, SERVICE_VERSION) > 0) {
    global.__MONU_OTA_SERVICE_BOOTED__ = true;
    try {
      vm.runInThisContext(storeData.ota.serviceCode, { filename: 'monu-ota-service-' + storeData.ota.version + '.js' });
      console.log('[Monu] Booted OTA service v' + storeData.ota.version);
      return;
    } catch (otaErr) {
      console.error('[Monu] OTA service failed, falling back to base v' + SERVICE_VERSION + ':', otaErr && otaErr.message);
    }
  }

  startServer(0);
})();
