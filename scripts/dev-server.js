/* Local preview server: starts Vega TV TizenBrew service + serves app/index.html */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');

// Start the actual TizenBrew background service
require(path.join(__dirname, '..', 'service', 'service.js'));

var APP_HTML = path.join(__dirname, '..', 'app', 'index.html');
var PORT = 3000;

var server = http.createServer(function (req, res) {
  if (req.url === '/' || req.url.indexOf('/index.html') === 0 || req.url.indexOf('/app/') === 0) {
    fs.readFile(APP_HTML, 'utf8', function (err, html) {
      if (err) {
        res.statusCode = 500;
        return res.end('Failed to read app/index.html: ' + err.message);
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(html);
    });
    return;
  }
  res.statusCode = 404;
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', function () {
  console.log('[DevServer] Vega TV UI ready at http://127.0.0.1:' + PORT);
  console.log('[DevServer] Press Ctrl+C to stop.');
});
