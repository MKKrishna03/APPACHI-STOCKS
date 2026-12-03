// Declare (lock) a month's Leave / Permission incentive. Once declared, the page shows the saved amounts.
window.IncLock = (function () {
  let kind = '', month = '';
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function ui() {
    const bar = document.getElementById('toolbar');
    if (!bar || document.getElementById('lock_btn')) return;
    const btn = document.createElement('button');
    btn.id = 'lock_btn'; btn.className = 'btn btn-sm';
    btn.style.cssText = 'background:#059669;color:#fff;font-weight:700;';
    btn.onclick = declare;
    bar.insertBefore(btn, bar.firstChild);
    const hist = document.createElement('a');
    hist.className = 'btn btn-ghost btn-sm'; hist.href = kind + '_incentive_history.html';
    hist.innerHTML = '<i class="fa-solid fa-clock-rotate-left"></i> History';
    bar.insertBefore(hist, btn.nextSibling);
    const banner = document.createElement('div');
    banner.id = 'lock_banner';
    banner.style.cssText = 'display:none;margin-bottom:14px;padding:10px 16px;border-radius:10px;font-weight:700;font-size:13px;background:rgba(16,185,129,.1);color:#059669;border:1px solid rgba(16,185,129,.3);';
    bar.parentNode.insertBefore(banner, bar);
  }

  async function refresh(m) {
    month = m; ui();
    const btn = document.getElementById('lock_btn'), banner = document.getElementById('lock_banner');
    try {
      const d = await (await fetch(`/payroll/api/incentive-declared?kind=${kind}&month=${m}`)).json();
      if (d.declared) {
        const when = new Date(d.declared_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        banner.innerHTML = `<i class="fa-solid fa-lock"></i> Declared on ${esc(when)} — amounts locked`;
        banner.style.display = '';
        btn.style.display = 'none';
      } else {
        banner.style.display = 'none';
        btn.style.display = '';
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-stamp"></i> Declare';
      }
    } catch (_) { /* leave as is */ }
  }

  async function declare() {
    if (!month) return;
    if (!confirm(`Declare ${month}? The amounts will be locked.`)) return;
    const btn = document.getElementById('lock_btn');
    btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving…';
    try {
      const d = await (await fetch('/payroll/api/incentive-declared', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, month })
      })).json();
      if (d.error) throw new Error(d.error);
      showToast(`Declared ${month} — locked`, 'success');
      if (typeof loadIncentive === 'function') loadIncentive(); else refresh(month);
    } catch (e) {
      showToast('Declare failed: ' + e.message, 'error');
      btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-stamp"></i> Declare';
    }
  }

  return { init(k) { kind = k; }, refresh };
})();
