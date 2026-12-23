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

  var SERVICE_VERSION = '1.1.0';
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
    baseUrlCache: {} // key: providerValue -> { url, time }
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
        var entry = storeData.baseUrlCache[pv];
        if (entry && entry.url && Date.now() - entry.time < 3600000) {
          return PromiseImpl.resolve(entry.url);
        }
        return PromiseImpl.resolve('');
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
  // Built-In Working Open Media Providers (100% Legal, Zero-Auth, Tested Live)
  // =========================================================================
  var OPEN_CINEMA_ITEMS = [
    {
      id: 'big-buck-bunny',
      title: 'Big Buck Bunny',
      year: 2008,
      type: 'movie',
      genre: 'Animation',
      rating: 6.4,
      image: 'https://archive.org/services/img/BigBuckBunny_124',
      synopsis: 'A large and lovable rabbit deals with three tiny bullies, led by a flying squirrel, who are determined to squelch his happiness.',
      streams: [
        { server: 'Mux Adaptive HLS', link: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', type: 'm3u8', quality: '1080' },
        { server: 'Archive.org MP4', link: 'https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4', type: 'mp4', quality: '720' }
      ]
    },
    {
      id: 'tears-of-steel',
      title: 'Tears of Steel',
      year: 2012,
      type: 'movie',
      genre: 'Sci-Fi',
      rating: 5.7,
      image: 'https://archive.org/services/img/Tears-of-Steel',
      synopsis: 'In a dystopian future, a group of warriors and scientists gather at the Oude Kerk in Amsterdam to stage a crucial event from the past.',
      streams: [
        { server: 'Unified HLS', link: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8', type: 'm3u8', quality: '1080' },
        { server: 'Archive.org MP4', link: 'https://archive.org/download/Tears-of-Steel/tears_of_steel_720p.mp4', type: 'mp4', quality: '720' }
      ]
    },
    {
      id: 'sintel',
      title: 'Sintel',
      year: 2010,
      type: 'movie',
      genre: 'Fantasy',
      rating: 7.4,
      image: 'https://archive.org/services/img/Sintel',
      synopsis: 'A lonely young woman named Sintel helps and befriends a dragon whom she calls Scales. When he is kidnapped, she sets out on a perilous quest.',
      streams: [
        { server: 'Archive.org MP4', link: 'https://archive.org/download/Sintel/sintel-2048-surround_512kb.mp4', type: 'mp4', quality: '720' }
      ],
      archiveId: 'Sintel'
    },
    {
      id: 'elephants-dream',
      title: 'Elephants Dream',
      year: 2006,
      type: 'movie',
      genre: 'Sci-Fi',
      rating: 5.6,
      image: 'https://archive.org/services/img/ElephantsDream',
      synopsis: 'Two strange characters explore a capricious and seemingly infinite machine. The world\'s first open movie made with Blender.',
      streams: [
        { server: 'Archive.org MP4', link: 'https://archive.org/download/ElephantsDream/ed_1024_512kb.mp4', type: 'mp4', quality: '720' }
      ],
      archiveId: 'ElephantsDream'
    },
    {
      id: 'NightOfTheLivingDead1968',
      title: 'Night of the Living Dead',
      year: 1968,
      type: 'movie',
      genre: 'Horror',
      rating: 7.8,
      image: 'https://archive.org/services/img/NightOfTheLivingDead1968',
      synopsis: 'A ragtag group of Pennsylvanians barricade themselves in an old farmhouse to remain safe from a horde of flesh-eating ghouls.',
      archiveId: 'NightOfTheLivingDead1968'
    },
    {
      id: 'HisGirlFriday1940',
      title: 'His Girl Friday',
      year: 1940,
      type: 'movie',
      genre: 'Comedy',
      rating: 7.8,
      image: 'https://archive.org/services/img/HisGirlFriday1940',
      synopsis: 'A newspaper editor uses every trick in the book to keep his ace reporter ex-wife from remarrying.',
      archiveId: 'HisGirlFriday1940'
    },
    {
      id: 'Charade1963',
      title: 'Charade',
      year: 1963,
      type: 'movie',
      genre: 'Thriller',
      rating: 7.9,
      image: 'https://archive.org/services/img/Charade1963',
      synopsis: 'Romance and suspense ensue in Paris as a woman is pursued by several men who want a fortune her murdered husband had stolen.',
      archiveId: 'Charade1963'
    },
    {
      id: 'Nosferatu_1922',
      title: 'Nosferatu',
      year: 1922,
      type: 'movie',
      genre: 'Horror',
      rating: 7.9,
      image: 'https://archive.org/services/img/Nosferatu_1922',
      synopsis: 'Vampire Count Orlok expresses interest in a new residence and real estate agent Hutter\'s wife.',
      archiveId: 'Nosferatu_1922'
    },
    {
      id: 'TheGeneral1926',
      title: 'The General',
      year: 1926,
      type: 'movie',
      genre: 'Comedy',
      rating: 8.1,
      image: 'https://archive.org/services/img/TheGeneral1926',
      synopsis: 'When Union spies steal an engineer\'s beloved locomotive, he pursues it single-handedly and straight through enemy lines.',
      archiveId: 'TheGeneral1926'
    },
    {
      id: 'house_on_haunted_hill_ipod',
      title: 'House on Haunted Hill',
      year: 1959,
      type: 'movie',
      genre: 'Horror',
      rating: 6.7,
      image: 'https://archive.org/services/img/house_on_haunted_hill_ipod',
      synopsis: 'A millionaire offers ten thousand dollars to five people who agree to be locked in a large, spooky, rented house overnight.',
      archiveId: 'house_on_haunted_hill_ipod'
    },
    {
      id: 'Plan_9_from_Outer_Space_1959',
      title: 'Plan 9 from Outer Space',
      year: 1959,
      type: 'movie',
      genre: 'Sci-Fi',
      rating: 4.0,
      image: 'https://archive.org/services/img/Plan_9_from_Outer_Space_1959',
      synopsis: 'Aliens resurrect dead humans as zombies and vampires to stop humankind from creating the Solaranite.',
      archiveId: 'Plan_9_from_Outer_Space_1959'
    },
    {
      id: 'detour_1945',
      title: 'Detour',
      year: 1945,
      type: 'movie',
      genre: 'Noir',
      rating: 7.3,
      image: 'https://archive.org/services/img/detour_1945',
      synopsis: 'Chance events trap hitch-hiking nightclub pianist Al Roberts in a tightening net of death, deception and blackmail.',
      archiveId: 'detour_1945'
    }
  ];

  function archiveStripHtml(str) {
    return decodeEntities(String(str || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  }

  function archiveSearch(query, page, rows) {
    var r = rows || 18;
    var p = page || 1;
    var url = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent(query) +
      '&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&fl%5B%5D=downloads&fl%5B%5D=description' +
      '&sort%5B%5D=downloads+desc&rows=' + r + '&page=' + p + '&output=json';
    return fetchJson(url, COMMON_HEADERS, 15000).then(function (json) {
      var docs = (json && json.response && json.response.docs) || [];
      var out = [];
      for (var i = 0; i < docs.length; i++) {
        var d = docs[i];
        if (!d.identifier || !d.title) continue;
        out.push({
          title: Array.isArray(d.title) ? d.title[0] : String(d.title),
          link: d.identifier,
          image: 'https://archive.org/services/img/' + encodeURIComponent(d.identifier),
          year: d.year ? parseInt(d.year, 10) : undefined,
          type: 'movie',
          description: archiveStripHtml(Array.isArray(d.description) ? d.description[0] : d.description).slice(0, 260)
        });
      }
      return out;
    });
  }

  function archiveGetMeta(identifier) {
    var url = 'https://archive.org/metadata/' + encodeURIComponent(identifier);
    return fetchJson(url, COMMON_HEADERS, 15000).then(function (json) {
      var md = (json && json.metadata) || {};
      var files = (json && json.files) || [];
      var title = md.title ? (Array.isArray(md.title) ? md.title[0] : String(md.title)) : identifier;
      var desc = archiveStripHtml(Array.isArray(md.description) ? md.description.join(' ') : md.description);
      var server = json.server || 'archive.org';
      var dir = json.dir || ('/download/' + identifier);
      var links = [];
      var subs = [];

      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var name = String(f.name || '');
        if (/\.(srt|vtt)$/i.test(name)) {
          subs.push({
            title: name.replace(/^.*\//, ''),
            language: 'en',
            type: /\.vtt$/i.test(name) ? 'text/vtt' : 'application/x-subrip',
            uri: 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' + name.split('/').map(encodeURIComponent).join('/')
          });
        }
      }

      var videoFiles = [];
      for (var j = 0; j < files.length; j++) {
        var vf = files[j];
        var vn = String(vf.name || '');
        if (/\.(mp4|m4v|ogv|webm)$/i.test(vn) && !/\.ia\.mp4$/i.test(vn)) {
          videoFiles.push(vf);
        }
      }
      if (videoFiles.length === 0) {
        for (var k = 0; k < files.length; k++) {
          if (/\.mp4$/i.test(String(files[k].name || ''))) videoFiles.push(files[k]);
        }
      }
      videoFiles.sort(function (a, b) {
        var am = /\.mp4$/i.test(a.name) ? 0 : 1;
        var bm = /\.mp4$/i.test(b.name) ? 0 : 1;
        if (am !== bm) return am - bm;
        return (parseInt(b.size || 0, 10) || 0) - (parseInt(a.size || 0, 10) || 0);
      });

      var streamList = [];
      for (var v = 0; v < Math.min(videoFiles.length, 6); v++) {
        var fileObj = videoFiles[v];
        var dlUrl = 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' + String(fileObj.name).split('/').map(encodeURIComponent).join('/');
        var sizeMb = fileObj.size ? Math.round(parseInt(fileObj.size, 10) / (1024 * 1024)) : 0;
        var qLabel = fileObj.height ? (fileObj.height + 'p') : (sizeMb ? (sizeMb + ' MB') : 'MP4');
        streamList.push({
          server: (fileObj.format || 'Archive.org MP4') + (sizeMb ? ' (' + sizeMb + ' MB)' : ''),
          link: dlUrl,
          type: /\.webm$/i.test(fileObj.name) ? 'webm' : 'mp4',
          quality: qLabel,
          subtitles: subs.slice(0, 5)
        });
      }

      if (streamList.length > 0) {
        links.push({
          title: 'Watch Movie',
          quality: streamList[0].quality || 'HD',
          directLinks: [{
            title: title,
            link: JSON.stringify(streamList),
            type: 'movie'
          }]
        });
      }

      // If it's a multi-video collection (like a TV series), expose individual episodes
      if (videoFiles.length > 1) {
        var epLinks = [];
        for (var e = 0; e < Math.min(videoFiles.length, 30); e++) {
          var ef = videoFiles[e];
          var eUrl = 'https://archive.org/download/' + encodeURIComponent(identifier) + '/' + String(ef.name).split('/').map(encodeURIComponent).join('/');
          var epStream = [{ server: ef.format || 'Archive.org', link: eUrl, type: /\.webm$/i.test(ef.name) ? 'webm' : 'mp4', subtitles: subs.slice(0, 3) }];
          epLinks.push({
            title: String(ef.name).replace(/^.*\//, '').replace(/\.(mp4|m4v|ogv|webm)$/i, '').replace(/[_]+/g, ' '),
            link: JSON.stringify(epStream),
            type: 'series'
          });
        }
        links.push({
          title: 'All Video Files (' + epLinks.length + ')',
          directLinks: epLinks
        });
      }

      return {
        title: title,
        image: 'https://archive.org/services/img/' + encodeURIComponent(identifier),
        poster: 'https://archive.org/services/img/' + encodeURIComponent(identifier),
        synopsis: desc || 'Public domain media hosted on the Internet Archive.',
        type: 'movie',
        tags: md.subject ? (Array.isArray(md.subject) ? md.subject.slice(0, 5) : [String(md.subject)]) : ['Public Domain'],
        rating: md.year ? String(md.year) : undefined,
        linkList: links
      };
    });
  }

  // NASA Media Provider
  function nasaSearch(query, page) {
    var url = 'https://images-api.nasa.gov/search?q=' + encodeURIComponent(query || 'space') +
      '&media_type=video&page=' + (page || 1) + '&page_size=18';
    return fetchJson(url, COMMON_HEADERS, 15000).then(function (json) {
      var items = (json && json.collection && json.collection.items) || [];
      var out = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var d = it.data && it.data[0];
        if (!d || !d.nasa_id) continue;
        var img = '';
        if (it.links && it.links.length) {
          for (var j = 0; j < it.links.length; j++) {
            if (it.links[j].render === 'image' && it.links[j].href) {
              img = it.links[j].href;
              break;
            }
          }
        }
        out.push({
          title: d.title || d.nasa_id,
          link: JSON.stringify({ id: d.nasa_id, href: it.href, title: d.title, desc: d.description, img: img, date: d.date_created, keywords: d.keywords || [] }),
          image: img,
          year: d.date_created ? parseInt(String(d.date_created).slice(0, 4), 10) : undefined,
          type: 'movie',
          description: String(d.description || '').slice(0, 260)
        });
      }
      return out;
    });
  }

  function nasaGetMeta(linkJson) {
    var info = safeJsonParse(linkJson, { id: linkJson });
    var assetUrl = info.href || ('https://images-assets.nasa.gov/video/' + encodeURIComponent(info.id) + '/collection.json');
    return fetchJson(assetUrl, COMMON_HEADERS, 12000).then(function (files) {
      var list = Array.isArray(files) ? files : [];
      var subs = [];
      var mp4s = [];
      for (var i = 0; i < list.length; i++) {
        var u = String(list[i] || '').replace(/^http:\/\//i, 'https://');
        if (/\.vtt$/i.test(u)) {
          subs.push({ title: 'English (NASA)', language: 'en', type: 'text/vtt', uri: u });
        } else if (/\.mp4$/i.test(u)) {
          mp4s.push(u);
        }
      }
      var streams = [];
      for (var j = 0; j < mp4s.length; j++) {
        var mu = mp4s[j];
        var label = 'NASA MP4';
        var q = '720';
        if (strContains(mu, '~orig')) { label = 'Original HD'; q = '1080'; }
        else if (strContains(mu, '~large')) { label = 'Large HD'; q = '1080'; }
        else if (strContains(mu, '~medium')) { label = 'Medium SD'; q = '480'; }
        else if (strContains(mu, '~mobile')) { label = 'Mobile'; q = '360'; }
        else if (strContains(mu, '~small')) { label = 'Small'; q = '360'; }
        streams.push({ server: label, link: mu, type: 'mp4', quality: q, subtitles: subs });
      }
      // Prefer large/orig first
      streams.sort(function (a, b) {
        var rank = function (s) {
          if (s.server === 'Original HD') return 0;
          if (s.server === 'Large HD') return 1;
          if (s.server === 'Medium SD') return 2;
          return 3;
        };
        return rank(a) - rank(b);
      });
      return {
        title: info.title || info.id,
        image: info.img || '',
        poster: info.img || '',
        synopsis: info.desc || 'NASA public domain mission footage.',
        type: 'movie',
        rating: info.date ? String(info.date).slice(0, 4) : undefined,
        tags: Array.isArray(info.keywords) ? info.keywords.slice(0, 5) : ['NASA', 'Space'],
        linkList: streams.length ? [{
          title: 'Watch NASA Video',
          quality: streams[0].quality,
          directLinks: [{ title: info.title || info.id, link: JSON.stringify(streams), type: 'movie' }]
        }] : []
      };
    });
  }

  // Free Live TV Provider (iptv-org public API, cached in memory for 30 min)
  var iptvCache = { time: 0, channels: null, byCategory: null };
  function loadIptvData() {
    if (iptvCache.channels && Date.now() - iptvCache.time < 1800000) {
      return PromiseImpl.resolve(iptvCache);
    }
    return PromiseImpl.all([
      fetchJson('https://iptv-org.github.io/api/streams.json', COMMON_HEADERS, 20000),
      fetchJson('https://iptv-org.github.io/api/channels.json', COMMON_HEADERS, 20000)
    ]).then(function (results) {
      var streams = Array.isArray(results[0]) ? results[0] : [];
      var channels = Array.isArray(results[1]) ? results[1] : [];
      var chMap = {};
      for (var i = 0; i < channels.length; i++) {
        var ch = channels[i];
        if (ch && ch.id && !ch.is_nsfw) chMap[ch.id] = ch;
      }
      var merged = [];
      var byCat = {};
      var seen = {};
      for (var j = 0; j < streams.length; j++) {
        var st = streams[j];
        if (!st || !st.url || !/\.m3u8/i.test(st.url)) continue;
        var key = st.channel || st.url;
        if (seen[key]) continue;
        var meta = st.channel ? chMap[st.channel] : null;
        if (st.channel && !meta) continue;
        seen[key] = 1;
        var cats = (meta && Array.isArray(meta.categories) && meta.categories.length) ? meta.categories : ['general'];
        var item = {
          id: key,
          title: (meta && meta.name) ? meta.name : (st.title || 'Live Channel'),
          url: st.url,
          quality: st.quality || 'HD',
          country: (meta && meta.country) || '',
          categories: cats,
          userAgent: st.user_agent || null,
          referrer: st.referrer || null,
          logo: (meta && meta.logo) ? meta.logo : ''
        };
        merged.push(item);
        for (var c = 0; c < cats.length; c++) {
          var cname = cats[c].toLowerCase();
          if (!byCat[cname]) byCat[cname] = [];
          if (byCat[cname].length < 80) byCat[cname].push(item);
        }
      }
      iptvCache = { time: Date.now(), channels: merged, byCategory: byCat };
      return iptvCache;
    });
  }

  function iptvToPost(ch) {
    var headers = {};
    if (ch.userAgent) headers['User-Agent'] = ch.userAgent;
    if (ch.referrer) headers['Referer'] = ch.referrer;
    return {
      title: ch.title,
      link: JSON.stringify({
        title: ch.title,
        url: ch.url,
        quality: ch.quality,
        country: ch.country,
        categories: ch.categories,
        headers: headers
      }),
      image: ch.logo || '',
      tag: 'LIVE' + (ch.country ? ' \u2022 ' + ch.country : ''),
      type: 'movie',
      description: 'Free live broadcast (' + (ch.categories || []).join(', ') + ')'
    };
  }

  var BUILTIN_PROVIDERS = [
    {
      author: 'vega-builtin',
      value: 'open-cinema',
      display_name: 'Vega Open Cinema',
      version: '1.0.0',
      type: 'global',
      icon: '',
      builtin: true,
      description: 'Curated open-source & public domain HD movies (instant playback).'
    },
    {
      author: 'vega-builtin',
      value: 'archive-org',
      display_name: 'Internet Archive',
      version: '1.0.0',
      type: 'global',
      icon: '',
      builtin: true,
      description: '30,000+ free classic movies, sci-fi, horror, noir, documentaries & TV.'
    },
    {
      author: 'vega-builtin',
      value: 'nasa-media',
      display_name: 'NASA Media',
      version: '1.0.0',
      type: 'global',
      icon: '',
      builtin: true,
      description: 'HD space missions, launches, ISS, Mars & science documentaries with captions.'
    },
    {
      author: 'vega-builtin',
      value: 'iptv-free',
      display_name: 'Free Live TV',
      version: '1.0.0',
      type: 'global',
      icon: '',
      builtin: true,
      description: 'Free-to-air public live HLS channels worldwide (News, Movies, Science, Music).'
    }
  ];

  function callBuiltinProvider(value, moduleName, fnName, args) {
    args = args || {};
    if (value === 'open-cinema') {
      if (moduleName === 'catalog') {
        return PromiseImpl.resolve({
          catalog: [
            { title: 'Featured Open Movies', filter: 'all', hero: true },
            { title: 'Sci-Fi & Fantasy', filter: 'scifi' },
            { title: 'Classic Cinema & Noir', filter: 'classic' },
            { title: 'Horror & Thriller', filter: 'horror' }
          ],
          genres: [
            { title: 'Animation', filter: 'Animation' },
            { title: 'Sci-Fi', filter: 'Sci-Fi' },
            { title: 'Horror', filter: 'Horror' },
            { title: 'Comedy', filter: 'Comedy' },
            { title: 'Thriller', filter: 'Thriller' },
            { title: 'Noir', filter: 'Noir' }
          ]
        });
      }
      if (moduleName === 'posts' && fnName === 'getPosts') {
        var f = args.filter || 'all';
        var list = OPEN_CINEMA_ITEMS.filter(function (it) {
          if (f === 'all') return true;
          if (f === 'scifi') return it.genre === 'Sci-Fi' || it.genre === 'Fantasy';
          if (f === 'classic') return it.year <= 1968;
          if (f === 'horror') return it.genre === 'Horror' || it.genre === 'Thriller';
          return it.genre.toLowerCase() === f.toLowerCase();
        });
        return PromiseImpl.resolve(list.map(function (it) {
          return {
            title: it.title,
            link: it.id,
            image: it.image,
            year: it.year,
            rating: it.rating,
            tag: it.genre,
            type: 'movie',
            description: it.synopsis
          };
        }));
      }
      if (moduleName === 'posts' && fnName === 'getSearchPosts') {
        var q = String(args.searchQuery || '').toLowerCase();
        var hits = OPEN_CINEMA_ITEMS.filter(function (it) {
          return strContains(it.title.toLowerCase(), q) || strContains(it.genre.toLowerCase(), q) || strContains(it.synopsis.toLowerCase(), q);
        });
        return PromiseImpl.resolve(hits.map(function (it) {
          return { title: it.title, link: it.id, image: it.image, year: it.year, rating: it.rating, tag: it.genre, type: 'movie', description: it.synopsis };
        }));
      }
      if (moduleName === 'meta' && fnName === 'getMeta') {
        var found = null;
        for (var i = 0; i < OPEN_CINEMA_ITEMS.length; i++) {
          if (OPEN_CINEMA_ITEMS[i].id === args.link) { found = OPEN_CINEMA_ITEMS[i]; break; }
        }
        if (!found) return archiveGetMeta(args.link);
        if (found.streams && found.streams.length) {
          return PromiseImpl.resolve({
            title: found.title,
            image: found.image,
            poster: found.image,
            synopsis: found.synopsis,
            type: 'movie',
            rating: String(found.rating) + ' \u2022 ' + found.year,
            tags: [found.genre, String(found.year), 'Open Movie'],
            linkList: [{
              title: 'Watch Open Movie',
              quality: found.streams[0].quality,
              directLinks: [{ title: found.title, link: JSON.stringify(found.streams), type: 'movie' }]
            }]
          });
        }
        return archiveGetMeta(found.archiveId || found.id).then(function (meta) {
          meta.title = found.title;
          meta.synopsis = found.synopsis;
          meta.rating = String(found.rating) + ' \u2022 ' + found.year;
          meta.tags = [found.genre, String(found.year), 'Public Domain'];
          return meta;
        });
      }
      if (moduleName === 'stream' && fnName === 'getStream') {
        var parsed = safeJsonParse(args.link, null);
        if (Array.isArray(parsed)) return PromiseImpl.resolve(parsed);
        return PromiseImpl.resolve([]);
      }
    }

    if (value === 'archive-org') {
      if (moduleName === 'catalog') {
        return PromiseImpl.resolve({
          catalog: [
            { title: 'Most Popular Feature Films', filter: 'mediatype:movies AND collection:feature_films', hero: true },
            { title: 'Sci-Fi & Horror Classics', filter: 'mediatype:movies AND collection:SciFi_Horror' },
            { title: 'Film Noir', filter: 'mediatype:movies AND collection:Film_Noir' },
            { title: 'Comedy Films', filter: 'mediatype:movies AND collection:Comedy_Films' },
            { title: 'Silent Hall of Fame', filter: 'mediatype:movies AND collection:silent_films' },
            { title: 'Classic Cartoons', filter: 'mediatype:movies AND collection:animationandcartoons' }
          ],
          genres: [
            { title: 'Action', filter: 'mediatype:movies AND collection:feature_films AND subject:action' },
            { title: 'Drama', filter: 'mediatype:movies AND collection:feature_films AND subject:drama' },
            { title: 'Documentary', filter: 'mediatype:movies AND subject:documentary' },
            { title: 'Western', filter: 'mediatype:movies AND collection:feature_films AND subject:western' },
            { title: 'Mystery', filter: 'mediatype:movies AND collection:feature_films AND subject:mystery' }
          ]
        });
      }
      if (moduleName === 'posts' && fnName === 'getPosts') {
        return archiveSearch(args.filter || 'mediatype:movies AND collection:feature_films', args.page || 1, 18);
      }
      if (moduleName === 'posts' && fnName === 'getSearchPosts') {
        var sq = 'mediatype:movies AND title:(' + String(args.searchQuery || '').replace(/[^\w\s]/g, ' ') + ')';
        return archiveSearch(sq, args.page || 1, 18);
      }
      if (moduleName === 'meta' && fnName === 'getMeta') {
        return archiveGetMeta(args.link);
      }
      if (moduleName === 'stream' && fnName === 'getStream') {
        var sList = safeJsonParse(args.link, []);
        return PromiseImpl.resolve(Array.isArray(sList) ? sList : []);
      }
    }

    if (value === 'nasa-media') {
      if (moduleName === 'catalog') {
        return PromiseImpl.resolve({
          catalog: [
            { title: 'Artemis & Moon Missions', filter: 'artemis moon', hero: true },
            { title: 'James Webb Telescope', filter: 'james webb telescope' },
            { title: 'International Space Station', filter: 'ISS earth tour' },
            { title: 'Mars Rovers', filter: 'mars perseverance rover' },
            { title: 'Apollo History', filter: 'apollo 11' }
          ],
          genres: [
            { title: 'Launches', filter: 'rocket launch' },
            { title: 'Earth', filter: 'earth from space 4k' },
            { title: 'Solar System', filter: 'jupiter saturn planet' },
            { title: 'Nebula', filter: 'nebula galaxy hubble' }
          ]
        });
      }
      if (moduleName === 'posts' && fnName === 'getPosts') {
        return nasaSearch(args.filter || 'artemis moon', args.page || 1);
      }
      if (moduleName === 'posts' && fnName === 'getSearchPosts') {
        return nasaSearch(args.searchQuery || 'space', args.page || 1);
      }
      if (moduleName === 'meta' && fnName === 'getMeta') {
        return nasaGetMeta(args.link);
      }
      if (moduleName === 'stream' && fnName === 'getStream') {
        var ns = safeJsonParse(args.link, []);
        return PromiseImpl.resolve(Array.isArray(ns) ? ns : []);
      }
    }

    if (value === 'iptv-free') {
      if (moduleName === 'catalog') {
        return PromiseImpl.resolve({
          catalog: [
            { title: 'Movies', filter: 'movies', hero: true },
            { title: 'News', filter: 'news' },
            { title: 'Documentary', filter: 'documentary' },
            { title: 'Science', filter: 'science' },
            { title: 'Music', filter: 'music' },
            { title: 'Kids & Animation', filter: 'kids' },
            { title: 'Sports', filter: 'sports' }
          ],
          genres: [
            { title: 'Comedy', filter: 'comedy' },
            { title: 'Education', filter: 'education' },
            { title: 'Entertainment', filter: 'entertainment' },
            { title: 'Travel', filter: 'travel' },
            { title: 'General', filter: 'general' }
          ]
        });
      }
      if (moduleName === 'posts' && fnName === 'getPosts') {
        return loadIptvData().then(function (data) {
          var cat = String(args.filter || 'movies').toLowerCase();
          var list = data.byCategory[cat] || [];
          var page = args.page || 1;
          var start = (page - 1) * 20;
          return list.slice(start, start + 20).map(iptvToPost);
        });
      }
      if (moduleName === 'posts' && fnName === 'getSearchPosts') {
        return loadIptvData().then(function (data) {
          var q = String(args.searchQuery || '').toLowerCase();
          var out = [];
          for (var i = 0; i < data.channels.length && out.length < 30; i++) {
            var ch = data.channels[i];
            if (strContains(ch.title.toLowerCase(), q) || strContains(ch.country.toLowerCase(), q)) {
              out.push(iptvToPost(ch));
            }
          }
          return out;
        });
      }
      if (moduleName === 'meta' && fnName === 'getMeta') {
        var chInfo = safeJsonParse(args.link, {});
        var stObj = [{
          server: 'Live HLS (' + (chInfo.quality || 'HD') + ')',
          link: chInfo.url,
          type: 'm3u8',
          quality: chInfo.quality || 'HD',
          headers: chInfo.headers || {}
        }];
        return PromiseImpl.resolve({
          title: chInfo.title || 'Live Channel',
          image: '',
          synopsis: 'Free public live TV broadcast.' + (chInfo.country ? ' Country: ' + chInfo.country + '.' : ''),
          type: 'movie',
          tags: ['LIVE TV'].concat(chInfo.categories || []),
          linkList: [{
            title: 'Watch Live Stream',
            quality: chInfo.quality || 'HD',
            directLinks: [{ title: chInfo.title || 'Live', link: JSON.stringify(stObj), type: 'movie' }]
          }]
        });
      }
      if (moduleName === 'stream' && fnName === 'getStream') {
        var sl = safeJsonParse(args.link, []);
        return PromiseImpl.resolve(Array.isArray(sl) ? sl : []);
      }
    }

    return PromiseImpl.reject(new Error('Unknown built-in provider call: ' + value + '/' + moduleName + '.' + fnName));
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
        nodeVersion: process.version,
        port: activePort,
        persistentStorage: Boolean(storeFilePath),
        builtinProviders: BUILTIN_PROVIDERS.length,
        customProviders: customCount
      });
    }

    // Stream Format Sniffer (detects real HLS/MP4/MKV/WebM/DASH even without extension)
    if (pathname === '/probe') {
      var probeUrl = query.url;
      if (!probeUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var probeHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      var pReqHdr = cloneHeaders(probeHeaders);
      pReqHdr['Range'] = 'bytes=0-1023';
      httpRequest({
        url: probeUrl,
        method: 'GET',
        headers: pReqHdr,
        rawStream: true,
        timeout: 10000
      }, function (err, up) {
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
          var headText = Buffer.concat(chunks).toString('utf8');
          var fmt = 'unknown';
          if (strContains(headText, '#EXTM3U') || strContains(ct, 'mpegurl') || /\.m3u8(\?|$)/i.test(finalUrl)) fmt = 'hls';
          else if (strContains(ct, 'dash+xml') || /\.mpd(\?|$)/i.test(finalUrl)) fmt = 'dash';
          else if (strContains(ct, 'matroska') || /\.mkv(\?|$)/i.test(finalUrl)) fmt = 'mkv';
          else if (strContains(ct, 'webm') || /\.webm(\?|$)/i.test(finalUrl)) fmt = 'webm';
          else if (strContains(ct, 'mp4') || /\.(mp4|m4v)(\?|$)/i.test(finalUrl)) fmt = 'mp4';
          else if (strContains(ct, 'video/')) fmt = 'video';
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

    // Generic CORS/Header Proxy (supports Range streaming for video!)
    if (pathname === '/proxy') {
      var targetUrl = query.url;
      if (!targetUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var customHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      var reqHeaders = cloneHeaders(customHeaders);
      if (req.headers.range) reqHeaders['Range'] = req.headers.range;
      httpRequest({
        url: targetUrl,
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: reqHeaders,
        rawStream: true,
        timeout: 30000
      }, function (err, up) {
        if (err) return sendJson(res, 502, { error: err.message });
        res.statusCode = up.status || 200;
        var passHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'content-encoding'];
        for (var i = 0; i < passHeaders.length; i++) {
          var hk = passHeaders[i];
          if (up.headers[hk]) res.setHeader(hk, up.headers[hk]);
        }
        if (!res.getHeader('accept-ranges') && (up.status === 200 || up.status === 206)) {
          res.setHeader('accept-ranges', 'bytes');
        }
        up.stream.pipe(res);
      });
      return;
    }

    // HLS .m3u8 Proxy & Playlist Rewriter
    if (pathname === '/hls') {
      var hlsUrl = query.url;
      if (!hlsUrl) return sendJson(res, 400, { error: 'Missing url parameter' });
      var hlsHeaders = query.headers ? safeJsonParse(query.headers, {}) : {};
      httpRequest({
        url: hlsUrl,
        headers: hlsHeaders,
        timeout: 15000
      }, function (err, up) {
        if (err) return sendJson(res, 502, { error: err.message });
        var body = up.text || '';
        if (strContains(body, '#EXTM3U')) {
          var rewritten = rewriteHlsPlaylist(body, up.url || hlsUrl, hlsHeaders, hostHeader);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.end(rewritten);
        } else {
          res.statusCode = up.status || 200;
          res.setHeader('Content-Type', up.headers['content-type'] || 'application/octet-stream');
          res.end(up.buffer);
        }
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
        var manifestUrl = src.manifestUrl || (src.url.replace(/\/+$/, '') + '/manifest.json');
        httpPromise({ url: manifestUrl, headers: COMMON_HEADERS, timeout: 15000 }).then(function (up) {
          if (up.status < 200 || up.status >= 300) {
            throw new Error('Failed to fetch manifest (HTTP ' + up.status + ') from ' + manifestUrl);
          }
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
        var baseUrl = src.url.replace(/\/+$/, '');
        var folderUrl = prov.path
          ? (baseUrl + '/' + String(prov.path).split('/').filter(Boolean).join('/'))
          : (baseUrl + '/dist/' + prov.value);
        var files = ['catalog', 'posts', 'meta', 'stream', 'episodes', 'settings'];
        var modules = {};
        var jobs = files.map(function (name) {
          var fUrl = folderUrl + '/' + name + '.js?t=' + Date.now();
          return httpPromise({ url: fUrl, headers: COMMON_HEADERS, timeout: 15000 }).then(function (up) {
            if (up.status >= 200 && up.status < 300 && up.text && up.text.trim()) {
              modules[name] = up.text;
            }
          }).catch(function () {});
        });
        PromiseImpl.all(jobs).then(function () {
          if (!modules.catalog && !modules.posts) {
            return sendJson(res, 502, { error: 'No valid JS modules found at ' + folderUrl });
          }
          var key = (src.author || 'custom') + '::' + prov.value;
          storeData.providers[key] = {
            author: src.author || 'custom',
            value: prov.value,
            display_name: prov.display_name || prov.value,
            version: prov.version || '1.0',
            type: prov.type || 'global',
            icon: prov.icon || '',
            disabled: false,
            sourceUrl: src.url,
            modules: modules,
            installedAt: Date.now()
          };
          scheduleSaveStore();
          sendJson(res, 200, { ok: true, key: key, modules: Object.keys(modules) });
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
          execPromise = executeExternalProviderModule(rec, moduleName, fnName, args);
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

  startServer(0);
})();
