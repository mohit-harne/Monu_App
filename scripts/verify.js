/* End-to-end verification script for Vega TV TizenBrew module */
'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var http = require('http');
var vm = require('vm');

var ROOT = path.join(__dirname, '..');

function getJson(url) {
  return new Promise(function (resolve, reject) {
    http.get(url, function (res) {
      var body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () {
        try {
          resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(body), raw: body });
        } catch (e) {
          resolve({ status: res.statusCode, headers: res.headers, data: null, raw: body });
        }
      });
    }).on('error', reject);
  });
}

function postJson(url, payload) {
  return new Promise(function (resolve, reject) {
    var raw = JSON.stringify(payload);
    var parsed = new URL(url);
    var req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) }
    }, function (res) {
      var body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (e) { resolve({ status: res.statusCode, data: null, raw: body }); }
      });
    });
    req.on('error', reject);
    req.write(raw);
    req.end();
  });
}

function checkNoModernSyntax(filePath, label) {
  var code = fs.readFileSync(filePath, 'utf8');
  var scriptOnly = label === 'app'
    ? (code.match(/<script>([\s\S]*?)<\/script>/) || [])[1] || ''
    : code;
  // Verify valid JS syntax
  new vm.Script(scriptOnly, { filename: filePath });
  // Check common ES6+ syntax incompatible with Tizen 3 / Node 4.4.3 / Chrome 47
  var checks = [
    ['const/let declaration', /(?:^|[\s;{(])(?:const|let)\s+[a-zA-Z_$]/m],
    ['async function', /\basync\s+function\b|\basync\s*\(/],
    ['arrow function', /=>/],
    ['template literal', /`[^`]*`/],
    ['optional chaining', /\?\.[a-zA-Z_$]/],
    ['nullish coalescing', /\?\?/]
  ];
  var warnings = [];
  checks.forEach(function (pair) {
    // Strip single-line and multi-line comments and string literals roughly for check
    var stripped = scriptOnly
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    if (pair[1].test(stripped)) {
      warnings.push(pair[0]);
    }
  });
  console.log('[ES5 Check]', label, warnings.length === 0 ? 'PASS (strict ES5!)' : 'FOUND: ' + warnings.join(', '));
  return warnings.length === 0;
}

(async function () {
  console.log('=== 1. TizenBrew package.json validation ===');
  var pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.packageType, 'app', 'packageType must be "app"');
  assert.ok(pkg.appName, 'appName required');
  assert.ok(fs.existsSync(path.join(ROOT, pkg.appPath)), 'appPath file missing: ' + pkg.appPath);
  assert.ok(fs.existsSync(path.join(ROOT, pkg.serviceFile)), 'serviceFile missing: ' + pkg.serviceFile);
  assert.strictEqual(pkg.evaluateScriptOnDocumentStart, false, 'evaluateScriptOnDocumentStart must be false so TizenBrew navigates to appPath');
  assert.ok(Array.isArray(pkg.keys) && pkg.keys.length > 0, 'keys array expected');
  console.log('PASS: package.json valid for TizenBrew (' + pkg.appName + ' v' + pkg.version + ')');

  console.log('\n=== 2. ES5 Compatibility checks ===');
  var svcEs5 = checkNoModernSyntax(path.join(ROOT, pkg.serviceFile), 'service');
  var appEs5 = checkNoModernSyntax(path.join(ROOT, pkg.appPath), 'app');
  assert.ok(svcEs5, 'service.js must be strict ES5');
  assert.ok(appEs5, 'app/index.html script must be strict ES5');

  console.log('\n=== 3. Booting service inside TizenBrew-style vm.createContext ===');
  var svcCode = fs.readFileSync(path.join(ROOT, pkg.serviceFile), 'utf8');
  var testPort = 8787;
  var origConsoleLog = console.log;
  var sandbox = {
    require: require,
    module: { exports: {} },
    console: {
      log: function () {
        var msg = Array.prototype.slice.call(arguments).join(' ');
        var pm = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(msg);
        if (pm) testPort = parseInt(pm[1], 10);
        origConsoleLog.apply(console, arguments);
      },
      error: console.error,
      warn: console.warn
    },
    process: process,
    Buffer: Buffer,
    Promise: Promise,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
    global: {}
  };
  vm.runInContext(svcCode, vm.createContext(sandbox), { filename: 'service.js' });
  await new Promise(function (r) { setTimeout(r, 800); });
  var BASE = 'http://127.0.0.1:' + testPort;

  console.log('\n=== 4. Testing /health & /api/provider/list on ' + BASE + ' ===');
  var health = await getJson(BASE + '/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.data.ok, true);
  console.log('PASS /health:', JSON.stringify(health.data));

  var list = await getJson(BASE + '/api/provider/list');
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.data.builtin.length, 4);
  console.log('PASS /api/provider/list:', list.data.builtin.map(function (p) { return p.value; }).join(', '));

  console.log('\n=== 5. Testing ALL 4 built-in providers live ===');
  // 5a. Open Cinema
  var ocCat = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'open-cinema', module: 'catalog' });
  assert.ok(ocCat.data.ok && ocCat.data.result.catalog.length > 0, 'open-cinema catalog failed');
  var ocPosts = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'open-cinema', module: 'posts', fn: 'getPosts', args: { filter: 'all', page: 1 } });
  assert.ok(ocPosts.data.ok && ocPosts.data.result.length >= 10, 'open-cinema posts failed');
  var ocMeta = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'open-cinema', module: 'meta', fn: 'getMeta', args: { link: ocPosts.data.result[0].link } });
  assert.ok(ocMeta.data.ok && ocMeta.data.result.linkList.length > 0, 'open-cinema meta failed');
  var ocStream = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'open-cinema', module: 'stream', fn: 'getStream', args: { link: ocMeta.data.result.linkList[0].directLinks[0].link, type: 'movie' } });
  assert.ok(ocStream.data.ok && ocStream.data.result.length > 0, 'open-cinema stream failed');
  console.log('PASS open-cinema:', ocPosts.data.result.length, 'movies | first stream:', ocStream.data.result[0].link);

  // 5b. Internet Archive
  var iaPosts = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'archive-org', module: 'posts', fn: 'getPosts', args: { filter: 'mediatype:movies AND collection:feature_films', page: 1 } });
  assert.ok(iaPosts.data.ok && iaPosts.data.result.length > 0, 'archive-org posts failed: ' + JSON.stringify(iaPosts.data));
  console.log('PASS archive-org:', iaPosts.data.result.length, 'live movies | sample:', iaPosts.data.result[0].title);

  // 5c. NASA Media
  var nasaPosts = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'nasa-media', module: 'posts', fn: 'getPosts', args: { filter: 'apollo 11', page: 1 } });
  assert.ok(nasaPosts.data.ok && nasaPosts.data.result.length > 0, 'nasa-media posts failed');
  var nasaMeta = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'nasa-media', module: 'meta', fn: 'getMeta', args: { link: nasaPosts.data.result[0].link } });
  assert.ok(nasaMeta.data.ok && nasaMeta.data.result.linkList.length > 0, 'nasa-media meta failed');
  console.log('PASS nasa-media:', nasaPosts.data.result.length, 'videos | sample:', nasaMeta.data.result.title);

  // 5d. Free Live TV (iptv-org)
  var tvPosts = await postJson(BASE + '/api/provider/call', { author: 'vega-builtin', value: 'iptv-free', module: 'posts', fn: 'getPosts', args: { filter: 'news', page: 1 } });
  assert.ok(tvPosts.data.ok && tvPosts.data.result.length > 0, 'iptv-free posts failed');
  console.log('PASS iptv-free:', tvPosts.data.result.length, 'live news channels | sample:', tvPosts.data.result[0].title);

  console.log('\n=== 6. Testing HLS Proxy & Rewriter ===');
  var hls = await getJson(BASE + '/hls?url=' + encodeURIComponent('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'));
  assert.strictEqual(hls.status, 200);
  assert.ok(hls.raw.indexOf('#EXTM3U') !== -1, 'HLS playlist missing #EXTM3U');
  assert.ok(hls.raw.indexOf(BASE + '/hls?url=') !== -1, 'HLS variant URLs were not rewritten!');
  console.log('PASS /hls rewriter: status 200, variant URLs rewritten to local proxy');

  var probeHls = await getJson(BASE + '/probe?url=' + encodeURIComponent('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'));
  assert.strictEqual(probeHls.status, 200);
  assert.ok(probeHls.data && probeHls.data.format === 'hls', 'Expected /probe to detect hls, got: ' + JSON.stringify(probeHls.data));
  console.log('PASS /probe format sniffer:', JSON.stringify(probeHls.data));

  console.log('\n=== 7. Testing Range Proxy, SRT->VTT & External Vega Provider Sandbox ===');
  var rangeRes = await new Promise(function (resolve, reject) {
    var mp4Url = 'https://images-assets.nasa.gov/video/KSC-19850101-MH-NAS01-0001-Apollo_11_Buzz_Aldrin_Experts-B_2141/KSC-19850101-MH-NAS01-0001-Apollo_11_Buzz_Aldrin_Experts-B_2141~orig.mp4';
    var r = http.request({
      hostname: '127.0.0.1', port: testPort,
      path: '/proxy?url=' + encodeURIComponent(mp4Url),
      headers: { Range: 'bytes=0-1023' }
    }, function (res) {
      var len = 0;
      res.on('data', function (c) { len += c.length; });
      res.on('end', function () { resolve({ status: res.statusCode, len: len }); });
    });
    r.on('error', reject);
    r.end();
  });
  assert.strictEqual(rangeRes.status, 206, 'Expected 206 Partial Content');
  assert.strictEqual(rangeRes.len, 1024, 'Expected 1024 bytes');
  console.log('PASS /proxy Range 206:', JSON.stringify(rangeRes));

  var mockSrv = http.createServer(function (q, s) {
    if (q.url.indexOf('/test.srt') === 0) {
      s.setHeader('Content-Type', 'text/plain');
      s.end('1\r\n00:00:01,000 --> 00:00:03,500\r\nHello Vega TV!\r\n');
    } else if (q.url.indexOf('/manifest.json') === 0) {
      s.setHeader('Content-Type', 'application/json');
      s.end(JSON.stringify([{ display_name: 'Mock Vega', value: 'mock', version: '1.0', type: 'global' }]));
    } else if (q.url.indexOf('/dist/mock/catalog.js') === 0) {
      s.end('exports.catalog = [{ title: "Featured", filter: "home" }]; exports.genres = [];');
    } else if (q.url.indexOf('/dist/mock/posts.js') === 0) {
      s.end(
        'exports.getPosts = function(args) {' +
        ' var $ = args.providerContext.cheerio.load("<div class=item><span class=junk>BAD</span><a href=/m/1 data-id=42>Demo Movie</a><p class=extra><span>sub</span></p></div>");' +
        ' $(".item .junk").remove();' +
        ' var cloned = $(".item").clone(); cloned.find("p").remove();' +
        ' var clean = cloned.text().trim();' +
        ' var linkEl = $(".item a").get(0);' +
        ' var hrefOk = linkEl.attribs.href === "/m/1" && linkEl.name === "a";' +
        ' var tagProp = $(".item a").prop("tagName") === "A";' +
        ' var hasPseudo = $("div:has(a)").length === 1;' +
        ' var contentsCount = $(".item").contents().length >= 2;' +
        ' $(".item a").addClass("hl").removeAttr("data-id");' +
        ' var classOk = $(".item a").hasClass("hl") && $(".item a").attr("data-id") === undefined;' +
        ' $(".item").append("<em class=added>!</em>");' +
        ' var appended = $(".item em.added").text() === "!";' +
        ' $(".item em.added").replaceWith("<i>?</i>");' +
        ' var replaced = $(".item i").text() === "?";' +
        ' var okAll = clean === "Demo Movie" && hrefOk && tagProp && hasPseudo && contentsCount && classOk && appended && replaced;' +
        ' if (!okAll) throw new Error("Cheerio regression failed: " + JSON.stringify({clean:clean,hrefOk:hrefOk,tagProp:tagProp,hasPseudo:hasPseudo,contentsCount:contentsCount,classOk:classOk,appended:appended,replaced:replaced}));' +
        ' return args.providerContext.Crypto.digestStringAsync("SHA-256", clean).then(function(h) {' +
        '  return args.providerContext.kvStore.set("last", clean).then(function() {' +
        '   return [{ title: clean, link: h.slice(0,8), image: "" }];' +
        '  });' +
        ' });' +
        '};'
      );
    } else {
      s.statusCode = 404; s.end();
    }
  });
  await new Promise(function (r) { mockSrv.listen(18992, '127.0.0.1', r); });

  var subRes = await getJson(BASE + '/sub?url=' + encodeURIComponent('http://127.0.0.1:18992/test.srt'));
  assert.strictEqual(subRes.status, 200);
  assert.ok(subRes.headers['content-type'].indexOf('text/vtt') !== -1);
  assert.ok(subRes.raw.indexOf('WEBVTT') !== -1 && subRes.raw.indexOf('00:00:01.000 --> 00:00:03.500') !== -1);
  console.log('PASS /sub SRT->VTT conversion');

  var mf = await postJson(BASE + '/api/provider/fetch-manifest', { source: 'http://127.0.0.1:18992/manifest.json' });
  assert.ok(mf.data.ok && mf.data.providers.length === 1);
  var inst = await postJson(BASE + '/api/provider/install', { source: mf.data.source, provider: mf.data.providers[0] });
  assert.ok(inst.data.ok && inst.data.modules.indexOf('posts') !== -1);
  var callRes = await postJson(BASE + '/api/provider/call', { author: mf.data.source.author, value: 'mock', module: 'posts', fn: 'getPosts', args: { filter: 'home', page: 1 } });
  assert.ok(callRes.data.ok && callRes.data.result[0].title === 'Demo Movie' && callRes.data.result[0].link.length === 8, 'Provider call failed: ' + JSON.stringify(callRes.data));
  await postJson(BASE + '/api/provider/remove', { author: mf.data.source.author, value: 'mock' });
  mockSrv.close();
  console.log('PASS external Vega provider lifecycle + full cheerio DOM regression:', JSON.stringify(callRes.data.result));

  console.log('\n=== ALL VERIFICATION CHECKS PASSED! ===');
  process.exit(0);
})().catch(function (err) {
  console.error('VERIFY FAILED:', err);
  process.exit(1);
});
