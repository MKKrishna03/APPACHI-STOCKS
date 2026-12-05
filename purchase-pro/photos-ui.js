/* Purchase Pro — Photos: every bill photo in one place. Filter, view, download (JPG / one PDF) and mark Accounted. */
(function () {
  'use strict';
  const PP = window.PP;
  const { $, esc, store, api, toast, S, rs, gm, fmtDate, today, loadingCard, errorCard } = PP;
  const KL = () => Object.assign({ ISSUE: 'Issue voucher', MC: 'MC bill', NOGST: 'No-GST expense' }, PP.billKindLabel || {});
  // bills show ₹ total, issue vouchers show the weight given
  const amt = (b) => (b.isExp ? '' : b.isIssue ? gm(b.net_wt) : rs(b.total)); // no-GST photos have no amount

  // no-GST photos are kept by month: show the month, not a day
  const monthLbl = (ym) => new Date(ym + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
  const dOf = (b) => (b.isExp ? monthLbl(String(b.bill_date).slice(0, 7)) : fmtDate(b.bill_date));
  const isPdf = (u) => /\.pdf($|\?)/i.test(u) || u.includes('/raw/');
  // Cloudinary images can be resized on the fly: small JPG for the grid, full JPG for download / PDF
  const tUrl = (u) => (u.includes('/image/upload/') ? u.replace('/image/upload/', '/image/upload/w_440,h_440,c_limit,q_auto,f_jpg/') : u);
  const jUrl = (u) => (u.includes('/image/upload/') ? u.replace('/image/upload/', '/image/upload/q_auto:good,f_jpg/') : u);
  const safe = (s) => String(s || '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

  const ui = Object.assign({ party: '', kind: '', acc: 'no', q: '', markOnDl: true }, store.get('pp_photos_ui', {}));
  ui.range = { preset: 'tm', from: '', to: '' }; // always opens on this month
  const save = () => store.set('pp_photos_ui', ui);
  let all = [], shown = [], sel = new Map(), lb = null; // sel: id → bill, kept across filters until cleared
  const range = () => PP.resolveRange(ui.range);

  async function viewPhotos(view) {
    view.innerHTML = loadingCard('Loading photos…');
    const [from, to] = range();
    try {
      const q = (from ? `&from=${from}` : '') + (to ? `&to=${to}` : '');
      const [bills, issues, exps] = await Promise.all([api(`/bills?firm=${S.firm}` + q), api(`/issues?firm=${S.firm}` + q), api(`/exp-photos?firm=${S.firm}` + q).catch(() => [])]);
      // MC bills (the printed bill is their photo) get their own "MC bill" group
      all = bills.map(b => (Number(b.is_mc) ? { ...b, kind: 'MC', isMc: true } : b));
      // issue voucher photos (not MC "OTHERS"): own group, negative id so it never clashes with a bill id
      for (const i of issues) {
        if (String(i.item_type || '').trim().toUpperCase() === 'OTHERS' || !(i.photos || []).length) continue;
        all.push({ id: -i.id, iid: i.id, isIssue: true, kind: 'ISSUE', bill_no: i.issue_no, party_id: i.party_id, party_name: i.party_name,
          bill_date: i.issue_date, net_wt: i.net_wt, photos: i.photos, accounted_at: i.accounted_at, accounted_by_name: i.accounted_by_name });
      }
      // no-GST expense photos (photo only, no entry): id far below the issue ids so it never clashes
      for (const x of exps) all.push({ id: -(1000000 + x.id), eid: x.id, isExp: true, kind: 'NOGST', bill_no: x.note || 'No-GST bill', party_id: 'nogst', party_name: 'No-GST expense',
        bill_date: x.photo_date, photos: x.photos || [], accounted_at: x.accounted_at, accounted_by_name: x.accounted_by_name });
    } catch (e) { view.innerHTML = errorCard(e); return; }
    for (const b of all) if (sel.has(b.id)) sel.set(b.id, b); // keep the selection, use the fresh copy
    const parties = [...new Map(all.map(b => [b.party_id, b.party_name || '—'])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const kinds = [...new Set(all.map(b => b.kind))];
    if (ui.party && !parties.some(p => String(p[0]) === ui.party)) ui.party = '';
    const noPhoto = all.filter(b => !b.isIssue && !b.isExp && !b.isMc && !b.photos.length).length;

    view.innerHTML = `
      <div class="toolbar ph-bar">
        <div id="phRange"></div>
        <div class="search">
          <svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
          <input class="input" id="phQ" placeholder="Bill no or supplier…" value="${esc(ui.q)}" />
        </div>
        <select class="select ph-sel" id="phParty"><option value="">All suppliers</option>${parties.map(([id, n]) => `<option value="${id}" ${String(id) === ui.party ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
        <select class="select ph-sel" id="phKind"><option value="">All bill types</option>${kinds.map(k => `<option value="${k}" ${k === ui.kind ? 'selected' : ''}>${esc(KL()[k] || k)}</option>`).join('')}</select>
        <div class="chips" id="phAcc">${[['no', 'Not accounted'], ['yes', 'Accounted'], ['', 'All']].map(([k, l]) => `<button type="button" class="chip ${ui.acc === k ? 'on' : ''}" data-acc="${k}">${l}</button>`).join('')}</div>
      </div>
      <div class="card ph-act">
        <span class="ph-count" id="phCount"></span>
        ${noPhoto ? `<a class="ph-miss" href="#/checker" title="Bills saved without a photo — see the Checker">${noPhoto} ${noPhoto === 1 ? 'bill' : 'bills'} without photo</a>` : ''}
        <span class="spacer"></span>
        <button type="button" class="btn sm primary" id="phExpAdd" title="Photo of a bill without GST: only the photo is kept, no entry">+ No-GST bill photo</button>
        <button type="button" class="btn sm" id="phAll">Select all</button>
        <button type="button" class="btn sm" id="phClr" hidden>Clear selection</button>
        <label class="ph-chk"><input type="checkbox" id="phMark" ${ui.markOnDl ? 'checked' : ''} /> Mark Accounted on download</label>
        <button type="button" class="btn sm" id="phJpg" disabled>Download JPG</button>
        <button type="button" class="btn sm" id="phPdf" disabled>Download PDF</button>
        <button type="button" class="btn sm" id="phAccBtn" disabled>Mark Accounted</button>
        <button type="button" class="btn sm" id="phUnacc" disabled>Remove mark</button>
      </div>
      <div class="ph-grid" id="phGrid"></div>
      <div class="ph-folder" id="phFolder" title="Drag bills here to mark them Accounted"><div class="pf-back"></div><div class="pf-paper"></div><div class="pf-front"><b>Accountant</b><small id="pfHint">Drag bills here</small></div></div>`;

    const reload = () => viewPhotos(view);
    PP.dateRange($('#phRange'), ui.range, (r) => { ui.range = r; save(); reload(); });
    $('#phQ').oninput = () => { ui.q = $('#phQ').value; save(); draw(); };
    $('#phParty').onchange = () => { ui.party = $('#phParty').value; save(); draw(); };
    $('#phKind').onchange = () => { ui.kind = $('#phKind').value; save(); draw(); };
    $('#phAcc').onclick = (e) => { const b = e.target.closest('[data-acc]'); if (!b) return; ui.acc = b.dataset.acc; save(); $('#phAcc').querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b)); draw(); };
    $('#phMark').onchange = () => { ui.markOnDl = $('#phMark').checked; save(); };
    $('#phAll').onclick = () => {
      const every = shown.length && shown.every(b => sel.has(b.id));
      shown.forEach(b => (every ? sel.delete(b.id) : sel.set(b.id, b)));
      draw();
    };
    $('#phExpAdd').onclick = () => addExpPhoto((ym) => {
      const [f, t] = range();
      if ((f && `${ym}-31` < f) || (t && `${ym}-01` > t)) { // saved outside the dates on screen → show that month
        const e = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
        ui.range = { preset: null, from: `${ym}-01`, to: `${ym}-${String(e).padStart(2, '0')}` };
      }
      reload();
    });
    $('#phClr').onclick = () => { sel = new Map(); draw(); };
    $('#phJpg').onclick = () => download('jpg');
    $('#phPdf').onclick = () => download('pdf');
    $('#phAccBtn').onclick = () => markAcc(chosen(), true);
    $('#phUnacc').onclick = () => markAcc(chosen(), false);
    $('#phGrid').onclick = (e) => {
      const g = e.target.closest('[data-grp]');
      if (g) { const grp = shown.filter(b => b.kind === g.dataset.grp), every = grp.every(b => sel.has(b.id)); grp.forEach(b => (every ? sel.delete(b.id) : sel.set(b.id, b))); draw(); return; }
      const c = e.target.closest('[data-sel]');
      if (c) { e.stopPropagation(); const id = Number(c.dataset.sel), b = shown.find(x => x.id === id); if (sel.has(id)) sel.delete(id); else if (b) sel.set(id, b); draw(); return; }
      const card = e.target.closest('[data-bill]');
      if (card) openLb(Number(card.dataset.bill), 0);
    };
    // drag a bill (or the selected bills) onto the Accountant folder → mark Accounted
    let dragList = [];
    const folder = $("#phFolder"), hint = $("#pfHint");
    $("#phGrid").addEventListener("dragstart", (e) => {
      const card = e.target.closest("[data-bill]"); if (!card) return;
      const b = shown.find(x => x.id === Number(card.dataset.bill)); if (!b || b.accounted_at) { e.preventDefault(); return; }
      dragList = (sel.has(b.id) ? chosen() : [b]).filter(x => !x.accounted_at);
      e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "pp-bill");
      folder.classList.add("ready"); hint.textContent = dragList.length > 1 ? `Drop ${dragList.length} bills` : "Drop here";
    });
    $("#phGrid").addEventListener("dragend", () => { folder.classList.remove("ready", "over"); hint.textContent = "Drag bills here"; });
    folder.addEventListener("dragover", (e) => { if (!dragList.length) return; e.preventDefault(); folder.classList.add("over"); });
    folder.addEventListener("dragleave", () => folder.classList.remove("over"));
    folder.addEventListener("drop", (e) => {
      e.preventDefault();
      const list = dragList; dragList = [];
      folder.classList.remove("ready", "over");
      if (!list.length) return;
      const fr = folder.getBoundingClientRect();
      list.slice(0, 6).forEach((b, i) => { // the cards fly into the folder
        const card = $("#phGrid").querySelector(`[data-bill="${b.id}"]`); if (!card) return;
        const r = card.getBoundingClientRect(), ghost = card.cloneNode(true);
        Object.assign(ghost.style, { position: "fixed", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px", margin: 0, zIndex: 120, pointerEvents: "none" });
        document.body.appendChild(ghost);
        ghost.animate([{ transform: "none", opacity: 1 }, { transform: `translate(${fr.left + fr.width / 2 - r.left - r.width / 2}px, ${fr.top + 20 - r.top - r.height / 2}px) scale(.12) rotate(${i % 2 ? 8 : -8}deg)`, opacity: .4 }],
          { duration: 450, delay: i * 70, easing: "cubic-bezier(.5,0,.7,.4)", fill: "forwards" }).finished.then(() => ghost.remove());
      });
      setTimeout(() => { folder.classList.add("gulp"); PP.sound?.("drop"); setTimeout(() => folder.classList.remove("gulp"), 500); }, 380);
      markAcc(list, true);
    });
    draw();
  }

  // grouped by bill type (Purchase, Hallmark, …), then supplier A→Z, then oldest first: same order on screen, in the viewer and in downloads
  const rank = (k) => { const i = (S.ref?.billKinds || []).indexOf(k); return i < 0 ? 99 : i; };
  const cmp = (a, b) => rank(a.kind) - rank(b.kind) || String(a.kind).localeCompare(String(b.kind)) ||
    String(a.party_name || '').localeCompare(String(b.party_name || ''), 'en', { sensitivity: 'base' }) ||
    String(a.bill_date || '').localeCompare(String(b.bill_date || '')) || a.id - b.id;
  const chosen = () => [...sel.values()].sort(cmp); // includes selected bills hidden by the current filters

  function draw() {
    const q = ui.q.trim().toLowerCase();
    shown = all.filter(b => b.photos.length &&
      (!ui.party || String(b.party_id) === ui.party) && (!ui.kind || b.kind === ui.kind) &&
      (!ui.acc || (ui.acc === 'yes') === !!b.accounted_at) &&
      (!q || `${b.bill_no} ${b.party_name || ''}`.toLowerCase().includes(q)));
    shown.sort(cmp);
    const nPh = shown.reduce((t, b) => t + b.photos.length, 0), ch = chosen();
    $('#phCount').innerHTML = `<b>${shown.length}</b> ${shown.length === 1 ? 'bill' : 'bills'} · ${nPh} ${nPh === 1 ? 'photo' : 'photos'}` +
      (ch.length ? ` · <span class="ph-selpill">${ch.length} selected</span>` : '');
    $('#phAll').textContent = shown.length && shown.every(b => sel.has(b.id)) ? 'Unselect these' : 'Select all';
    $('#phClr').hidden = !ch.length;
    ['#phJpg', '#phPdf', '#phAccBtn', '#phUnacc'].forEach(id => { $(id).disabled = !ch.length; });
    let lastKind = null;
    $('#phGrid').innerHTML = shown.map(b => {
      const p = b.photos[0], on = sel.has(b.id);
      let head = '';
      if (b.kind !== lastKind) {
        lastKind = b.kind;
        const grp = shown.filter(x => x.kind === b.kind), allOn = grp.every(x => sel.has(x.id));
        head = `<div class="ph-group"><b>${esc(KL()[b.kind] || b.kind)}</b><span class="dim">${grp.length} ${grp.length === 1 ? 'bill' : 'bills'}</span><button type="button" class="btn sm" data-grp="${esc(b.kind)}">${allOn ? 'Clear' : 'Select these'}</button></div>`;
      }
      return head + `<div class="ph-card ${on ? 'on' : ''}" data-bill="${b.id}" draggable="${b.accounted_at ? 'false' : 'true'}" title="Click to view${b.accounted_at ? '' : ' · drag to the Accountant folder'}">
        <div class="ph-img">${isPdf(p) ? '<span class="ph-pdf">PDF</span>' : `<img loading="lazy" src="${esc(tUrl(p))}" alt="" />`}
          <button type="button" class="ph-tick" data-sel="${b.id}" aria-label="Select" title="Select">${on ? '✓' : ''}</button>
          ${b.photos.length > 1 ? `<span class="ph-n">${b.photos.length} photos</span>` : ''}
          ${b.accounted_at ? `<span class="ph-acc" title="Accounted ${esc(fmtDate(b.accounted_at))}${b.accounted_by_name ? ' by ' + esc(b.accounted_by_name) : ''}">✓ ACCOUNTED</span>` : ''}
        </div>
        <div class="ph-meta">
          <div class="ph-no">${esc(b.bill_no)} <span class="ph-kind">${esc(KL()[b.kind] || b.kind)}</span></div>
          <div class="ph-party">${esc(b.party_name || '—')}</div>
          <div class="ph-row"><span>${esc(dOf(b))}</span><b>${amt(b)}</b></div>
        </div>
      </div>`;
    }).join('') || `<div class="card empty" style="grid-column:1/-1"><b>No photos here</b>${ui.acc === 'no' ? 'Every bill photo in this period is Accounted — or change the filters above.' : 'Change the filters above.'}</div>`;
  }

  // ── Accounted mark ──
  async function markAcc(list, on) {
    if (!list.length) return;
    try {
      const bl = list.filter(b => !b.isIssue && !b.isExp), il = list.filter(b => b.isIssue), xl = list.filter(b => b.isExp);
      const [rb, ri, rx] = await Promise.all([
        bl.length ? api('/bills/accounted', { method: 'POST', body: { ids: bl.map(b => b.id), accounted: on } }) : null,
        il.length ? api('/issues/accounted', { method: 'POST', body: { ids: il.map(b => b.iid), accounted: on } }) : null,
        xl.length ? api('/exp-photos/accounted', { method: 'POST', body: { ids: xl.map(b => b.eid), accounted: on } }) : null]);
      const r = rb || ri || rx;
      list.forEach(b => { b.accounted_at = r.accounted_at; b.accounted_by_name = r.accounted_by_name; });
      toast(`${list.length} ${list.length === 1 ? 'bill' : 'bills'} ${on ? 'marked Accounted' : 'unmarked'}`);
      sel = new Map();
      if (lb) drawLb();
      if ($('#phGrid')) draw();
    } catch (e) { toast(e.message, true); }
  }

  // ── Download ──
  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }
  const fileBase = (b) => [safe(b.bill_no), safe(b.party_name), b.bill_date].filter(Boolean).join('_');
  async function fetchBlob(u) {
    const res = await fetch(u, { mode: 'cors' });
    if (!res.ok) throw new Error('Could not download a photo (' + res.status + ')');
    return res.blob();
  }
  let jsPdfP = null;
  function loadJsPdf() {
    if (window.jspdf) return Promise.resolve(window.jspdf);
    return jsPdfP || (jsPdfP = new Promise((ok, bad) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
      s.onload = () => ok(window.jspdf);
      s.onerror = () => { jsPdfP = null; bad(new Error('Could not load the PDF maker — check the internet.')); };
      document.head.appendChild(s);
    }));
  }
  const imgOf = (blob) => new Promise((ok, bad) => {
    const url = URL.createObjectURL(blob), im = new Image();
    im.onload = () => { ok({ im, url }); };
    im.onerror = () => { URL.revokeObjectURL(url); bad(new Error('A photo could not be read')); };
    im.src = url;
  });

  async function download(kind, list) {
    list = list || chosen();
    if (!list.length) return;
    const btns = ['#phJpg', '#phPdf'].map(id => $(id)).filter(Boolean);
    btns.forEach(b => { b.disabled = true; });
    const busy = toastBusy(kind === 'pdf' ? 'Making PDF…' : 'Downloading…');
    try {
      if (kind === 'jpg') {
        for (const b of list) {
          for (let i = 0; i < b.photos.length; i++) {
            const u = b.photos[i], pdf = isPdf(u), sfx = b.photos.length > 1 ? `_${i + 1}` : '';
            saveBlob(await fetchBlob(pdf ? u : jUrl(u)), fileBase(b) + sfx + (pdf ? '.pdf' : '.jpg'));
          }
        }
      } else {
        const { jsPDF } = await loadJsPdf();
        const doc = new jsPDF({ unit: 'mm', format: 'a4' });
        let pages = 0, skipped = 0;
        for (const b of list) {
          for (const u of b.photos) {
            if (isPdf(u)) { skipped++; continue; }
            const { im, url } = await imgOf(await fetchBlob(jUrl(u)));
            const W = 210, H = 297, M = 8, head = 8;
            const r = Math.min((W - 2 * M) / im.naturalWidth, (H - 2 * M - head) / im.naturalHeight);
            const w = im.naturalWidth * r, h = im.naturalHeight * r;
            if (pages++) doc.addPage();
            doc.setFontSize(9);
            doc.text(`${b.isIssue ? 'Issue voucher ' : ''}${b.bill_no} · ${b.party_name || ''} · ${dOf(b)} · ${amt(b).replace('₹', 'Rs ')}`, M, M + 3);
            doc.addImage(im, 'JPEG', (W - w) / 2, M + head, w, h);
            URL.revokeObjectURL(url);
          }
        }
        if (!pages) throw new Error('The chosen bills only have PDF files — use Download JPG to get them.');
        const name = list.length === 1 ? fileBase(list[0]) : `Bill-photos_${list.length}-bills_${today()}`;
        saveBlob(doc.output('blob'), name + '.pdf');
        if (skipped) toast(`${skipped} PDF ${skipped === 1 ? 'file was' : 'files were'} left out of the PDF — use Download JPG for those.`);
      }
      if (ui.markOnDl) await markAcc(list.filter(b => !b.accounted_at), true);
    } catch (e) { toast(e.message, true); }
    finally { busy(); btns.forEach(b => { b.disabled = !chosen().length; }); }
  }
  function toastBusy(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('#toasts').appendChild(el);
    return () => el.remove();
  }

  // ── Viewer ──
  function openLb(billId, i) {
    const b = shown.find(x => x.id === billId);
    if (!b) return;
    lb = { b, i };
    let el = $('#phLb');
    if (!el) {
      el = document.createElement('div');
      el.id = 'phLb';
      el.className = 'ph-lb';
      document.body.appendChild(el);
      el.addEventListener('click', onLbClick);
    }
    el.hidden = false;
    document.addEventListener('keydown', onLbKey);
    drawLb();
  }
  function closeLb() {
    lb = null;
    const el = $('#phLb');
    if (el) { el.hidden = true; el.innerHTML = ''; }
    document.removeEventListener('keydown', onLbKey);
  }
  function step(d) {
    if (!lb) return;
    const { b } = lb;
    let i = lb.i + d;
    if (i >= 0 && i < b.photos.length) { lb.i = i; return drawLb(); }
    const k = shown.indexOf(b) + d;
    if (k < 0 || k >= shown.length) return;
    lb.b = shown[k];
    lb.i = d > 0 ? 0 : lb.b.photos.length - 1;
    drawLb();
  }
  function drawLb() {
    const { b, i } = lb, u = b.photos[i], k = shown.indexOf(b);
    $('#phLb').innerHTML = `
      <div class="ph-lb-top">
        <div class="ph-lb-t"><b>${esc(b.bill_no)}</b> · ${esc(b.party_name || '')} · ${esc(dOf(b))} · ${amt(b)}
          ${b.accounted_at ? '<span class="ph-acc static">✓ ACCOUNTED</span>' : ''}
          <span class="dim">· photo ${i + 1} of ${b.photos.length} · bill ${k + 1} of ${shown.length}</span></div>
        <div class="ph-lb-btns">
          ${b.isExp ? '<button type="button" class="btn sm" data-lb="del">Remove photo</button>' : `<a class="btn sm" href="${b.isIssue ? '#/issues' : '#/bills/' + b.id}" data-lb="open">${b.isIssue ? 'Open issues' : 'Open bill'}</a>`}
          <button type="button" class="btn sm" data-lb="crop" ${PP.canCrop(u) && !b.isIssue && !b.isExp ? '' : 'disabled'} title="Turn the photo or cut it down to just the bill (Original photo brings it back)">Crop / Rotate</button>
          <button type="button" class="btn sm" data-lb="jpg">Download</button>
          <button type="button" class="btn sm" data-lb="acc">${b.accounted_at ? 'Remove Accounted' : 'Mark Accounted'}</button>
          <button type="button" class="btn sm" data-lb="x" aria-label="Close">✕</button>
        </div>
      </div>
      <button type="button" class="ph-lb-nav l" data-lb="prev" aria-label="Previous" ${k === 0 && i === 0 ? 'disabled' : ''}>‹</button>
      <div class="ph-lb-img">${isPdf(u) ? `<iframe src="${esc(u)}" title="Bill PDF"></iframe>` : `<img src="${esc(jUrl(u))}" alt="Bill photo" />`}</div>
      <button type="button" class="ph-lb-nav r" data-lb="next" aria-label="Next" ${k === shown.length - 1 && i === b.photos.length - 1 ? 'disabled' : ''}>›</button>`;
  }
  function onLbClick(e) {
    const a = e.target.closest('[data-lb]');
    if (!a) { if (e.target.id === 'phLb' || e.target.classList.contains('ph-lb-img')) closeLb(); return; }
    const k = a.dataset.lb;
    if (k === 'x' || k === 'open') return closeLb();
    if (k === 'prev') return step(-1);
    if (k === 'next') return step(1);
    if (k === 'jpg') return download('jpg', [lb.b]);
    if (k === 'crop') return cropShown();
    if (k === 'del') return delExp(lb.b);
    if (k === 'acc') return markAcc([lb.b], !lb.b.accounted_at);
  }
  // ── No-GST expense bill photo: date + optional note + photos. No bill entry, no ledger. ──
  function addExpPhoto(done) {
    let saved = 0, poll = null, lastYm = '';
    PP.modal(`<div style="display:flex;align-items:center;justify-content:space-between;gap:10px"><h2 style="margin:0">No-GST bill photos</h2><button type="button" class="btn sm" id="xpX" aria-label="Close" title="Close">✕</button></div>
      <p class="dim" style="margin:0 0 10px">Only the photo is kept. Each photo = one bill.</p>
      <div class="field"><label>Month</label><input class="input" type="month" id="xpMonth" value="${esc(today().slice(0, 7))}" /></div>
      <div class="field" style="margin-top:10px"><label>Note (optional)</label><input class="input" id="xpNote" maxlength="120" placeholder="Shop / what for" /></div>
      <div class="field" style="margin-top:10px"><label>From this PC</label><div style="display:flex;align-items:center;gap:10px"><label class="btn sm" for="xpFiles">📁 Choose photos</label><span class="dim" id="xpPicked">No photos picked</span></div><input type="file" id="xpFiles" accept="image/*,application/pdf" multiple hidden /></div>
      <label class="mini-check" style="margin-top:6px;display:inline-flex"><input type="checkbox" id="xpOne" /> All these photos are one bill</label>
      <div style="margin-top:12px"><button type="button" class="btn sm" id="xpQr">📱 Phone: scan one QR for all bills</button></div>
      <div class="qr-box hidden" id="xpQrBox" style="margin-top:10px"><div id="xpQrCode"></div><div class="dim" style="margin-top:8px">Scan once, then take every bill photo. Each one saves here.</div></div>
      <div class="dim" id="xpMsg" style="margin-top:8px;min-height:18px"></div>
      <div class="modal-actions"><button class="btn" id="mNo">Done</button><button class="btn primary" id="mOk">Save PC photos</button></div>`);
    const msg = (t) => { const el = $('#xpMsg'); if (el) el.textContent = t; };
    const close = () => { clearInterval(poll); PP.closeModal(); if (saved) done(lastYm); };
    const saveOne = async (photos) => {
      const ym = $('#xpMonth').value;
      if (!/^d{4}-d{2}$/.test(ym)) throw new Error('Pick the month.');
      const date = ym === today().slice(0, 7) ? today() : `${ym}-01`; lastYm = ym;
      await api('/exp-photos', { method: 'POST', body: { firm: S.firm, date, note: $('#xpNote').value.trim(), photos } });
      saved++; msg(`✓ ${saved} No-GST ${saved === 1 ? 'bill' : 'bills'} saved`);
    };
    $('#mNo').onclick = close;
    $('#xpX').onclick = close;
    const picked = () => { const n = $('#xpFiles').files.length; $('#xpPicked').textContent = n ? `${n} ${n === 1 ? 'photo' : 'photos'} picked` : 'No photos picked'; };
    $('#xpFiles').onchange = picked;
    $('#mOk').onclick = async () => {
      const files = [...$('#xpFiles').files];
      if (!files.length) return msg('Pick the photos, or use the phone QR.');
      $('#mOk').disabled = true;
      try {
        const urls = [];
        for (const [n, f] of files.entries()) {
          msg(`Uploading ${n + 1} of ${files.length}…`);
          const fd = new FormData(); fd.append('firm', S.firm); fd.append('photo', f, f.name);
          const r = await fetch('/purchase-pro/api/photos', { method: 'POST', body: fd, credentials: 'same-origin' });
          const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Upload failed');
          urls.push(d.url);
        }
        if ($('#xpOne').checked) await saveOne(urls); else for (const u of urls) await saveOne([u]);
        $('#xpFiles').value = ''; picked();
      } catch (e) { msg('⚠ ' + e.message); }
      $('#mOk').disabled = false;
    };
    $('#xpQr').onclick = async () => {
      try {
        const ym = $('#xpMonth').value;
        if (!/^\d{4}-\d{2}$/.test(ym)) return msg('Pick the month.');
        await PP.loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js');
        // the server saves every phone photo itself, even if this box is closed
        const sess = await api('/exp-photos/session', { method: 'POST', body: { firm: S.firm, ym, note: $('#xpNote').value.trim() } });
        $('#xpQrCode').innerHTML = '';
        new window.QRCode($('#xpQrCode'), { text: location.origin + sess.url, width: 180, height: 180 });
        $('#xpQrBox').classList.remove('hidden'); $('#xpQr').disabled = true;
        $('#xpMonth').disabled = true; $('#xpNote').disabled = true; lastYm = ym; // fixed for this QR
        let busy = false, qrSaved = 0;
        poll = setInterval(async () => {
          if (!$('#xpQrBox') || !$('#modalBackdrop').classList.contains('open')) { clearInterval(poll); if (saved) done(lastYm); return; } // box closed another way
          if (busy) return; busy = true;
          try {
            const r = await api('/exp-photos/session/' + sess.token);
            if (r.saved > qrSaved) { saved += r.saved - qrSaved; qrSaved = r.saved; msg(`✓ ${saved} No-GST ${saved === 1 ? 'bill' : 'bills'} saved`); }
            if (r.expired) { clearInterval(poll); msg(`QR expired — ${saved} saved. Press the QR button again for more.`); $('#xpQr').disabled = false; $('#xpMonth').disabled = false; $('#xpNote').disabled = false; }
          } catch (e) { msg('⚠ ' + e.message); }
          busy = false;
        }, 2500);
      } catch (e) { msg('⚠ ' + e.message); }
    };
  }
  async function delExp(b) {
    closeLb(); // the viewer sits above the confirm box
    if (!(await PP.confirmBox({ title: 'Remove this photo?', text: 'The No-GST bill photo will be removed.', okText: 'Remove', danger: true }))) return;
    try {
      await api(`/exp-photos/${b.eid}`, { method: 'DELETE' });
      all = all.filter(x => x !== b); sel.delete(b.id); draw(); toast('Photo removed.');
    } catch (e) { toast(e.message, true); }
  }

  // Crop the photo on screen and save it on the bill straight away (a crop step in the
  // Cloudinary link — nothing new is uploaded, the original stays and can be brought back).
  async function cropShown() {
    if (!lb) return;
    const { b, i } = lb, u = b.photos[i];
    document.removeEventListener('keydown', onLbKey); // Esc closes the crop box, not the viewer
    const url = await PP.cropPhoto(u);
    if (lb) document.addEventListener('keydown', onLbKey);
    if (!url || url === u) return;
    const photos = b.photos.slice(); photos[i] = url;
    try {
      const saved = await api(`/bills/${b.id}/photos`, { method: 'PATCH', body: { photos } });
      b.photos = saved.photos || photos;
      toast('Photo cropped and saved.');
      if (lb) drawLb();
      if ($('#phGrid')) draw();
    } catch (e) { toast(e.message, true); }
  }
  function onLbKey(e) {
    if (e.key === 'Escape') closeLb();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  }
  window.addEventListener('hashchange', closeLb);

  PP.views.photos = viewPhotos;
  PP.addExpPhoto = addExpPhoto; // also opened from the bill form's photo area
})();
