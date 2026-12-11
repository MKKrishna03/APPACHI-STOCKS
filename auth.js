// auth.js — shared auth check, user info display, PIN/Leave modals

// ── Sign out ───────────────────────────────────────────────────────────────────
// Push subscriptions live in their own table keyed by emp_alias/endpoint and are
// independent of the session, so destroying the session alone leaves the device
// still subscribed — unsubscribe first so signed-out devices stop getting pushes.
window.signOut = async function () {
  try {
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) {
        await fetch('/api/push/unsubscribe', {
          method:  'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
    }
  } catch (e) { console.warn('[Auth] Push unsubscribe on sign-out failed:', e.message); }
  await fetch('/api/logout', { method: 'POST' });
  location.replace('/login.html');
};

// ── Settings modal ────────────────────────────────────────────────────────────
function showSettingsModal() {
  let o = document.getElementById('_settingsOverlay');
  if (!o) _buildSettingsModal();
  o = document.getElementById('_settingsOverlay');
  const mob = window.innerWidth <= 1024 || ('ontouchstart' in window);
  o.style.cssText = mob
    ? 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.82);z-index:9999;align-items:flex-end;justify-content:center'
    : 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:9999;align-items:center;justify-content:center;padding:20px';
}

function closeSettingsModal() {
  const o = document.getElementById('_settingsOverlay');
  if (o) o.style.display = 'none';
}

function _buildSettingsModal() {
  const mob = window.innerWidth <= 1024 || ('ontouchstart' in window);
  const fs  = b => (mob ? Math.round(b * 1.15) : b) + 'px';
  const pad = mob ? '15px' : '12px';
  const panelStyle = mob
    ? 'background:#131922;border:1px solid #222d3d;border-radius:22px 22px 0 0;padding:28px 24px 36px;width:100%;max-height:85dvh;overflow-y:auto;box-shadow:0 -8px 40px rgba(0,0,0,0.7)'
    : 'background:#131922;border:1px solid #222d3d;border-radius:16px;padding:32px;width:100%;max-width:400px;box-shadow:0 24px 64px rgba(0,0,0,0.6)';

  const o = document.createElement('div');
  o.id = '_settingsOverlay';
  o.onclick = e => { if (e.target === o) closeSettingsModal(); };
  o.innerHTML = `
    <div style="${panelStyle}">
      <h3 style="font-family:'Fraunces',Georgia,serif;font-size:${fs(20)};color:#e6edf3;margin:0 0 24px;display:flex;align-items:center;gap:10px">
        ⚙ Settings
      </h3>

      <!-- Change PIN -->
      <button onclick="closeSettingsModal();showChangePinModal()"
        style="width:100%;text-align:left;padding:${pad} 0;background:transparent;border:none;border-bottom:1px solid #222d3d;color:#e6edf3;font-size:${fs(15)};font-weight:600;cursor:pointer;font-family:inherit;display:flex;align-items:center;gap:10px">
        🔑 Change PIN
      </button>

      <!-- Sign Out -->
      <button onclick="signOut()"
        style="width:100%;text-align:left;padding:${pad} 0;background:transparent;border:none;border-bottom:1px solid #222d3d;color:#ff5d5d;font-size:${fs(15)};font-weight:600;cursor:pointer;font-family:inherit;display:flex;align-items:center;gap:10px">
        🚪 Sign Out
      </button>

      <button onclick="closeSettingsModal()"
        style="margin-top:20px;width:100%;padding:${pad};background:transparent;border:1px solid #222d3d;border-radius:8px;color:#8b98a8;cursor:pointer;font-family:inherit;font-size:${fs(14)}">
        Close
      </button>
    </div>`;
  document.body.appendChild(o);
}

// ── No internet ───────────────────────────────────────────────────────────────
// A failed network call is NOT "signed out" — stay on this page, show a notice,
// and reload by itself when the internet comes back (no trip to the login page).
window.ajOffline = window.ajOffline || function () {
  const draw = () => {
    if (document.getElementById('_ajOffline')) return;
    const d = document.createElement('div');
    d.id = '_ajOffline';
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483600;background:#0b0f15;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px;text-align:center;font-family:Inter,system-ui,sans-serif;color:#e8eaed';
    d.innerHTML = '<div style="font-size:42px">&#128246;</div><div style="font:700 19px Inter,system-ui,sans-serif">No internet</div>'
      + '<div style="color:#9aa4b2;font-size:14px">The page will open by itself when the internet is back.</div>'
      + '<button type="button" style="height:44px;padding:0 22px;border-radius:12px;border:0;background:#d4af37;color:#1a1405;font:800 15px Inter,system-ui,sans-serif">Try again</button>';
    d.querySelector('button').onclick = () => location.reload();
    document.body.appendChild(d);
  };
  if (document.body) draw(); else document.addEventListener('DOMContentLoaded', draw);
  window.addEventListener('online', () => location.reload(), { once: true });
};

// ── Last time the app was in use: stamped whenever a page is hidden or left.
//    Home's cobweb (cobweb.js) shows when someone comes back after 2+ days. ──
(function () {
  const stamp = () => { try { localStorage.setItem('aj_last_active', String(Date.now())); } catch {} };
  document.addEventListener('visibilitychange', () => { if (document.hidden) stamp(); });
  window.addEventListener('pagehide', stamp);
})();

// ── Page errors → server log (once per error per page view), to find and fix crashes ──
(function () {
  if (window._ajErrHook) return; window._ajErrHook = true;
  const sent = new Set();
  const report = (msg, src, line) => {
    const k = msg + '|' + src + '|' + line;
    if (!msg || sent.has(k) || sent.size > 20) return;
    if (/Failed to fetch|NetworkError|Load failed|Script error\.?$/i.test(String(msg))) return; // no-internet noise
    sent.add(k);
    try {
      const body = JSON.stringify({ msg: String(msg).slice(0, 300), src: String(src || '').slice(0, 200), line, page: location.pathname, app: !!window.Capacitor?.isNativePlatform?.() });
      if (navigator.sendBeacon) navigator.sendBeacon('/api/client-error', new Blob([body], { type: 'application/json' }));
      else fetch('/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    } catch {}
  };
  window.addEventListener('error', e => { if (e.message) report(e.message, e.filename, e.lineno); });
  window.addEventListener('unhandledrejection', e => {
    const r = e.reason, m = r && (r.message || String(r));
    // The page fade between screens got cut short (a second tap or a redirect mid-fade).
    // The new page still opens fine — only the 0.16s fade is skipped — so it's not an error.
    if (/transition was (aborted|skipped)|view transition/i.test(String(m))) { e.preventDefault(); return; }
    report(m, r && r.stack ? String(r.stack).split('\n')[1] : '', 0);
  });
})();

// Tells app-native.js the check is finished, so the app's splash can go (no page flash)
function _authDone() {
  if (window._ajAuthDone) return;
  window._ajAuthDone = true;
  try { window.dispatchEvent(new Event('aj-auth-done')); } catch {}
};

// ── Main auth check ───────────────────────────────────────────────────────────
(async () => {
  const path = window.location.pathname;

  let me;
  try {
    const r = await fetch('/api/me');
    if (!r.ok) { window.location.replace('/login.html'); return; }
    me = await r.json();
  } catch { _authDone(); window.ajOffline(); return; }

  const role = me.role || 'STAFF';
  const isDashboard = path === '/' || path.endsWith('/dashboard.html');
  const isNative = !!window.Capacitor?.isNativePlatform?.();

  // ── Page access control ───────────────────────────────────────────────────────
  // OWNER: every page. Everyone else: only the pages the owner ticked for them
  // on the Home page (me.pages). A newly signed-up staff member has none and
  // sees a "waiting for access" screen until the owner ticks something.
  // The pages below stay owner-only whatever is ticked.
  const pages = Array.isArray(me.pages) ? me.pages : [];
  const can = (k) => role === 'OWNER' || pages.includes(k);
  const OWNER_PAGES = ['/billing.html', '/employees.html', '/stocks.html', '/auto-assign.html', '/sql-editor.html', '/insights.html', '/nebula.html', '/entry.html', '/notice.html', '/errors.html', '/staff-live.html', '/money.html'];
  const PAGE_KEY = [
    [/^\/$|\/dashboard\.html$/, 'stocks'],
    [/\/leaves\.html$/, 'leaves'],
    [/\/stock-entry\.html$/, 'stock_entry'],
    [/\/(reorder|alpha|stock-check)\.html$/, 'reorder'],
    [/\/(restock(-setup)?|slow-stock)\.html$/, 'restock'],
  ];

  function blockScreen(title, body) {
    _authDone();
    const draw = () => {
      document.body.innerHTML = `
        <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0b0f15;font-family:Inter,system-ui,sans-serif">
          <div style="max-width:420px;width:100%;text-align:center;background:#131922;border:1px solid #2a3340;border-radius:16px;padding:32px 24px;color:#e8eaed">
            <div style="font-size:40px;margin-bottom:10px">&#128274;</div>
            <div style="font:700 20px Inter,system-ui,sans-serif;margin-bottom:8px">${title}</div>
            <div style="color:#9aa4b2;font-size:14px;line-height:1.5;margin-bottom:22px">${body}</div>
            <div style="color:#d4af37;font-weight:600;font-size:13px;margin-bottom:18px">${me.name || ''} &middot; ID ${me.id}</div>
            <button onclick="location.reload()" style="height:40px;padding:0 18px;border-radius:10px;border:1px solid #d4af37;background:#d4af37;color:#1a1405;font:700 14px Inter,system-ui,sans-serif;cursor:pointer;margin:0 4px">Check again</button>
            <button onclick="signOut()" style="height:40px;padding:0 18px;border-radius:10px;border:1px solid #2a3340;background:transparent;color:#e8eaed;font:600 14px Inter,system-ui,sans-serif;cursor:pointer;margin:0 4px">Sign out</button>
          </div>
        </div>`;
    };
    if (document.body) draw(); else document.addEventListener('DOMContentLoaded', draw);
  }

  if (role !== 'OWNER' && (me.waiting || !pages.length)) {
    blockScreen('Waiting for access', 'Your account is ready. The owner has to give you access to pages before you can use them.');
    return;
  }
  const isOwnerPage = OWNER_PAGES.some(p => path.endsWith(p));
  const hit = PAGE_KEY.find(([re]) => re.test(path));
  if ((isOwnerPage && role !== 'OWNER') || (hit && !can(hit[1]))) {
    // Desktop: back to Home (shows only their pages). App: no Home, so explain here.
    if (!isNative) { window.location.replace('/home.html'); return; }
    blockScreen('No access to this page', 'Ask the owner to give you access to this page.');
    return;
  }

  // App opened straight on Stocks: everyone sees Home first (once per app run), with only their own tiles
  if (isNative && isDashboard) {
    let seen = false; try { seen = !!sessionStorage.getItem('aj_home_seen'); } catch {}
    if (!seen) { window.location.replace('/home.html'); return; }
  }

  window._authUser = me;
  _authDone();

  // Native app only: Android WebView's default long-press on plain text shows its
  // own text-selection handles + share/copy popup, which looks broken since none
  // of this UI text is meant to be selected. Disabling selection removes it, while
  // real inputs/textareas keep normal select/copy behavior.
  if (isNative) {
    const style = document.createElement('style');
    style.textContent = `
      body, body * { -webkit-user-select:none; user-select:none; -webkit-touch-callout:none; }
      input, textarea, [contenteditable="true"] { -webkit-user-select:text; user-select:text; -webkit-touch-callout:default; }
    `;
    document.head.appendChild(style);
  }

  // ── Show nav elements for the pages this person can open ──────────────────────
  // .owner-only        → OWNER
  // .computer-up       → Leaves ticked (the Leaves admin page)
  // .staff-only        → people WITHOUT the Leaves page (their own "My Leave")
  // .stock-entry-only  → Stock Entry ticked
  // .reorder-grant-only→ Reorder ticked (non-owners; OWNER has it under Manage)
  if (role === 'OWNER') {
    document.querySelectorAll('.owner-only, .admin-only').forEach(e => e.style.removeProperty('display'));
  }
  if (can('leaves')) {
    document.querySelectorAll('.computer-up').forEach(e => e.style.removeProperty('display'));
    document.querySelectorAll('.staff-only').forEach(e => { e.style.display = 'none'; });
  }
  if (can('stock_entry')) {
    document.querySelectorAll('.stock-entry-only').forEach(e => e.style.removeProperty('display'));
  }
  if (can('reorder') && role !== 'OWNER') {
    document.querySelectorAll('.reorder-grant-only').forEach(e => e.style.removeProperty('display'));
  }

  // ── Sidebar footer (dark theme pages: dashboard, employees, stocks) ──────────
  const roleTag = role === 'COMPUTER'
    ? ' <span style="color:#8b98a8;font-size:10px">COMPUTER</span>'
    : '';

  const sidebarFooter = document.getElementById('sidebarFooter');
  if (sidebarFooter) {
    let html = `
      <div style="font-weight:600;color:var(--text);margin-bottom:2px">
        ${me.name}${roleTag}
      </div>
      <div style="color:var(--text-dim)">ID&nbsp;${me.id}</div>`;
    if (isDashboard) {
      html += `
      <div style="margin-top:10px;display:flex;flex-direction:column;gap:6px">
        <button onclick="showLeaveModal()"
          style="width:100%;padding:5px 0;background:transparent;border:1px solid rgba(212,175,55,0.3);border-radius:6px;color:var(--accent);cursor:pointer;font-size:11px;font-family:inherit;opacity:0.85">
          &#128197; My Leave
        </button>
        <button onclick="showSettingsModal()"
          style="width:100%;padding:5px 0;background:transparent;border:1px solid var(--border);border-radius:6px;color:var(--text-dim);cursor:pointer;font-size:11px;font-family:inherit">
          ⚙ Settings
        </button>
        <button onclick="signOut()"
          style="width:100%;padding:5px 0;background:transparent;border:1px solid var(--border);border-radius:6px;color:var(--text-dim);cursor:pointer;font-size:11px;font-family:inherit">
          Sign out
        </button>
      </div>`;
    }
    sidebarFooter.innerHTML = html;
  }

  // ── Topbar user label (light/navy theme pages: entry, auto-assign, leaves) ───
  const userLabel = document.getElementById('userLabel');
  if (userLabel) userLabel.textContent = me.name + (role === 'COMPUTER' ? ' ●' : '');

  // ── Modal style helpers (fully inline — avoids CSP issues in native WebView) ──
  const _mob = () => window.innerWidth <= 1024 || ('ontouchstart' in window);
  const _panelStyle = () => _mob()
    ? 'background:#131922;border:1px solid #222d3d;border-radius:22px 22px 0 0;padding:28px 24px 36px;width:100%;max-height:88dvh;overflow-y:auto;box-shadow:0 -8px 40px rgba(0,0,0,0.7)'
    : 'background:#131922;border:1px solid #222d3d;border-radius:16px;padding:32px;width:100%;max-width:420px;max-height:82vh;overflow-y:auto;box-shadow:0 24px 64px rgba(0,0,0,0.6)';
  const _overlayStyle = () => _mob()
    ? 'display:none;position:fixed;inset:0;background:rgba(0,0,0,0.82);z-index:9999;align-items:flex-end;justify-content:center'
    : 'display:none;position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:9999;align-items:center;justify-content:center;padding:20px';

  const _fs = (base) => _mob() ? Math.round(base * 1.2) + 'px' : base + 'px';

  // ── Leave modal ───────────────────────────────────────────────────────────────
  const leaveOverlay = document.createElement('div');
  leaveOverlay.id = 'leaveModalOverlay';
  leaveOverlay.style.cssText = _overlayStyle();
  leaveOverlay.onclick = e => { if (e.target === leaveOverlay) closeLeaveModal(); };
  leaveOverlay.innerHTML = `
    <div id="_leavePanelInner" style="${_panelStyle()}">
      <h3 style="font-family:'Fraunces',Georgia,serif;font-size:${_fs(20)};color:#e6edf3;margin:0 0 14px">Leave</h3>

      <div id="leaveTabRow" data-selected="mine" style="display:flex;gap:6px;margin-bottom:16px;background:#1a2230;border-radius:8px;padding:3px">
        <button onclick="setLeaveTab('mine')" id="ltab-mine"
          style="flex:1;padding:${_mob()?'10px 4px':'7px 4px'};border-radius:6px;font-size:${_fs(12)};font-weight:700;font-family:inherit;cursor:pointer;border:none;background:linear-gradient(135deg,#d4af37,#9c7c1a);color:#0d1117;transition:all .15s">
          My Leave
        </button>
        <button onclick="setLeaveTab('team')" id="ltab-team"
          style="flex:1;padding:${_mob()?'10px 4px':'7px 4px'};border-radius:6px;font-size:${_fs(12)};font-weight:700;font-family:inherit;cursor:pointer;border:none;background:transparent;color:#8b98a8;transition:all .15s">
          Team Leave
        </button>
      </div>

      <div id="myLeaveSection">
        <p style="font-size:${_fs(13)};color:#8b98a8;margin-bottom:16px;line-height:1.6">Book dates you won't be available — you won't be assigned any stocks on those days.</p>
        <div id="leaveTypeRow" data-selected="FULL" style="display:flex;gap:6px;margin-bottom:12px">
          <button onclick="setLeaveType('FULL')" id="lt-FULL"
            style="flex:1;padding:${_mob()?'11px 4px':'7px 4px'};border-radius:8px;font-size:${_fs(12)};font-weight:700;font-family:inherit;cursor:pointer;border:1px solid #d4af37;background:linear-gradient(135deg,#d4af37,#9c7c1a);color:#0d1117;transition:all .15s">
            Full Day
          </button>
          <button onclick="setLeaveType('HALF_AM')" id="lt-HALF_AM"
            style="flex:1;padding:${_mob()?'11px 4px':'7px 4px'};border-radius:8px;font-size:${_fs(12)};font-weight:700;font-family:inherit;cursor:pointer;border:1px solid #222d3d;background:transparent;color:#8b98a8;transition:all .15s">
            Half AM
          </button>
          <button onclick="setLeaveType('HALF_PM')" id="lt-HALF_PM"
            style="flex:1;padding:${_mob()?'11px 4px':'7px 4px'};border-radius:8px;font-size:${_fs(12)};font-weight:700;font-family:inherit;cursor:pointer;border:1px solid #222d3d;background:transparent;color:#8b98a8;transition:all .15s">
            Half PM
          </button>
        </div>
        <!-- Big date tiles instead of the phone's small calendar (staff kept landing on the wrong day) -->
        <div style="font-size:${_fs(12)};font-weight:700;color:#8b98a8;text-transform:uppercase;letter-spacing:.8px;margin-bottom:8px">Tap the day you need off</div>
        <input id="leaveDate" type="hidden" value=""/>
        <div id="leaveDays" style="display:grid;grid-template-columns:repeat(4,1fr);gap:7px;margin-bottom:8px"></div>
        <button type="button" id="leaveMoreDays" onclick="_leaveMoreDays()"
          style="width:100%;padding:${_mob()?'11px':'8px'};background:transparent;border:1px dashed #2d3a4f;border-radius:8px;color:#8b98a8;font-size:${_fs(12)};font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:12px">
          More dates ▾
        </button>
        <div id="leavePicked" style="display:none;padding:12px 14px;border-radius:10px;background:rgba(212,175,55,0.12);border:1px solid rgba(212,175,55,0.45);margin-bottom:10px;text-align:center">
          <div style="font-size:${_fs(11)};font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8b98a8">Leave on</div>
          <div id="leavePickedText" style="font-size:${_fs(18)};font-weight:800;color:#d4af37;margin-top:3px"></div>
        </div>
        <input id="leavePin" type="password" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="Enter your PIN to confirm"
          style="width:100%;box-sizing:border-box;padding:${_mob()?'14px':'10px'} 12px;background:#1a2230;border:1px solid #222d3d;border-radius:8px;color:#e6edf3;font-size:${_fs(15)};font-family:inherit;outline:none;text-align:center;letter-spacing:.35em;margin-bottom:10px"/>
        <button onclick="bookLeave()" id="leaveBookBtn" disabled
          style="width:100%;padding:${_mob()?'14px':'10px'};background:linear-gradient(135deg,#d4af37,#9c7c1a);border:none;border-radius:8px;color:#0d1117;font-size:${_fs(14)};font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:10px;opacity:.45">
          Pick a day first
        </button>
        <div id="leaveErr" style="display:none;background:rgba(255,93,93,0.12);border:1px solid rgba(255,93,93,0.3);border-radius:8px;padding:12px;font-size:${_fs(13)};color:#ff5d5d;margin-bottom:12px"></div>
        <div id="leaveList" style="font-size:${_fs(14)};color:#8b98a8;margin-top:16px">Loading…</div>
      </div>

      <div id="teamLeaveSection" style="display:none">
        <p style="font-size:${_fs(13)};color:#8b98a8;margin-bottom:14px;line-height:1.6">Who else is off over the next two weeks — so you can plan around it before booking your own.</p>
        <div id="teamLeaveList" style="font-size:${_fs(13)};color:#8b98a8">Loading…</div>
      </div>

      <button onclick="closeLeaveModal()"
        style="margin-top:22px;width:100%;padding:${_mob()?'16px':'11px'};background:transparent;border:1px solid #222d3d;border-radius:8px;color:#8b98a8;cursor:pointer;font-family:inherit;font-size:${_fs(14)}">
        Close
      </button>
    </div>`;
  document.body.appendChild(leaveOverlay);

  // ── PIN change modal ──────────────────────────────────────────────────────────
  const overlay = document.createElement('div');
  overlay.id = 'pinModalOverlay';
  overlay.style.cssText = _overlayStyle();
  overlay.onclick = e => { if (e.target === overlay) closePinModal(); };
  const _pad = _mob() ? '16px' : '12px';
  overlay.innerHTML = `
    <div style="${_panelStyle()}">
      <h3 style="font-family:'Fraunces',Georgia,serif;font-size:${_fs(20)};color:#e6edf3;margin:0 0 22px">Change PIN</h3>
      <div id="pinModalErr" style="display:none;background:rgba(255,93,93,0.12);border:1px solid rgba(255,93,93,0.3);border-radius:8px;padding:12px;font-size:${_fs(13)};color:#ff5d5d;margin-bottom:14px"></div>
      ${['Current PIN|pinCurrent|Current PIN', 'New PIN|pinNew|4–6 digits', 'Confirm New PIN|pinConfirm|Repeat new PIN'].map(s => {
        const [label, id, placeholder] = s.split('|');
        return `<div style="margin-bottom:16px">
          <label style="display:block;font-size:${_fs(12)};font-weight:700;color:#8b98a8;text-transform:uppercase;letter-spacing:.8px;margin-bottom:8px">${label}</label>
          <input id="${id}" type="password" inputmode="numeric" placeholder="${placeholder}"
            style="width:100%;padding:${_pad};background:#1a2230;border:1px solid #222d3d;border-radius:8px;color:#e6edf3;font-size:${_fs(16)};font-family:'JetBrains Mono',monospace,sans-serif;outline:none;-webkit-appearance:none;box-sizing:border-box"/>
        </div>`;
      }).join('')}
      <div style="display:flex;gap:10px;margin-top:8px">
        <button onclick="closePinModal()"
          style="flex:1;padding:${_pad};background:transparent;border:1px solid #222d3d;border-radius:8px;color:#8b98a8;cursor:pointer;font-family:inherit;font-size:${_fs(14)}">
          Cancel
        </button>
        <button onclick="submitPinChange()" id="pinSaveBtn"
          style="flex:2;padding:${_pad};background:linear-gradient(135deg,#d4af37,#9c7c1a);border:none;border-radius:8px;color:#0d1117;font-size:${_fs(14)};font-weight:700;cursor:pointer;font-family:inherit">
          Save PIN
        </button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
})();

function showChangePinModal() {
  const o = document.getElementById('pinModalOverlay');
  if (!o) return;
  const mob = window.innerWidth <= 1024 || ('ontouchstart' in window);
  o.style.cssText = mob
    ? 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.82);z-index:9999;align-items:flex-end;justify-content:center'
    : 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:9999;align-items:center;justify-content:center;padding:20px';
  document.getElementById('pinCurrent')?.focus();
}

function closePinModal() {
  const o = document.getElementById('pinModalOverlay');
  if (!o) return;
  o.style.display = 'none';
  ['pinCurrent', 'pinNew', 'pinConfirm'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  const err = document.getElementById('pinModalErr');
  if (err) err.style.display = 'none';
}

async function submitPinChange() {
  const cur  = document.getElementById('pinCurrent')?.value || '';
  const nw   = document.getElementById('pinNew')?.value || '';
  const conf = document.getElementById('pinConfirm')?.value || '';
  const err  = document.getElementById('pinModalErr');
  const btn  = document.getElementById('pinSaveBtn');

  const showErr = msg => { if (err) { err.textContent = msg; err.style.display = 'block'; } };
  if (err) err.style.display = 'none';

  if (!cur || !nw || !conf) return showErr('All fields are required.');
  if (!/^\d{4,6}$/.test(nw)) return showErr('New PIN must be 4–6 digits.');
  if (nw !== conf) return showErr('PINs do not match.');

  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const r = await fetch('/api/me/pin', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_pin: cur, new_pin: nw }),
    });
    const d = await r.json();
    if (!r.ok) {
      showErr(d.error || 'Failed to change PIN.');
    } else {
      closePinModal();
      const toast = document.createElement('div');
      toast.textContent = '✓ PIN changed successfully';
      toast.style.cssText = 'position:fixed;bottom:24px;right:24px;background:#2ecc71;color:#fff;padding:12px 20px;border-radius:8px;font-size:13px;font-weight:600;z-index:10000;box-shadow:0 4px 20px rgba(0,0,0,0.3)';
      document.body.appendChild(toast);
      setTimeout(() => toast.remove(), 3000);
    }
  } catch { showErr('Network error. Please try again.'); }
  if (btn) { btn.disabled = false; btn.textContent = 'Save PIN'; }
}

// ── Leave modal functions ─────────────────────────────────────────────────────
function showLeaveModal() {
  const o = document.getElementById('leaveModalOverlay');
  if (!o) return;
  const mob = window.innerWidth <= 1024 || ('ontouchstart' in window);
  o.style.cssText = mob
    ? 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.82);z-index:9999;align-items:flex-end;justify-content:center'
    : 'display:flex;position:fixed;inset:0;background:rgba(0,0,0,0.78);z-index:9999;align-items:center;justify-content:center;padding:20px';
  // nothing pre-selected: a pre-filled "tomorrow" got booked by people who just tapped Book
  _leavePick('');
  _leaveDayCount = 21;
  _renderLeaveDays();
  setLeaveType('FULL');
  setLeaveTab('mine');
  loadMyLeaves();
}

// ── Leave day picker: big tiles from today onward (local date, not UTC) ──
// Today is offered too (owner's choice) — the server reassigns today's stocks
// straight away and still refuses it if they have Morning Cleaning today.
let _leaveDayCount = 21, _myLeaveDates = new Set();
function _ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function _renderLeaveDays() {
  const box = document.getElementById('leaveDays');
  if (!box) return;
  const picked = document.getElementById('leaveDate')?.value || '';
  const base = new Date(); base.setHours(12, 0, 0, 0);
  let html = '', lastMonth = -1;
  for (let i = 0; i <= _leaveDayCount; i++) {
    const d = new Date(base); d.setDate(base.getDate() + i);
    const ymd = _ymd(d), booked = _myLeaveDates.has(ymd), on = ymd === picked, sun = d.getDay() === 0;
    if (d.getMonth() !== lastMonth) { // month label row
      lastMonth = d.getMonth();
      html += `<div style="grid-column:1/-1;font-size:12px;font-weight:800;color:#d4af37;letter-spacing:.06em;text-transform:uppercase;margin:${i === 0 ? '0' : '6px'} 0 0">${d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}</div>`;
    }
    const tag = i === 0 ? 'TODAY' : i === 1 ? 'TOMORROW' : d.toLocaleDateString('en-IN', { weekday: 'short' }).toUpperCase();
    html += `<button type="button" ${booked ? 'disabled' : ''} onclick="_leavePick('${ymd}')"
      style="padding:9px 2px 8px;border-radius:10px;font-family:inherit;cursor:${booked ? 'default' : 'pointer'};text-align:center;line-height:1.15;
        border:${on ? '2px solid #d4af37' : '1px solid #222d3d'};background:${on ? 'linear-gradient(135deg,#d4af37,#9c7c1a)' : booked ? '#0d1117' : '#1a2230'};
        color:${on ? '#0d1117' : booked ? '#4b5563' : sun ? '#ff8a80' : '#e6edf3'}">
      <div style="font-size:${i === 1 ? '9.5px' : '10.5px'};font-weight:800;letter-spacing:.04em;${i === 0 && !on ? 'color:#d4af37' : ''}">${tag}</div>
      <div style="font-size:22px;font-weight:800;margin:2px 0 1px">${d.getDate()}</div>
      <div style="font-size:10.5px;font-weight:700;opacity:.8">${booked ? 'Booked' : d.toLocaleDateString('en-IN', { month: 'short' })}</div>
    </button>`;
  }
  box.innerHTML = html;
  const more = document.getElementById('leaveMoreDays');
  if (more) more.style.display = _leaveDayCount >= 60 ? 'none' : '';
}
function _leaveMoreDays() { _leaveDayCount = 60; _renderLeaveDays(); }
function _leavePick(ymd) {
  const inp = document.getElementById('leaveDate');
  if (inp) inp.value = ymd;
  _showLeavePicked();
  _renderLeaveDays();
}
// big "Leave on: Saturday, 29 November 2026 · Full Day" + button text naming the day
function _showLeavePicked() {
  const ymd = document.getElementById('leaveDate')?.value || '';
  const box = document.getElementById('leavePicked'), txt = document.getElementById('leavePickedText'), btn = document.getElementById('leaveBookBtn');
  const type = document.getElementById('leaveTypeRow')?.dataset.selected || 'FULL';
  const typeLbl = type === 'HALF_AM' ? 'Half Day (Morning)' : type === 'HALF_PM' ? 'Half Day (Afternoon)' : 'Full Day';
  if (!ymd) {
    if (box) box.style.display = 'none';
    if (btn) { btn.disabled = true; btn.style.opacity = '.45'; btn.textContent = 'Pick a day first'; }
    return;
  }
  const d = new Date(ymd + 'T12:00:00');
  if (txt) txt.textContent = d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + ' · ' + typeLbl;
  if (box) box.style.display = '';
  if (btn) { btn.disabled = false; btn.style.opacity = '1'; btn.textContent = 'Book leave for ' + d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }); }
}

function closeLeaveModal() {
  const o = document.getElementById('leaveModalOverlay');
  if (o) o.style.display = 'none';
  const err = document.getElementById('leaveErr');
  if (err) err.style.display = 'none';
}

function setLeaveTab(tab) {
  const row = document.getElementById('leaveTabRow');
  if (row) row.dataset.selected = tab;
  ['mine', 'team'].forEach(t => {
    const btn = document.getElementById('ltab-' + t);
    if (!btn) return;
    const active = t === tab;
    btn.style.background = active ? 'linear-gradient(135deg,#d4af37,#9c7c1a)' : 'transparent';
    btn.style.color      = active ? '#0d1117' : '#8b98a8';
  });
  const mine = document.getElementById('myLeaveSection');
  const team = document.getElementById('teamLeaveSection');
  if (mine) mine.style.display = tab === 'mine' ? '' : 'none';
  if (team) team.style.display = tab === 'team' ? '' : 'none';
  if (tab === 'team') loadTeamLeaves();
}

async function loadTeamLeaves() {
  const list = document.getElementById('teamLeaveList');
  if (!list) return;
  list.innerHTML = '<span style="color:#8b98a8">Loading…</span>';
  try {
    const rows = await fetch('/api/team-leaves').then(r => r.json());
    if (!Array.isArray(rows) || !rows.length) {
      list.innerHTML = '<span style="color:#8b98a8">No one has leave booked in the next two weeks.</span>';
      return;
    }
    // Group by date, in order (server already sorts by date)
    const byDate = [];
    const idxByDate = {};
    rows.forEach(r => {
      if (!(r.date in idxByDate)) { idxByDate[r.date] = byDate.length; byDate.push({ date: r.date, people: [] }); }
      const ltTag = r.leave_type === 'HALF_AM' ? ' (AM)' : r.leave_type === 'HALF_PM' ? ' (PM)' : '';
      byDate[idxByDate[r.date]].people.push(r.emp_alias + ltTag);
    });
    list.innerHTML = byDate.map(d => `
      <div style="display:flex;justify-content:space-between;gap:12px;padding:9px 12px;background:#1a2230;border-radius:8px;margin-bottom:6px">
        <span style="color:#e6edf3;font-family:'JetBrains Mono',monospace;font-size:12px;flex-shrink:0">${fmtDate(d.date)}</span>
        <span style="color:#d4af37;text-align:right">${d.people.join(', ')}</span>
      </div>`
    ).join('');
  } catch { list.innerHTML = '<span style="color:#ff5d5d">Failed to load. Please try again.</span>'; }
}

async function loadMyLeaves() {
  const list = document.getElementById('leaveList');
  if (!list) return;
  list.innerHTML = '<span style="color:#8b98a8">Loading…</span>';
  try {
    const r   = await fetch('/api/my-leaves');
    const all = await r.json();
    _myLeaveDates = new Set((all || []).map(l => l.date)); // grey out days already booked
    _renderLeaveDays();
    if (!all.length) { list.innerHTML = '<span style="color:#8b98a8">No leave days booked yet.</span>'; return; }

    const today       = _ymd(new Date()); // local date (toISOString is UTC → wrong day before 5:30 AM IST)
    const currentMonth = today.slice(0, 7);
    const upcoming = all.filter(l => l.date >= today);
    const past     = all.filter(l => l.date < today && l.date.slice(0, 7) === currentMonth);
    let html = '';

    if (upcoming.length) {
      html += '<div style="font-size:10px;font-weight:700;letter-spacing:.1em;color:#8b98a8;text-transform:uppercase;margin-bottom:8px">Upcoming</div>';
      html += upcoming.map(l => {
        const ltTag = l.leave_type === 'HALF_AM'
          ? `<span style="font-size:10px;padding:2px 7px;background:rgba(212,175,55,0.1);border:1px solid rgba(212,175,55,0.25);border-radius:5px;color:#d4af37;margin-left:7px">AM</span>`
          : l.leave_type === 'HALF_PM'
          ? `<span style="font-size:10px;padding:2px 7px;background:rgba(212,175,55,0.1);border:1px solid rgba(212,175,55,0.25);border-radius:5px;color:#d4af37;margin-left:7px">PM</span>`
          : '';
        return `
        <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:#1a2230;border-radius:8px;margin-bottom:6px">
          <span style="color:#e6edf3;font-family:'JetBrains Mono',monospace;font-size:13px">${fmtDate(l.date)}${ltTag}</span>
          ${l.pending_cancel
            ? `<span style="font-size:10px;padding:3px 10px;background:rgba(212,175,55,0.12);border:1px solid rgba(212,175,55,0.3);border-radius:6px;color:#d4af37">⏳ Awaiting Approval</span>`
            : `<button onclick="cancelLeave(${l.id},this)"
                style="font-size:10px;padding:3px 10px;background:rgba(255,93,93,0.15);border:1px solid rgba(255,93,93,0.3);border-radius:6px;color:#ff5d5d;cursor:pointer;font-family:inherit">
                Cancel
              </button>`
          }
        </div>`;
      }).join('');
    }
    if (past.length) {
      html += `<div style="font-size:10px;font-weight:700;letter-spacing:.1em;color:#8b98a8;text-transform:uppercase;margin:${upcoming.length?'14px':'0'}px 0 8px">Past</div>`;
      html += past.slice(-5).reverse().map(l =>
        `<div style="padding:7px 12px;background:#0d1117;border:1px solid #222d3d;border-radius:8px;margin-bottom:4px;color:#8b98a8;font-family:'JetBrains Mono',monospace;font-size:12px">${fmtDate(l.date)}</div>`
      ).join('');
    }
    list.innerHTML = html;
  } catch { list.innerHTML = '<span style="color:#ff5d5d">Failed to load. Please try again.</span>'; }
}

function fmtDate(s) {
  return new Date(s + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

function setLeaveType(type) {
  const row = document.getElementById('leaveTypeRow');
  if (!row) return;
  row.dataset.selected = type;
  ['FULL', 'HALF_AM', 'HALF_PM'].forEach(t => {
    const btn = document.getElementById('lt-' + t);
    if (!btn) return;
    const active = t === type;
    btn.style.background    = active ? 'linear-gradient(135deg,#d4af37,#9c7c1a)' : 'transparent';
    btn.style.borderColor   = active ? '#d4af37' : '#222d3d';
    btn.style.color         = active ? '#0d1117' : '#8b98a8';
  });
  _showLeavePicked(); // the "Leave on …" line names the type too
}

async function bookLeave() {
  const inp    = document.getElementById('leaveDate');
  const pinInp = document.getElementById('leavePin');
  const err    = document.getElementById('leaveErr');
  if (err) err.style.display = 'none';
  const date       = inp?.value;
  const pin        = pinInp?.value?.trim();
  const leave_type = document.getElementById('leaveTypeRow')?.dataset.selected || 'FULL';
  if (!date) { if (err) { err.textContent = 'Tap the day you need off first.'; err.style.display = 'block'; } return; }
  // PIN confirmation — staff reported leave getting booked by an accidental
  // tap; typing the PIN forces a deliberate, intentional action.
  if (!pin) { if (err) { err.textContent = 'Enter your PIN to confirm.'; err.style.display = 'block'; } return; }
  try {
    const r = await fetch('/api/my-leaves', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date, leave_type, pin }),
    });
    const d = await r.json();
    if (pinInp) pinInp.value = ''; // never leave the PIN sitting in the field
    if (!r.ok) {
      if (err) { err.textContent = d.error || 'Failed to book leave.'; err.style.display = 'block'; }
    } else if (d.reassigned && d.reassigned.length) {
      closeLeaveModal();
      _showReassignSpinner(d.reassigned);
    } else {
      _leavePick('');
      loadMyLeaves();
    }
  } catch { if (err) { err.textContent = 'Network error.'; err.style.display = 'block'; } }
}

function _showReassignSpinner(reassigned) {
  const rows = reassigned.map(s =>
    s.to
      ? `<div style="display:flex;justify-content:space-between;gap:16px"><span style="color:#8b98a8">${s.stock}</span><span style="color:#2ecc71">→ ${s.to}</span></div>`
      : `<div style="display:flex;justify-content:space-between;gap:16px"><span style="color:#8b98a8">${s.stock}</span><span style="color:#ff5d5d">→ no replacement</span></div>`
  ).join('');

  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(13,17,23,0.96);z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:24px';
  overlay.innerHTML = `
    <style>@keyframes _dspin{to{transform:rotate(360deg)}}</style>
    <div style="width:48px;height:48px;border:3px solid #222d3d;border-top-color:#d4af37;border-radius:50%;animation:_dspin 0.75s linear infinite;flex-shrink:0"></div>
    <div style="color:#d4af37;font-family:'Fraunces',serif;font-size:17px;font-weight:600">Leave Booked</div>
    <div style="background:#131922;border:1px solid #222d3d;border-radius:12px;padding:16px 20px;min-width:220px;max-width:300px;display:flex;flex-direction:column;gap:8px;font-size:13px">
      <div style="font-size:10px;font-weight:700;letter-spacing:.1em;color:#8b98a8;text-transform:uppercase;margin-bottom:4px">${reassigned.length} Stock${reassigned.length > 1 ? 's' : ''} Auto-Reassigned</div>
      ${rows}
    </div>
    <div style="color:#8b98a8;font-size:12px">Refreshing dashboard…</div>
  `;
  document.body.appendChild(overlay);
  setTimeout(() => window.location.reload(), 2400);
}

// Staff must re-enter their PIN to cancel (the server refuses without it —
// same accidental-tap protection as booking). The first tap swaps the button
// for a PIN box + OK in the same row; the server's answer is shown under it.
async function cancelLeave(id, btn) {
  const row = btn.parentElement;
  if (!row || row.querySelector('.lv-cancel-pin')) return;
  const box = document.createElement('span');
  box.className = 'lv-cancel-pin';
  box.style.cssText = 'display:flex;flex-direction:column;align-items:flex-end;gap:4px';
  box.innerHTML = `
    <span style="display:flex;gap:6px;align-items:center">
      <input type="password" inputmode="numeric" autocomplete="off" placeholder="PIN"
        style="width:70px;font-size:12px;padding:4px 8px;background:#0d1117;border:1px solid #222d3d;border-radius:6px;color:#e6edf3;font-family:inherit">
      <button type="button" data-act="ok" style="font-size:10px;padding:4px 10px;background:rgba(255,93,93,0.15);border:1px solid rgba(255,93,93,0.3);border-radius:6px;color:#ff5d5d;cursor:pointer;font-family:inherit">OK</button>
      <button type="button" data-act="back" title="Keep this leave" style="font-size:12px;padding:2px 6px;background:none;border:none;color:#8b98a8;cursor:pointer">✕</button>
    </span>
    <span data-msg style="font-size:10px;color:#ff5d5d;min-height:0"></span>`;
  btn.replaceWith(box);
  const inp = box.querySelector('input'), ok = box.querySelector('[data-act="ok"]'), msg = box.querySelector('[data-msg]');
  const restore = () => box.replaceWith(btn);
  box.querySelector('[data-act="back"]').onclick = restore;
  inp.focus();

  const send = async () => {
    const pin = inp.value.trim();
    if (!pin) { msg.textContent = 'Enter your PIN.'; inp.focus(); return; }
    ok.disabled = true; ok.textContent = '…'; msg.textContent = '';
    try {
      const r = await fetch(`/api/my-leaves/${id}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) { loadMyLeaves(); return; } // shows ⏳ Awaiting Approval, or drops the row (owner)
      msg.textContent = d.error || 'Could not cancel. Try again.';
    } catch { msg.textContent = 'Network error. Try again.'; }
    inp.value = ''; inp.focus();
    ok.disabled = false; ok.textContent = 'OK';
  };
  ok.onclick = send;
  inp.onkeydown = e => { if (e.key === 'Enter') send(); if (e.key === 'Escape') restore(); };
}
