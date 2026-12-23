/*
 * Standalone Tizen (.wgt) bootstrap shim injected before Monu UI boots.
 * - Registers Samsung TV remote control keys safely
 * - Launches the bundled MonuService background Node.js service
 */
(function () {
  'use strict';

  var KEYS = [
    'MediaPlayPause',
    'MediaPlay',
    'MediaPause',
    'MediaStop',
    'MediaRewind',
    'MediaFastForward',
    'ColorF0Red',
    'ColorF1Green',
    'ColorF2Yellow',
    'ColorF3Blue'
  ];

  function registerKeys() {
    try {
      if (window.tizen && tizen.tvinputdevice && tizen.tvinputdevice.registerKey) {
        for (var i = 0; i < KEYS.length; i++) {
          try {
            tizen.tvinputdevice.registerKey(KEYS[i]);
          } catch (ke) {}
        }
      }
    } catch (e) {}
  }

  function launchMonuService() {
    try {
      if (window.tizen && tizen.application && tizen.application.launchAppControl) {
        var pkgId = 'MonuTvApp0';
        try {
          pkgId = tizen.application.getAppInfo().packageId || 'MonuTvApp0';
        } catch (e) {}
        var svcId = pkgId + '.MonuService';
        var ctrl = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service');
        tizen.application.launchAppControl(
          ctrl,
          svcId,
          function () { console.log('[MonuBoot] Service launched:', svcId); },
          function (err) {
            console.log('[MonuBoot] launchAppControl fallback, trying launch():', err && err.message);
            try {
              tizen.application.launch(svcId, function () {}, function () {});
            } catch (e2) {}
          }
        );
      }
    } catch (e) {}
  }

  registerKeys();
  launchMonuService();
})();
