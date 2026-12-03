/* Purchase Pro — Reports: supplier balances, TDS, GST, month close, backup. */
(function () {
  'use strict';
  const PP = window.PP;
  const { $, esc, store, api, toast, confirmBox, fmtWhen, S, rs, gm, n2, today, fmtDate, monthEnd, csv, loadingCard, errorCard, firmShort } = PP;
  const KL = () => PP.billKindLabel || {};

  function fyRange(offset = 0) {
    const t = today(); const y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7));
    const s = (m >= 4 ? y : y - 1) + offset;
    return { from: `${s}-04-01`, to: `${s + 1}-03-31`, label: `FY ${s}-${String(s + 1).slice(2)}` };
  }
  // always opens on this month
  const ru = { tab: store.get('pp_rep_tab', 'balances'), range: { preset: 'tm', from: '', to: '' }, from: '', to: '' };
  // reports need both ends: 'All time' = from the start to today
  const setRu = () => { const [f, t] = PP.resolveRange(ru.range); ru.from = f || '2000-01-01'; ru.to = t || today(); };
  setRu();
  const TABS = { balances: 'Supplier balances', tds: 'TDS', gst: 'GST purchases', close: 'Month close', backup: 'Backup' };

  async function viewReports(view) {
    view.onclick = null;
    view.innerHTML = `
      <div class="toolbar"><div class="chips" id="repTabs">${Object.entries(TABS).map(([k, l]) => `<button class="chip ${ru.tab === k ? 'on' : ''}" data-t="${k}">${l}</button>`).join('')}</div>
        <div class="spacer"></div>
        ${['tds', 'gst'].includes(ru.tab) ? `
          <div id="repRange"></div>` : ''}
        <button class="btn" id="repCsv" ${['close', 'backup'].includes(ru.tab) ? 'hidden' : ''}>Download Excel (CSV)</button>
        <button class="btn" id="repPdf" ${['close', 'backup'].includes(ru.tab) ? 'hidden' : ''}>Download PDF</button>
      </div>
      <div id="repBody">${loadingCard()}</div>`;
    $('#repTabs').onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return; ru.tab = b.dataset.t; store.set('pp_rep_tab', ru.tab); viewReports(view); };
    if ($('#repRange')) PP.dateRange($('#repRange'), ru.range, (rg) => { ru.range = rg; setRu(); viewReports(view); });
    const body = $('#repBody');
    $('#repPdf').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true; const t = b.textContent; b.textContent = 'Making PDF…';
      try { await reportPdf(); } catch (err) { toast('PDF failed: ' + err.message, true); }
      finally { b.disabled = false; b.textContent = t; }
    };
    try { await ({ balances, tds, gst, close, backup })[ru.tab](body); PP.sortAll(body); } catch (e) { body.innerHTML = errorCard(e); }
  }

  // ── filters (search + drop-downs) shared by the report tabs; kept while switching tabs ──
  const rf = { q: '', ptype: '', kind: '', sec: '', bal: 'all', gstin: '' };
  const PTYPES = [['PURCHASE', 'Purchase'], ['LABOUR', 'Labour'], ['HALLMARK', 'Hallmark'], ['EXPENSE', 'Expense']];
  const sel = (id, cur, opts) => `<select class="select" id="${id}" style="width:auto">${opts.map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const hit = (...xs) => { const q = rf.q.trim().toLowerCase(); return !q || xs.some(x => String(x || '').toLowerCase().includes(q)); };
  // filter bar on top of a tab; redraw() runs on every change (no reload)
  function filterBar(body, html, redraw) {
    body.innerHTML = `<div class="toolbar rep-filters" style="flex-wrap:wrap;gap:8px;margin-bottom:12px">
        <input class="input" id="rfQ" placeholder="Search supplier / bill no…" value="${esc(rf.q)}" style="max-width:260px">${html}
        <button class="btn sm" id="rfClear">Clear</button></div><div id="repOut"></div>`;
    const out = $('#repOut');
    const run = () => { redraw(out); PP.sortAll(out); };
    $('#rfQ').oninput = (e) => { rf.q = e.target.value; run(); };
    body.querySelectorAll('.rep-filters select').forEach(s => s.onchange = () => { rf[s.id.slice(2).toLowerCase()] = s.value; run(); });
    $('#rfClear').onclick = () => { Object.assign(rf, { q: '', ptype: '', kind: '', sec: '', bal: 'all', gstin: '' }); filterBar(body, html.replace(/selected/g, ''), redraw); };
    out.onclick = (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) location.hash = tr.dataset.href; };
    run();
  }
  const kindOpts = (rows) => [['', 'All bill types'], ...[...new Set(rows.map(r => r.kind))].map(k => [k, KL()[k] || k])];

  // ── PDF of the report table exactly as filtered on screen (jsPDF + autotable, loaded on first use) ──
  async function reportPdf() {
    const table = document.querySelector('#repOut table'); if (!table) throw new Error('Nothing to download.');
    if (!window.jspdf) await PP.loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
    if (!window.jspdf.jsPDF.API.autoTable) await PP.loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js');
    // the PDF font has no ₹ sign: amounts become plain numbers (heading says Rs)
    const txt = (el) => el.innerText.replace(/₹\s?/g, '').replace(/\s*\n\s*/g, '\n').trim();
    const cells = (tr) => [...tr.children].map(td => ({ content: txt(td), colSpan: td.colSpan || 1, align: td.style.textAlign || '' }));
    const head = [...table.querySelectorAll('thead tr')].map(cells);
    const body = [...table.querySelectorAll('tbody tr')].filter(tr => !tr.querySelector('.empty')).map(cells);
    const foot = [...table.querySelectorAll('tfoot tr')].map(cells);
    const ncol = head[0] ? head[0].length : 0;
    const doc = new window.jspdf.jsPDF({ orientation: ncol > 7 ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });
    const firm = (S.ref.firms.find(f => f.id === S.firm) || {}).name || '';
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
    const filt = [rf.q && 'Search: ' + rf.q, ...[...document.querySelectorAll('.rep-filters select')].filter(x => x.selectedIndex > 0).map(x => x.options[x.selectedIndex].text)].filter(Boolean).join(' · ');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(14); doc.text(firm, 14, 15);
    doc.setFontSize(11); doc.text(TABS[ru.tab], 14, 22);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    const period = ['tds', 'gst'].includes(ru.tab) ? 'Period: ' + fmtDate(ru.from) + ' to ' + fmtDate(ru.to) : 'As of ' + fmtDate(today());
    doc.text(period + '     Amounts in Rs     Printed: ' + fmtDate(today()), 14, 28);
    if (filt) doc.text('Filter: ' + filt, 14, 33);
    const al = (rows) => rows.map(r => r.map(c => ({ content: c.content, colSpan: c.colSpan, styles: c.align === 'right' ? { halign: 'right' } : {} })));
    doc.autoTable({ head: al(head), body: al(body), foot: al(foot), startY: filt ? 37 : 32, theme: 'grid', showFoot: 'lastPage',
      styles: { fontSize: ncol > 8 ? 7.5 : 8.5, cellPadding: 1.6, lineColor: [200, 200, 200], lineWidth: 0.1, textColor: 20 },
      headStyles: { fillColor: [238, 232, 221], textColor: 20, fontStyle: 'bold' },
      footStyles: { fillColor: [238, 232, 221], textColor: 20, fontStyle: 'bold' },
      didDrawPage: () => { doc.setFontSize(8); doc.text('Page ' + doc.internal.getNumberOfPages(), W - 14, H - 6, { align: 'right' }); } });
    doc.save(TABS[ru.tab] + ' - ' + firmShort() + ' - ' + (['tds', 'gst'].includes(ru.tab) ? ru.from + ' to ' + ru.to : today()) + '.pdf');
  }

  async function balances(body) {
    const all = (await api(`/accounts?firm=${S.firm}`)).filter(a => a.active);
    const list = () => all.filter(a => hit(a.name, a.alias, a.city)
      && (!rf.ptype || (a.types || []).includes(rf.ptype))
      && (rf.bal === 'all' || (rf.bal === 'owe' ? a.money > 0.005 : rf.bal === 'adv' ? a.money < -0.005 : rf.bal === 'old' ? a.buckets.d60p > 0.005 : Math.abs(a.money) > 0.005)));
    filterBar(body, sel('rfPtype', rf.ptype, [['', 'All supplier types'], ...PTYPES]) + sel('rfBal', rf.bal, [['all', 'All balances'], ['nz', 'With balance'], ['owe', 'We owe'], ['adv', 'Advance with them'], ['old', '60+ days due']]), (out) => {
      const acc = list();
      const tot = acc.reduce((s, a) => ({ m: s.m + a.money, w: s.w + a.weight, d30: s.d30 + a.buckets.d30, d60: s.d60 + a.buckets.d60, d60p: s.d60p + a.buckets.d60p }), { m: 0, w: 0, d30: 0, d60: 0, d60p: 0 });
      out.innerHTML = `<div class="card table-wrap"><table class="grid"><thead><tr><th>Supplier</th><th style="text-align:right">Balance</th><th style="text-align:right">0–30 d</th><th style="text-align:right">31–60 d</th><th style="text-align:right">60+ d</th><th style="text-align:right">Unpaid bills</th><th style="text-align:right">Gold with them</th></tr></thead>
        <tbody>${acc.map(a => `<tr data-href="#/ledger/${a.party_id}"><td class="cell-main">${esc(a.name)}</td><td class="mono cell-main" style="text-align:right;${a.money < 0 ? 'color:var(--warn)' : ''}">${a.money < 0 ? 'Adv ' : ''}${rs(Math.abs(a.money))}</td>
          <td class="mono" style="text-align:right">${a.buckets.d30 ? rs(a.buckets.d30) : ''}</td><td class="mono" style="text-align:right">${a.buckets.d60 ? rs(a.buckets.d60) : ''}</td><td class="mono" style="text-align:right;color:var(--bad)">${a.buckets.d60p ? rs(a.buckets.d60p) : ''}</td>
          <td class="mono" style="text-align:right">${a.open_bills || ''}</td><td class="mono" style="text-align:right">${Math.abs(a.weight) > 0.0005 ? gm(a.weight) : ''}</td></tr>`).join('') || '<tr><td colspan="7"><div class="empty">Nothing matches.</div></td></tr>'}</tbody>
        <tfoot><tr class="foot-row"><td>Total · ${acc.length}</td><td class="mono" style="text-align:right">${rs(tot.m)}</td><td class="mono" style="text-align:right">${rs(tot.d30)}</td><td class="mono" style="text-align:right">${rs(tot.d60)}</td><td class="mono" style="text-align:right">${rs(tot.d60p)}</td><td></td><td class="mono" style="text-align:right">${gm(tot.w)}</td></tr></tfoot></table></div>`;
    });
    $('#repCsv').onclick = () => csv(`supplier-balances-${firmShort()}-${today()}.csv`, ['Supplier', 'Balance (+ we owe / - advance)', '0-30 days', '31-60 days', '60+ days', 'Unpaid bills', 'Gold with them (g)'],
      list().map(a => [a.name, n2(a.money), n2(a.buckets.d30), n2(a.buckets.d60), n2(a.buckets.d60p), a.open_bills, a.weight]));
  }

  async function tds(body) {
    const [all, tv] = await Promise.all([api(`/reports/tds?firm=${S.firm}&from=${ru.from}&to=${ru.to}`), api(`/tds/turnover?firm=${S.firm}`)]);
    const list = () => all.filter(r => hit(r.party_name, r.bill_no, r.pan) && (!rf.sec || r.section === rf.sec) && (!rf.kind || r.kind === rf.kind));
    const secs = [...new Set(all.map(r => r.section))];
    filterBar(body, sel('rfSec', rf.sec, [['', 'All sections'], ...secs.map(s => [s, s])]) + (all.some(r => r.kind) ? sel('rfKind', rf.kind, kindOpts(all)) : ''), (out) => {
      const rows = list();
      const by = {};
      rows.forEach(r => { const k = r.section; (by[k] ||= { n: 0, base: 0, tds: 0 }); by[k].n++; by[k].base += r.taxable + r.other_charges; by[k].tds += r.tds; });
      out.innerHTML = `<div class="stats">${Object.entries(by).map(([k, v]) => `<div class="card stat"><div class="stat-n">${rs(v.tds)}</div><div class="stat-l">TDS ${k} · ${v.n} bill(s) on ${rs(v.base)}</div></div>`).join('') || '<div class="card stat"><div class="stat-n">₹0.00</div><div class="stat-l">No TDS in this period</div></div>'}</div>
        ${tv.years.length ? `<div class="card" style="padding:12px 18px;margin-bottom:14px"><div style="font-weight:700;margin-bottom:4px">Purchase TDS (194Q)</div>
          ${tv.years.map(y => `<label style="display:flex;align-items:center;gap:10px;padding:6px 0;font-size:14px;cursor:pointer"><input type="checkbox" data-fy="${y.fy}" ${y.over_limit ? 'checked' : ''} ${S.ref.isOwner ? '' : 'disabled'} style="width:18px;height:18px"> FY ${y.fy} turnover over ₹10 crore</label>`).join('')}</div>` : ''}
        <div class="card table-wrap"><table class="grid"><thead><tr><th>Bill date</th><th>Bill no</th><th>Supplier</th><th>PAN</th><th>Section</th><th style="text-align:right">Amount (excl. GST)</th><th style="text-align:right">TDS</th></tr></thead>
        <tbody>${rows.map(r => `<tr data-href="#/bill/${r.id}"><td>${esc(fmtDate(r.bill_date))}</td><td class="mono">${esc(r.bill_no)}</td><td class="cell-main">${esc(r.party_name)}</td><td class="mono">${esc(r.pan || 'NO PAN')}</td><td>${esc(r.section)}</td><td class="mono" style="text-align:right">${rs(r.taxable + r.other_charges)}</td><td class="mono cell-main" style="text-align:right">${rs(r.tds)}</td></tr>`).join('') || '<tr><td colspan="7"><div class="empty">Nothing matches.</div></td></tr>'}</tbody>${rows.length ? `<tfoot><tr class="foot-row"><td colspan="5">Total · ${rows.length} bill(s)</td><td class="mono" style="text-align:right">${rs(rows.reduce((t, r) => t + r.taxable + r.other_charges, 0))}</td><td class="mono" style="text-align:right">${rs(rows.reduce((t, r) => t + r.tds, 0))}</td></tr></tfoot>` : ''}</table></div>`;
      out.querySelectorAll('input[data-fy]').forEach(cb => cb.onchange = async () => {
        try { await api('/tds/turnover', { method: 'POST', body: { firm: S.firm, fy: cb.dataset.fy, over_limit: cb.checked } }); toast(`FY ${cb.dataset.fy}: turnover ${cb.checked ? 'over' : 'not over'} ₹10 crore`); }
        catch (e) { cb.checked = !cb.checked; toast(e.message, 'bad'); }
      });
    });
    $('#repCsv').onclick = () => csv(`tds-${firmShort()}-${ru.from}-to-${ru.to}.csv`, ['Bill date', 'Bill no', 'Supplier', 'PAN', 'Section', 'Amount excl GST', 'TDS'],
      list().map(r => [r.bill_date, r.bill_no, r.party_name, r.pan || '', r.section, n2(r.taxable + r.other_charges), n2(r.tds)]));
  }

  async function gst(body) {
    const all = await api(`/reports/gst?firm=${S.firm}&from=${ru.from}&to=${ru.to}`);
    const sign = (k) => (k === 'CREDIT_NOTE' || k === 'DEBIT_NOTE' ? -1 : 1);
    const list = () => all.filter(r => hit(r.party_name, r.bill_no, r.gstin) && (!rf.kind || r.kind === rf.kind)
      && (!rf.gstin || (rf.gstin === 'no' ? !r.gstin : rf.gstin === 'igst' ? r.igst > 0 : !!r.gstin)));
    filterBar(body, sel('rfKind', rf.kind, kindOpts(all)) + sel('rfGstin', rf.gstin, [['', 'All bills'], ['yes', 'With GSTIN'], ['no', 'No GSTIN'], ['igst', 'IGST only']]), (out) => {
      const rows = list();
      const t = rows.reduce((s, r) => { const g = sign(r.kind); return { tx: s.tx + g * (r.taxable + r.other_charges), c: s.c + g * r.cgst, sg: s.sg + g * r.sgst, i: s.i + g * r.igst }; }, { tx: 0, c: 0, sg: 0, i: 0 });
      out.innerHTML = `<div class="stats"><div class="card stat"><div class="stat-n">${rs(t.tx)}</div><div class="stat-l">Taxable value</div></div><div class="card stat"><div class="stat-n">${rs(t.c)}</div><div class="stat-l">CGST</div></div><div class="card stat"><div class="stat-n">${rs(t.sg)}</div><div class="stat-l">SGST</div></div><div class="card stat"><div class="stat-n">${rs(t.i)}</div><div class="stat-l">IGST</div></div></div>
        <div class="card table-wrap"><table class="grid"><thead><tr><th>Date</th><th>Bill no</th><th>Supplier</th><th>GSTIN</th><th>Type</th><th style="text-align:right">Taxable</th><th style="text-align:right">CGST</th><th style="text-align:right">SGST</th><th style="text-align:right">IGST</th><th style="text-align:right">Total</th></tr></thead>
        <tbody>${rows.map(r => `<tr data-href="#/bill/${r.id}"><td>${esc(fmtDate(r.bill_date))}</td><td class="mono">${esc(r.bill_no)}</td><td class="cell-main">${esc(r.party_name)}</td><td class="mono">${r.gstin ? esc(r.gstin) : '<span class="tag bad">No GSTIN</span>'}</td><td>${esc(KL()[r.kind] || r.kind)}</td>
          <td class="mono" style="text-align:right">${rs(r.taxable + r.other_charges)}</td><td class="mono" style="text-align:right">${r.cgst ? rs(r.cgst) : ''}</td><td class="mono" style="text-align:right">${r.sgst ? rs(r.sgst) : ''}</td><td class="mono" style="text-align:right">${r.igst ? rs(r.igst) : ''}</td><td class="mono cell-main" style="text-align:right">${rs(r.total)}</td></tr>`).join('') || '<tr><td colspan="10"><div class="empty">Nothing matches.</div></td></tr>'}</tbody>${rows.length ? `<tfoot><tr class="foot-row"><td colspan="5">Total · ${rows.length} bill(s)</td><td class="mono" style="text-align:right">${rs(t.tx)}</td><td class="mono" style="text-align:right">${rs(t.c)}</td><td class="mono" style="text-align:right">${rs(t.sg)}</td><td class="mono" style="text-align:right">${rs(t.i)}</td><td class="mono" style="text-align:right">${rs(rows.reduce((x, r) => x + sign(r.kind) * r.total, 0))}</td></tr></tfoot>` : ''}</table></div>`;
    });
    $('#repCsv').onclick = () => csv(`gst-purchases-${firmShort()}-${ru.from}-to-${ru.to}.csv`, ['Date', 'Bill no', 'Supplier', 'GSTIN', 'Type', 'Taxable', 'CGST', 'SGST', 'IGST', 'Total'],
      list().map(r => [r.bill_date, r.bill_no, r.party_name, r.gstin || '', KL()[r.kind] || r.kind, n2(r.taxable + r.other_charges), n2(r.cgst), n2(r.sgst), n2(r.igst), n2(r.total)]));
  }

  async function close(body) {
    const locks = await api(`/locks?firm=${S.firm}`);
    const locked = new Map(locks.map(l => [l.month, l]));
    const months = [];
    const t = today(); let y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7));
    for (let i = 0; i < 18; i++) { months.push(`${y}-${String(m).padStart(2, '0')}`); if (--m === 0) { m = 12; y--; } }
    const owner = S.ref.isOwner;
    body.innerHTML = `<div class="card" style="padding:16px 18px;margin-bottom:14px;font-size:13px;line-height:1.6;color:var(--ink-2)">
        <b>How month close works:</b> at month end, clear everything in Checker (bills, photos, labour bills, accountant hand-over) and confirm each supplier's statement (Supplier Ledger → Confirm balance). A month can be closed only when it is clean.
        After closing, entries dated in that month cannot be added, changed or deleted — except by the owner. ${owner ? '' : '<br><b style="color:var(--warn)">Only the owner can close or reopen a month.</b>'}</div>
      <div class="card table-wrap"><table class="grid"><thead><tr><th>Month</th><th>Status</th><th>Closed by</th><th></th></tr></thead><tbody>
      ${months.map(mo => { const l = locked.get(mo); const name = new Date(mo + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
        return `<tr style="cursor:default"><td class="cell-main">${esc(name)}</td><td>${l ? '<span class="tag plain">🔒 Closed</span>' : '<span class="tag HALLMARK">Open</span>'}</td><td class="dim">${l ? `${esc(l.locked_by_name || '')} · ${esc(fmtWhen(l.locked_at))}` : ''}</td>
          <td style="text-align:right">${owner ? `<button class="btn sm ${l ? '' : 'primary'}" data-m="${mo}" data-lock="${l ? 0 : 1}">${l ? 'Reopen' : 'Close month'}</button>` : ''}</td></tr>`; }).join('')}
      </tbody></table></div>`;
    body.onclick = async (e) => {
      const b = e.target.closest('button[data-m]'); if (!b) return;
      const lock = b.dataset.lock === '1';
      let pendingText = '', force = false;
      if (lock) {
        let c;
        try { c = await api(`/close-check?firm=${S.firm}&month=${b.dataset.m}`); } catch (err) { toast(err.message, true); return; }
        const L = { no_bill: 'Payments without bill', open_issues: 'Gold / Silver not received back', no_labour_bill: 'Receipts without labour bill', no_photo: 'Bills without photo', not_accounted: 'Not given to accountant', not_confirmed: 'Supplier statements not matched', tds_missed: 'TDS looks missed', unusual: 'Entries that look unusual', gst_missing: 'Bills on GSTR-2B not entered' };
        const lines = Object.entries(c).filter(([, n]) => n > 0).map(([k, n]) => `• ${L[k] || k}: ${n}`);
        if (lines.length) { pendingText = `This month is not clean yet:\n${lines.join('\n')}\n\nClear them in Checker (or tick Verified) first.`; force = true; }
      }
      const ok = await confirmBox({ title: lock ? (force ? 'Pending items — close anyway?' : 'Close this month?') : 'Reopen this month?', text: lock ? (pendingText || 'Everything is clean. Staff will not be able to add or change entries dated in this month.') : 'Staff will be able to change entries in this month again.', okText: lock ? (force ? 'Close anyway' : 'Close month') : 'Reopen', danger: !lock || force });
      if (!ok) return;
      try { await api('/locks', { method: 'POST', body: { firm: S.firm, month: b.dataset.m, lock, force } }); toast(lock ? 'Month closed.' : 'Month reopened.'); close(body); }
      catch (err) { toast(err.message, true); }
    };
  }

  async function backup(body) {
    body.innerHTML = `<div class="card soon-card"><b>Full backup</b><p>Downloads every Purchase entry — suppliers, bills, items, payments, issues, receipts, opening balances, confirmations and the full edit history — as one file. Keep a copy every day (e.g. on Google Drive).</p>
      <a class="btn primary" style="margin-top:18px" href="/purchase-pro/api/backup" download>Download backup now</a></div>`;
  }

  PP.views.reports = viewReports;
})();
