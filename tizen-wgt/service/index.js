/*
 * Tizen Web Service entry point for standalone Monu (.wgt)
 * Exports standard Tizen lifecycle hooks (onStart / onRequest / onExit)
 * and boots the shared ES5 Monu backend service (service.js).
 */
'use strict';

module.exports.onStart = function () {
  console.log('[MonuService] onStart called');
  try {
    require('./service.js');
  } catch (err) {
    console.error('[MonuService] Failed to start service.js:', err && err.message ? err.message : String(err));
  }
};

module.exports.onRequest = function () {
  console.log('[MonuService] onRequest called');
  try {
    var reqAppControl = tizen.application.getCurrentApplication().getRequestedAppControl();
    if (reqAppControl) {
      reqAppControl.replyResult([]);
    }
  } catch (err) {}
};

module.exports.onExit = function () {
  console.log('[MonuService] onExit called');
};
