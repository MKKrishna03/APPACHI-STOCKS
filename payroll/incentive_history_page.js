// Leave / Permission Incentive History: declared (locked) months. Open = locked view; Delete = owner unlocks.
function IncHistory(kind) {
  const body = document.getElementById('hist_body');
  const label = m => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleString('default', { month: 'long', year: 'numeric' }); };
  const money = v => '₹' + Math.round(parseFloat(v) || 0).toLocaleString('en-IN');

  async function load() {
    try {
      const rows = await (await fetch(`/payroll/api/incentive-declared?kind=${kind}`)).json();
      if (rows.error) throw new Error(rows.error);
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:40px;color:var(--c-text3);">No month declared yet.</td></tr>';
        return;
      }
      body.innerHTML = rows.map(r => {
        const when = new Date(r.declared_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        return `<tr>
          <td class="m-name">${label(r.month)}</td>
          <td class="num">${r.employee_count}</td>
          <td class="num m-amt">${money(r.total_amount)}</td>
          <td class="lock"><i class="fa-solid fa-lock"></i> ${when}</td>
          <td style="text-align:right;">
            <a class="btn btn-primary btn-sm" href="${kind}_incentive.html?month=${r.month}"><i class="fa-solid fa-eye"></i> Open</a>
            <button class="btn btn-ghost btn-sm" style="color:#dc2626;" data-del="${r.month}"><i class="fa-solid fa-trash"></i> Delete</button>
          </td></tr>`;
      }).join('');
      body.querySelectorAll('[data-del]').forEach(b => b.onclick = () => del(b.dataset.del));
    } catch (e) {
      body.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:40px;color:#dc2626;">Failed to load.</td></tr>';
    }
  }

  async function del(month) {
    if (!confirm(`Delete the declared ${label(month)}?\nThe locked amounts will be removed.`)) return;
    try {
      const r = await (await fetch(`/payroll/api/incentive-declared?kind=${kind}&month=${month}`, { method: 'DELETE' })).json();
      if (r.error) throw new Error(r.error);
      showToast('Deleted', 'success');
      load();
    } catch (e) { showToast('Delete failed: ' + e.message, 'error'); }
  }

  load();
}
