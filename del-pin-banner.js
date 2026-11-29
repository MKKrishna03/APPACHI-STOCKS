/* Owner only — Purchase Pro delete PINs waiting for staff. Shows a banner at the top
   with the PIN, who asked and what they want to delete. Checks every 15 s while open.
   Staff get 403 on the first check and the script stops. */
(function () {
  'use strict';
  var URL_ = '/purchase-pro/api/delete-otp/active', timer = null, box = null, stopped = false, hidden = {};

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function draw(list) {
    list = list.filter(function (o) { return !hidden[o.id]; });
    if (!list.length) { if (box) { box.remove(); box = null; } return; }
    if (!box) {
      box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top,0px));z-index:9995;display:flex;flex-direction:column;gap:6px;font-family:Inter,system-ui,sans-serif';
      document.body.appendChild(box);
      box.addEventListener('click', function (e) { var b = e.target.closest('[data-x]'); if (b) { hidden[b.getAttribute('data-x')] = 1; check(); } });
    }
    box.innerHTML = list.map(function (o) {
      var mins = Math.max(0, Math.ceil((new Date(o.expires_at) - Date.now()) / 60000));
      return '<div style="display:flex;align-items:center;gap:12px;background:#7a1f1f;color:#fff;border-radius:12px;padding:10px 12px;box-shadow:0 6px 20px rgba(0,0,0,.3)">' +
        '<div style="font:800 26px/1 ui-monospace,Menlo,monospace;letter-spacing:.12em">' + esc(o.code) + '</div>' +
        '<div style="flex:1;min-width:0;font-size:13px;line-height:1.3"><b>Delete PIN</b> · ' + esc(o.user_name) + '<br><span style="opacity:.85">' + esc(o.what) + ' · ' + mins + ' min left</span></div>' +
        '<button data-x="' + o.id + '" type="button" aria-label="Hide" style="background:none;border:0;color:#fff;font-size:22px;cursor:pointer;padding:4px 6px">×</button></div>';
    }).join('');
  }

  function check() {
    if (stopped || document.hidden) return;
    fetch(URL_, { credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401 || r.status === 403 || r.status === 404) { stopped = true; clearInterval(timer); return null; }
      return r.ok ? r.json() : null;
    }).then(function (d) { if (d && d.list) draw(d.list); }).catch(function () {});
  }

  function start() { check(); timer = setInterval(check, 15000); }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
