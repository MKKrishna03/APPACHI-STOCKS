// Purchase Pro — "Looks unusual": entries that are probably a typing mistake,
// a duplicate, or worth a second look. Rules only (no AI guessing), so every
// alarm says exactly why. Shown as a Checker tab; a false alarm is cleared
// with the Verified tick like every other check.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const rs = (n) => '₹' + r2(n).toLocaleString('en-IN');
const gm = (n) => r3(n).toLocaleString('en-IN', { minimumFractionDigits: 3, maximumFractionDigits: 3 }) + ' g';
const days = (a, b) => Math.abs(Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000));
const median = (a) => { const s = a.slice().sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const billNo = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
const gstOf = (b) => (Number(b.cgst) || 0) + (Number(b.sgst) || 0) + (Number(b.igst) || 0);
const KL = { PURCHASE: 'Purchase', EXPENSE: 'Expense', HALLMARK: 'Hallmark', LABOUR: 'Labour', CREDIT_NOTE: 'Credit note', DEBIT_NOTE: 'Debit note' };
const HOME = '33'; // Tamil Nadu

// by: Map(party_id → entries), c: computeParty result per party (for weight balance)
function findUnusual({ by, parties, today, computeParty }) {
  const out = [];
  const add = (rule, id, pid, date, what, detail, href) => out.push({ id: `${rule}:${id}`, rule, party_id: pid, party_name: parties.get(pid)?.name || '—', date, what, detail, href });

  for (const [pid, e] of by) {
    const p = parties.get(pid) || {};
    const bills = e.bills.slice().sort((a, b) => (a.bill_date < b.bill_date ? -1 : a.bill_date > b.bill_date ? 1 : a.id - b.id));
    const label = (b) => `${KL[b.kind] || b.kind} bill ${b.bill_no}`;

    // 1. Same bill number entered twice
    const seen = new Map();
    for (const b of bills) {
      const k = b.kind + '|' + billNo(b.bill_no);
      if (!billNo(b.bill_no)) continue;
      if (seen.has(k)) { const o = seen.get(k); add('dup_bill', b.id, pid, b.bill_date, 'Bill entered twice?', `${label(b)} ${rs(b.net)} — same bill no as the one on ${o.bill_date} (${rs(o.net)})`, `#/bill/${b.id}`); }
      else seen.set(k, b);
    }

    // 2. Same payment twice (same amount within 3 days)
    const pays = e.payments.filter(x => x.direction === 'PAID').sort((a, b) => (a.pay_date < b.pay_date ? -1 : a.pay_date > b.pay_date ? 1 : a.id - b.id));
    for (let i = 1; i < pays.length; i++) for (let j = i - 1; j >= 0; j--) {
      if (days(pays[j].pay_date, pays[i].pay_date) > 3) break;
      if (Math.abs(pays[i].amount - pays[j].amount) < 0.01 && pays[i].amount >= 1000) { add('dup_pay', pays[i].id, pid, pays[i].pay_date, 'Payment entered twice?', `${rs(pays[i].amount)} on ${pays[i].pay_date} — same amount paid on ${pays[j].pay_date}${pays[i].reference && pays[i].reference === pays[j].reference ? ' (same reference)' : ''}`, `#/payments/${pays[i].id}`); break; }
    }

    // 2b. Cash over ₹10,000 to this party in one day (income tax 40A(3): not allowed as expense)
    const cashDay = {};
    for (const x of pays) {
      let parts = []; try { parts = JSON.parse(x.parts || '[]'); } catch {}
      const cash = parts.length ? parts.filter(q => q.mode === 'CASH').reduce((t, q) => t + (Number(q.amount) || 0), 0) : (x.mode === 'CASH' ? Number(x.amount) || 0 : 0);
      if (cash > 0) (cashDay[x.pay_date] = cashDay[x.pay_date] || { cash: 0, ids: [] }).cash += cash, cashDay[x.pay_date].ids.push(x.id);
    }
    for (const [d, v] of Object.entries(cashDay)) if (v.cash > 10000) add('cash_limit', `${pid}:${d}`, pid, d, 'Cash over ₹10,000 in a day', `${rs(v.cash)} paid in cash on ${d} — over ₹10,000 to one party in a day is not allowed as expense (Section 40A(3))`, `#/payments/${v.ids[0]}`);

    // 3. Big round-off on a payment
    for (const x of pays) if (Math.abs(Number(x.round_off) || 0) > 100) add('round_off', x.id, pid, x.pay_date, 'Big round-off', `Payment ${rs(x.amount)} has round-off ${rs(x.round_off)}`, `#/payments/${x.id}`);

    // 4. GST type does not fit the supplier's state; CGST ≠ SGST
    const sc = p.state_code || (p.gstin ? String(p.gstin).slice(0, 2) : null);
    for (const b of bills) {
      const cs = (Number(b.cgst) || 0) + (Number(b.sgst) || 0), ig = Number(b.igst) || 0;
      if (sc === HOME && ig > 0) add('gst_type', b.id, pid, b.bill_date, 'IGST for a Tamil Nadu supplier', `${label(b)}: IGST ${rs(ig)} — should be CGST + SGST`, `#/bill/${b.id}`);
      else if (sc && sc !== HOME && cs > 0) add('gst_type', b.id, pid, b.bill_date, 'CGST/SGST for an other-state supplier', `${label(b)}: CGST+SGST ${rs(cs)} — should be IGST (state ${sc})`, `#/bill/${b.id}`);
      else if (Math.abs((Number(b.cgst) || 0) - (Number(b.sgst) || 0)) > 1) add('gst_split', b.id, pid, b.bill_date, 'CGST and SGST differ', `${label(b)}: CGST ${rs(b.cgst)} vs SGST ${rs(b.sgst)}`, `#/bill/${b.id}`);
    }

    // 5. GST charged but the supplier has no GSTIN (one alarm per supplier)
    const gstBills = bills.filter(b => gstOf(b) > 0);
    if (!p.gstin && gstBills.length) { const last = gstBills[gstBills.length - 1]; add('no_gstin', pid, pid, last.bill_date, 'GST paid, no GSTIN', `${gstBills.length} bill(s) with GST ${rs(gstBills.reduce((s, b) => s + gstOf(b), 0))} — add the supplier's GSTIN or the GST can't be claimed`, `#/suppliers/${pid}`); }

    // 6. GST % different from this supplier's usual % (needs 3+ GST bills of that kind)
    for (const kind of Object.keys(KL)) {
      const list = gstBills.filter(b => b.kind === kind && b.taxable > 0);
      if (list.length < 3) continue;
      const pct = (b) => Math.round(gstOf(b) / b.taxable * 1000) / 10; // 1 decimal
      const count = new Map(); for (const b of list) count.set(pct(b), (count.get(pct(b)) || 0) + 1);
      const [usual, n] = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
      if (n < 2) continue;
      for (const b of list) if (Math.abs(pct(b) - usual) > 0.3) add('gst_pct', b.id, pid, b.bill_date, 'GST % not usual', `${label(b)}: GST ${pct(b)}% — this supplier is usually ${usual}%`, `#/bill/${b.id}`);
    }

    // 7. (Rate-per-gram check removed on purpose — rates move too much to judge.)

    // 8. Bill amount far above this supplier's normal (3× the median, 4+ bills of that kind)
    for (const kind of Object.keys(KL)) {
      const list = bills.filter(b => b.kind === kind && b.net > 0);
      if (list.length < 4) continue;
      for (const b of list) {
        const m = median(list.filter(o => o !== b).map(o => o.net));
        if (m > 0 && b.net > 3 * m && b.net - m > 10000) add('amount', b.id, pid, b.bill_date, 'Amount much bigger than usual', `${label(b)}: ${rs(b.net)} — this supplier's bills are usually ~${rs(m)}. Extra zero?`, `#/bill/${b.id}`);
      }
    }

    // 9. Dated in the future
    for (const b of bills) if (b.bill_date > today) add('future', 'b' + b.id, pid, b.bill_date, 'Future date', `${label(b)} is dated ${b.bill_date}`, `#/bill/${b.id}`);
    for (const x of e.payments) if (x.pay_date > today) add('future', 'p' + x.id, pid, x.pay_date, 'Future date', `Payment ${rs(x.amount)} is dated ${x.pay_date}`, `#/payments/${x.id}`);
    for (const i of e.issues) if (i.issue_date > today) add('future', 'i' + i.id, pid, i.issue_date, 'Future date', `Issue ${i.issue_no} is dated ${i.issue_date}`, '#/issues');

    // 11. GST % impossible for the taxable value → amount typed wrong (e.g. rate per Kg × weight in grams)
    for (const b of bills) {
      const g = gstOf(b), t = Number(b.taxable) || 0;
      if (!(g > 0 && t > 0)) continue;
      const pct = g / t * 100;
      if (pct < 0.2 || pct > 30) add('gst_vs_amount', b.id, pid, b.bill_date, 'Amount and GST don\'t fit', `${label(b)}: taxable ${rs(t)} but GST only ${rs(g)} (${pct < 0.01 ? '<0.01' : r2(pct)}%) — amount typed wrong? (rate per Kg × grams gives 1000× too much)`, `#/bill/${b.id}`);
    }

    // 12–14. Labour bills vs the issue vouchers they close
    const issById = new Map(e.issues.map(i => [Number(i.id), i]));
    const ids = (b) => { try { return JSON.parse(b.issue_ids || '[]').map(Number); } catch { return []; } };
    for (const b of bills.filter(x => x.kind === 'LABOUR' && Number(x.is_mc) !== 1)) {
      const linked = ids(b).map(id => issById.get(id)).filter(Boolean);
      const net = Number(b.net_wt) || 0, iw = Number(b.issue_wt) || 0;
      const w = iw > net ? iw : net;
      if (!linked.length) {
        if (net > 0 && e.issues.length) add('labour_no_issue', b.id, pid, b.bill_date, 'Labour bill closes no issue', `${label(b)} (${gm(net)}) is not ticked against any issue voucher — tick the issues it brings back`, `#/bill/${b.id}`);
        continue;
      }
      const sum = linked.reduce((s, i) => s + (Number(i.net_wt) || 0), 0);
      if (Math.abs(w - sum) > 0.0005) {
        // which of this worker's issues add up to the bill weight? (only when exactly one set fits)
        const pool = e.issues.slice().sort((x, y) => (x.issue_date < y.issue_date ? -1 : x.issue_date > y.issue_date ? 1 : x.id - y.id)).filter(i => i.issue_date <= b.bill_date && days(i.issue_date, b.bill_date) <= 120).slice(-18);
        let fit = null, n = 0;
        for (let m = 1; m < (1 << pool.length) && n < 2; m++) {
          let s = 0; for (let k = 0; k < pool.length; k++) if (m & (1 << k)) s += Number(pool[k].net_wt) || 0;
          if (Math.abs(s - w) < 0.0005) { n++; fit = m; }
        }
        const sugg = n === 1 ? ` Matches ${pool.filter((_, k) => fit & (1 << k)).map(i => i.issue_no).join(' + ')}.` : '';
        const hint = w < sum && !(iw > net) ? ' If the bill prints "Issue Wt … Less: Wastage", enter the Issue wt.' : '';
        add('labour_wt', b.id, pid, b.bill_date, 'Bill weight ≠ ticked issues', `${label(b)}: ${iw > net ? 'issue wt' : 'net wt'} ${gm(w)} but ticked issues (${linked.map(i => i.issue_no).join(', ')}) = ${gm(sum)} — ${gm(Math.abs(w - sum))} ${w < sum ? 'short' : 'extra'}.${sugg}${hint}`, `#/bill/${b.id}`);
      }
      if (iw > net && (iw - net) / iw > 0.3) add('wastage_high', b.id, pid, b.bill_date, 'Wastage looks high', `${label(b)}: wastage ${gm(iw - net)} = ${r2((iw - net) / iw * 100)}% of issue wt ${gm(iw)}`, `#/bill/${b.id}`);
    }

    // 15. TDS % higher than any TDS rate on these bills (1% / 2% / 0.1%)
    for (const b of bills) {
      const t = Number(b.taxable) || 0, d = Number(b.tds) || 0;
      if (d > 0 && t > 0 && d / t * 100 > 2.5 && d > 10) add('tds_high', b.id, pid, b.bill_date, 'TDS looks too high', `${label(b)}: TDS ${rs(d)} is ${r2(d / t * 100)}% of taxable ${rs(t)}`, `#/bill/${b.id}`);
    }

    // 10. More weight received back than was ever issued
    if (e.issues.length || e.receipts.length) {
      const c = computeParty(e, today);
      if (c.weight < -0.0005 && !(e.opening && e.opening.weight < 0)) {
        const last = [...e.receipts.map(r => r.receipt_date), ...e.bills.filter(b => b.kind === 'LABOUR').map(b => b.bill_date)].sort().pop() || today;
        add('excess_wt', pid, pid, last, 'Received more weight than issued', `${gm(-c.weight)} more received back than issued — an issue voucher missing, or weight typed wrong?`, `#/ledger/${pid}`);
      }
    }
  }
  return out;
}

module.exports = { findUnusual };
