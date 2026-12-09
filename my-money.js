// My Money (/money.html) — personal tracker for employee 74 ONLY (not other owners, not the admin login).
//   Salary    : from Payroll (staff-data for that month, take-home before advance)
//   Incentive : from Monthly Incentive (updates each day sales are uploaded)
//   Entries   : own extra income, expenses and savings (to a goal)
//   Reminders : monthly or one-time dues → phone notification at 9 AM on the day (and the day before)
//   Daily     : 9 PM phone update — today's incentive, month so far, spent, left
const pad = (n) => String(n).padStart(2, '0');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function registerMoney({ app, db, fetchPayroll, PAYROLL_BASE_URL, pushToAlias, nowISTParts }) {
  const BASE = '/api/admin/money';
  const SALES_INCENTIVE_ON = false; // sales (Monthly Incentive) not active yet — set true when the owner says it's on
  const ME = '74'; // the only login that can open it; also the Payroll ID used
  app.use(BASE, (req, res, next) => (String(req.session?.userId) === ME ? next() : res.status(403).json({ error: 'Private page.' })));
  // notifications only to employee 74's own phone
  async function pushToOwner(msg) {
    const r = await db.execute({ sql: 'SELECT name, alias_name FROM employees WHERE id = ?', args: [Number(ME)] }).catch(() => ({ rows: [] }));
    const names = new Set(); r.rows.forEach(e => { if (e.alias_name) names.add(e.alias_name); if (e.name) names.add(e.name); });
    for (const a of names) await pushToAlias(a, msg).catch(() => {});
  }

  async function init() {
    await db.batch([
      `CREATE TABLE IF NOT EXISTS mm_settings (k TEXT PRIMARY KEY, v TEXT)`,
      `CREATE TABLE IF NOT EXISTS mm_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, type TEXT NOT NULL,
        category TEXT, amount REAL NOT NULL, note TEXT, goal_id INTEGER, created_at TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS mm_entries_date ON mm_entries (date)`,
      `CREATE TABLE IF NOT EXISTS mm_goals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, target REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mm_reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0,
        repeat TEXT NOT NULL DEFAULT 'MONTHLY', due_day INTEGER, due_date TEXT, active INTEGER NOT NULL DEFAULT 1, last_sent TEXT, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mm_loans (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, total REAL NOT NULL DEFAULT 0, emi REAL NOT NULL DEFAULT 0,
        due_day INTEGER, note TEXT, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mm_loan_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, loan_id INTEGER NOT NULL, n INTEGER NOT NULL, due_date TEXT NOT NULL,
        amount REAL NOT NULL, paid_at TEXT, reminded TEXT)`,
      `CREATE INDEX IF NOT EXISTS mm_loan_rows_loan ON mm_loan_rows (loan_id, n)`,
    ], 'write');
    // ongoing = no end (e.g. house rent): next month's row is added by itself
    try { await db.execute('ALTER TABLE mm_loans ADD COLUMN ongoing INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
    // every = months between dues (1 rent/cable, 2 EB/gas, 3 recharge/LIC)
    try { await db.execute('ALTER TABLE mm_loans ADD COLUMN every INTEGER NOT NULL DEFAULT 1'); } catch (_) {}
    // or a fixed number of days between dues (phone recharges: 84 days)
    try { await db.execute('ALTER TABLE mm_loans ADD COLUMN every_days INTEGER'); } catch (_) {}
    try { await db.execute('ALTER TABLE mm_loans ADD COLUMN category TEXT'); } catch (_) {}
    try { await db.execute('ALTER TABLE mm_loan_rows ADD COLUMN pay_mode TEXT'); } catch (_) {}
    // house rent counts as an EMI
    try { await db.execute("UPDATE mm_loans SET category = 'EMI' WHERE UPPER(name) LIKE '%RENT%' AND COALESCE(category, '') <> 'EMI'"); } catch (_) {}
    // which money pays it: CASH (withdrawn on salary day) or BANK (paid from Mom's account)
    try { await db.execute("ALTER TABLE mm_loans ADD COLUMN account TEXT NOT NULL DEFAULT 'BANK'"); } catch (_) {}
    // one-time: bring back MY RECHARGE (deleted by mistake on 2026-11-30)
    try {
      const done = await db.execute({ sql: 'SELECT v FROM mm_settings WHERE k = ?', args: ['restored_my_recharge'] });
      if (!done.rows.length) {
        const ex = await db.execute({ sql: "SELECT id FROM mm_loans WHERE UPPER(name) = 'MY RECHARGE'", args: [] });
        if (!ex.rows.length) {
          const r = await db.execute({ sql: 'INSERT INTO mm_loans (name, total, emi, due_day, note, created_at, ongoing, every, every_days, category, account) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            args: ['MY RECHARGE', 0, 900, 11, null, new Date().toISOString(), 1, 3, 84, 'Recharge', 'LITE'] });
          await db.execute({ sql: 'INSERT INTO mm_loan_rows (loan_id, n, due_date, amount) VALUES (?,?,?,?)', args: [Number(r.lastInsertRowid), 1, '2026-12-11', 900] });
        }
        await db.execute({ sql: 'INSERT INTO mm_settings (k, v) VALUES (?, ?)', args: ['restored_my_recharge', '1'] });
      }
    } catch (e) { console.error('[MONEY] restore recharge:', e.message); }
    // which account an entry came from / went to: CUB, MOM or CASH
    try { await db.execute('ALTER TABLE mm_entries ADD COLUMN account TEXT'); } catch (_) {}
    // money that comes in every month by itself (e.g. govt scheme ₹1000 on the 15th)
    await db.execute(`CREATE TABLE IF NOT EXISTS mm_recurring (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, amount REAL NOT NULL,
      day INTEGER NOT NULL, from_month TEXT NOT NULL, created_at TEXT NOT NULL)`);
    // shopping list: things to buy, by priority; ticked when bought (date + price)
    await db.execute(`CREATE TABLE IF NOT EXISTS mm_wish (id INTEGER PRIMARY KEY AUTOINCREMENT, priority INTEGER NOT NULL, name TEXT NOT NULL,
      estimate REAL NOT NULL DEFAULT 0, bought_on TEXT, price REAL, created_at TEXT NOT NULL)`);
    // lend & borrow: LENT = they owe me, BORROWED = I owe them; part payments in mm_lend_pay
    await db.batch([
      `CREATE TABLE IF NOT EXISTS mm_lend (id INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL,
        date TEXT NOT NULL, due_date TEXT, note TEXT, reminded TEXT, created_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS mm_lend_pay (id INTEGER PRIMARY KEY AUTOINCREMENT, lend_id INTEGER NOT NULL, amount REAL NOT NULL, date TEXT NOT NULL, created_at TEXT NOT NULL)`,
    ], 'write');
    try { await db.execute("ALTER TABLE mm_lend_pay ADD COLUMN account TEXT NOT NULL DEFAULT 'CASH'"); } catch (_) {}
    await db.execute(`CREATE TABLE IF NOT EXISTS mm_upcoming (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, amount REAL NOT NULL,
      due_date TEXT NOT NULL, start_date TEXT NOT NULL, account TEXT NOT NULL DEFAULT 'CASH', paid_at TEXT, created_at TEXT NOT NULL)`);
  }

  async function getSet(k) { const r = await db.execute({ sql: 'SELECT v FROM mm_settings WHERE k = ?', args: [k] }); return r.rows[0]?.v ?? null; }
  async function setSet(k, v) { await db.execute({ sql: 'INSERT INTO mm_settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', args: [k, v] }); }

  // ── Payroll + incentive, cached (current month 10 min, past months 6 h) ──
  const cache = new Map();
  const today = () => nowISTParts().date;
  async function cached(key, month, fn) {
    const ttl = month === today().slice(0, 7) ? 10 * 60000 : 6 * 3600000;
    const c = cache.get(key);
    if (c && Date.now() - c.at < ttl) return c.v;
    const v = await fn();
    cache.set(key, { at: Date.now(), v });
    return v;
  }
  async function salaryOf(month, pid) {
    if (!pid) return null;
    return cached(`s|${month}|${pid}`, month, async () => {
      try {
        const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/staff-data?month=${month}&employee_id=${encodeURIComponent(pid)}`, { signal: AbortSignal.timeout(40000) });
        if (!r.ok) return null;
        const d = await r.json();
        return { gross: r2(d.gross_pay), net: r2(d.net_salary), lop_days: d.lop_days || 0, lop: r2(d.lop_amount), pf: r2(d.pf_ee), esic: r2(d.esic_ip), advance: r2(d.advance), take_home: r2((d.net_salary || 0) - (d.advance || 0)), last_day: d.last_filled_date || null,
          earned: r2((Number(d.available_salary) || 0) + (Number(d.advance) || 0)), present_days: Number(d.present_days) || 0,
          extra_days: Number(d.leave_incentive_days) || 0, extra_amt: r2(d.leave_incentive_amount), perm_days: Number(d.permission_incentive_days) || 0, perm_amt: r2(d.permission_incentive_amount) };
      } catch { return null; }
    });
  }
  // Incentive = extra working days + permission timing (from Payroll) + sales incentive (only when switched on)
  async function incentiveOf(month, pid) {
    const [sal, sales] = await Promise.all([salaryOf(month, pid), SALES_INCENTIVE_ON ? salesIncOf(month, pid) : null]);
    if (!sal && !sales) return null;
    const extra = sal ? sal.extra_amt : 0, perm = sal ? sal.perm_amt : 0, s = sales ? sales.total : 0;
    return { total: r2(extra + perm + s), extra: { days: sal ? sal.extra_days : 0, amount: extra }, perm: { days: sal ? sal.perm_days : 0, amount: perm },
      sales: sales ? s : null, days: sales ? sales.days : [], result: sales ? sales.result : 'OK' };
  }
  async function salesIncOf(month, pid) {
    if (!pid) return null;
    return cached(`i|${month}|${pid}`, month, async () => {
      try {
        const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/incentive/calc?month=${month}`, { signal: AbortSignal.timeout(40000) });
        if (!r.ok) return null;
        const d = await r.json();
        const me = (d.staff || []).find(x => String(x.employee_id).trim() === String(pid).trim());
        if (!me) return { total: 0, days: [], result: 'NOT_LISTED' };
        return { total: r2(me.total), gold: r2(me.gold_total), silver: r2(me.silver_total), days: me.days || [], result: me.result };
      } catch { return null; }
    });
  }

  const monthRange = (m) => { const [y, mo] = m.split('-').map(Number); const end = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return [`${m}-01`, `${m}-${pad(end)}`]; };
  async function entriesOf(month) {
    const [a, b] = monthRange(month);
    const r = await db.execute({ sql: 'SELECT * FROM mm_entries WHERE date >= ? AND date <= ? ORDER BY date DESC, id DESC', args: [a, b] });
    return r.rows.map(x => ({ ...x, amount: Number(x.amount) }));
  }
  async function recurringOf(month) {
    const r = await db.execute({ sql: 'SELECT * FROM mm_recurring WHERE from_month <= ? ORDER BY day', args: [month] });
    // counted only once its day has come (Nov scheme counts from 15 Nov, not before)
    const t = today();
    return r.rows.map(x => ({ id: Number(x.id), name: x.name, amount: Number(x.amount), day: Number(x.day),
      credited: month < t.slice(0, 7) || (month === t.slice(0, 7) && Number(t.slice(8, 10)) >= Number(x.day)) }));
  }
  function totals(entries, sal, inc, emi = 0, rec = [], emiPaid = 0, lendNet = 0) {
    const sum = (t) => r2(entries.filter(e => e.type === t).reduce((s, e) => s + e.amount, 0));
    const other = r2(sum('INCOME') + rec.filter(x => x.credited).reduce((s, x) => s + x.amount, 0)), spent = sum('EXPENSE'), saved = sum('SAVING');
    const salary = sal ? sal.take_home : 0, incentive = inc ? inc.total : 0;
    const income = r2(salary + incentive + other);
    return { salary, incentive, other, income, spent, saved, emi: r2(emi), left: r2(income - spent - saved - emi + lendNet), lend_net: r2(lendNet),
      // actual = money in hand now: only the dues already paid are taken off
      emi_paid: r2(emiPaid), in_hand: r2(income - spent - saved - emiPaid + lendNet) };
  }

  const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const ok = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { res.status(500).json({ error: e.message }); } };

  app.get(BASE + '/roster', ok(async (_req, res) => {
    const r = await fetchPayroll(`${PAYROLL_BASE_URL}/api/employees`, { signal: AbortSignal.timeout(25000) });
    if (!r.ok) return res.status(502).json({ error: 'Payroll not reachable' });
    res.json((await r.json()).map(e => ({ id: e.employee_id, name: e.alias_name || e.employee_name, status: e.status })));
  }));
  app.post(BASE + '/me', ok(async (req, res) => {
    const id = String(req.body?.payroll_id || '').trim();
    if (!id) return res.status(400).json({ error: 'Pick your name.' });
    await setSet('payroll_id', id); cache.clear();
    res.json({ ok: true });
  }));

  // Each month's income pays the NEXT month: Nov income → Dec EMIs, expenses and savings.
  const nextMonth = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${pad(mo + 1)}`; };
  const prevMonth = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${pad(mo - 1)}`; };
  // income month being spent now = last month (on 1 Dec: Nov income → Dec); this month's salary builds up separately
  const incomeMonthNow = () => prevMonth(today().slice(0, 7));
  async function flowEntries(month) {
    const [a, b] = await Promise.all([entriesOf(month), entriesOf(nextMonth(month))]);
    // a gift (e.g. mom's ₹2000 in the first week) is spent in the month it comes, like the govt scheme
    const gift = (e) => e.type === 'INCOME' && e.category === 'Gift';
    return [...b.filter(e => e.type !== 'INCOME' || gift(e)), ...a.filter(e => e.type === 'INCOME' && !gift(e))];
  }

  app.get(BASE + '/month', ok(async (req, res) => {
    const month = String(req.query.month || incomeMonthNow());
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: 'Bad month' });
    const pay = nextMonth(month);
    const pid = (await getSet('payroll_id')) || ME;
    const [sal, inc, entries, goals, saved, rem, loans, rec, bSal, bInc, lend] = await Promise.all([
      salaryOf(month, pid), incentiveOf(month, pid), flowEntries(month),
      db.execute('SELECT * FROM mm_goals ORDER BY id'),
      db.execute("SELECT goal_id, SUM(amount) s FROM mm_entries WHERE type = 'SAVING' AND goal_id IS NOT NULL GROUP BY goal_id"),
      db.execute('SELECT * FROM mm_reminders WHERE active = 1 ORDER BY COALESCE(due_date, due_day)'),
      loansOf(pay), recurringOf(pay), salaryOf(pay, pid), incentiveOf(pay, pid), lendOf(),   // scheme money is spent in the month it comes (not the next)
    ]);
    // salary-day plan ticks for the pay month (withdraw / transfer / each Monday)
    const amtsOf = async (m) => Object.fromEntries((await db.execute({ sql: 'SELECT k, v FROM mm_settings WHERE k LIKE ?', args: ['plan|' + m + '|%'] })).rows
      .map(r => { let o = null; try { o = JSON.parse(r.v); } catch (_) {} return [r.k.split('|').slice(2).join('|'), o && o.on ? Number(o.amt) || 0 : null]; }));
    const plan_amt = await amtsOf(pay), plan_prev_amt = await amtsOf(prevMonth(pay));
    let salary_expected = null;
    if (month > today().slice(0, 7)) {   // a month that hasn't started: Payroll has no days yet
      const [ps, pi] = await Promise.all([salaryOf(prevMonth(month), pid), incentiveOf(prevMonth(month), pid)]);
      if (ps) salary_expected = { amount: r2((ps.net || 0) + (pi ? pi.total : 0) - (sal ? sal.advance || 0 : 0)), from: prevMonth(month), advance: sal ? sal.advance || 0 : 0 };
    }
    const upcoming = (await db.execute('SELECT * FROM mm_upcoming ORDER BY due_date, id')).rows.map(u => ({ id: Number(u.id), name: u.name, amount: Number(u.amount), due_date: u.due_date, start_date: u.start_date, account: u.account, paid: !!u.paid_at }));
    const plan = Object.fromEntries((await db.execute({ sql: 'SELECT k, v FROM mm_settings WHERE k LIKE ?', args: ['plan|' + pay + '|%'] })).rows.map(r => [r.k.split('|').slice(2).join('|'), r.v === '1' || /"on":true/.test(r.v)]));
    // real balances typed in by me (CUB / MOM / CASH) with the date they were updated
    const ledger = await ledgerOf();
    const accounts = Object.fromEntries((await db.execute("SELECT k, v FROM mm_settings WHERE k LIKE 'acc|%'")).rows.map(r => { try { return [r.k.slice(4), JSON.parse(r.v)]; } catch { return [r.k.slice(4), null]; } }));
    const wish = (await db.execute('SELECT * FROM mm_wish ORDER BY priority, id')).rows
      .map(w => ({ id: Number(w.id), priority: Number(w.priority), name: w.name, estimate: Number(w.estimate), bought_on: w.bought_on, price: w.price == null ? null : Number(w.price) }));
    const savedBy = new Map(saved.rows.map(r => [Number(r.goal_id), r2(r.s)]));
    res.json({
      month, pay_month: pay, income_month_now: incomeMonthNow(), today: today(), payroll_id: pid, salary: sal, incentive: inc, entries,
      totals: totals(entries, sal, inc, loans.month_emi, rec, loans.month_paid, lendNetOf(lend, pay)), recurring: rec,
      // next month's money, building up now (only while that month is running)
      building: pay === today().slice(0, 7) && bSal ? { month: pay, net: bSal.net, advance: bSal.advance, lop_days: bSal.lop_days, lop: bSal.lop, take_home: bSal.take_home, present_days: bSal.present_days, last_day: bSal.last_day, incentive: bInc ? bInc.total : 0 } : null,
      goals: goals.rows.map(g => ({ ...g, target: Number(g.target), saved: savedBy.get(Number(g.id)) || 0 })),
      reminders: rem.rows, loans, wish, lend, plan, plan_amt, plan_prev_amt, accounts, ledger, upcoming, salary_expected,
    });
  }));

  // ── Lend & borrow ──
  async function lendOf() {
    const [L, P] = await Promise.all([db.execute('SELECT * FROM mm_lend ORDER BY date, id'), db.execute('SELECT * FROM mm_lend_pay ORDER BY date, id')]);
    return L.rows.map(l => {
      const pays = P.rows.filter(p => Number(p.lend_id) === Number(l.id)).map(p => ({ id: Number(p.id), amount: Number(p.amount), date: p.date, account: ['CUB', 'MOM'].includes(p.account) ? p.account : 'CASH', created_at: p.created_at }));
      const back = r2(pays.reduce((s, p) => s + p.amount, 0));
      return { id: Number(l.id), person: l.person, kind: l.kind, amount: Number(l.amount), date: l.date, due_date: l.due_date || null, note: l.note || '', pays, back, balance: r2(Math.max(0, Number(l.amount) - back)) };
    });
  }
  // gave −, took +, got back +, paid back − (only what happened in that month)
  function lendNetOf(list, month) {
    let n = 0;
    for (const l of list) {
      const sign = l.kind === 'LENT' ? -1 : 1;
      if (l.date.slice(0, 7) === month) n += sign * l.amount;
      for (const p of l.pays) if (p.date.slice(0, 7) === month) n -= sign * p.amount;
    }
    return r2(n);
  }
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  app.post(BASE + '/lend', ok(async (req, res) => {
    const b = req.body || {};
    const person = String(b.person || '').trim().slice(0, 60), kind = b.kind === 'BORROWED' ? 'BORROWED' : 'LENT', amount = r2(b.amount);
    if (!person) return res.status(400).json({ error: 'Enter the name.' });
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    const date = DATE_RE.test(b.date) ? b.date : today(), due = DATE_RE.test(b.due_date) ? b.due_date : null;
    await db.execute({ sql: 'INSERT INTO mm_lend (person, kind, amount, date, due_date, note, created_at) VALUES (?,?,?,?,?,?,?)',
      args: [person, kind, amount, date, due, String(b.note || '').trim().slice(0, 200) || null, new Date().toISOString()] });
    res.json({ ok: true });
  }));
  app.post(BASE + '/lend/:id/pay', ok(async (req, res) => {
    const amount = r2((req.body || {}).amount), date = DATE_RE.test((req.body || {}).date) ? req.body.date : today();
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    await db.execute({ sql: 'INSERT INTO mm_lend_pay (lend_id, amount, date, created_at, account) VALUES (?,?,?,?,?)', args: [Number(req.params.id), amount, date, new Date().toISOString(), ['CUB', 'MOM'].includes((req.body || {}).account) ? req.body.account : 'CASH'] });
    res.json({ ok: true });
  }));
  app.put(BASE + '/lend/:id', ok(async (req, res) => {
    const b = req.body || {};
    const person = String(b.person || '').trim().slice(0, 60), kind = b.kind === 'BORROWED' ? 'BORROWED' : 'LENT', amount = r2(b.amount);
    if (!person) return res.status(400).json({ error: 'Enter the name.' });
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    const date = DATE_RE.test(b.date) ? b.date : today(), due = DATE_RE.test(b.due_date) ? b.due_date : null;
    await db.execute({ sql: 'UPDATE mm_lend SET person = ?, kind = ?, amount = ?, date = ?, due_date = ?, note = ?, reminded = NULL WHERE id = ?',
      args: [person, kind, amount, date, due, String(b.note || '').trim().slice(0, 200) || null, Number(req.params.id)] });
    res.json({ ok: true });
  }));
  app.delete(BASE + '/lend/:id', ok(async (req, res) => {
    const id = Number(req.params.id);
    await db.batch([{ sql: 'DELETE FROM mm_lend_pay WHERE lend_id = ?', args: [id] }, { sql: 'DELETE FROM mm_lend WHERE id = ?', args: [id] }], 'write');
    res.json({ ok: true });
  }));
  app.delete(BASE + '/lend-pay/:id', ok(async (req, res) => { await db.execute({ sql: 'DELETE FROM mm_lend_pay WHERE id = ?', args: [Number(req.params.id)] }); res.json({ ok: true }); }));

  // ── Account ledgers: balance I typed in + every move after it ──
  const ACCS = ['CUB', 'MOM', 'LITE', 'CASH'];   // LITE = PhonePe UPI Lite wallet (money can't go back out)
  const entryAcc = (e) => ACCS.includes(e.account) ? e.account : e.type === 'INCOME' ? (e.category === 'Gift' ? 'CASH' : 'CUB') : 'CASH';
  async function ledgerOf() {
    const A = {};
    for (const r of (await db.execute("SELECT k, v FROM mm_settings WHERE k LIKE 'acc|%'")).rows) {
      try { const o = JSON.parse(r.v); A[r.k.slice(4)] = { v: Number(o.v), at: o.at, ts: o.ts || o.at + 'T23:59:59.999Z' }; } catch (_) {}
    }
    const out = {}; for (const k of ACCS) out[k] = { anchor: A[k] || null, rows: [], balance: A[k] ? A[k].v : null };
    const anchored = ACCS.filter(k => A[k]); if (!anchored.length) return out;
    const minTs = anchored.map(k => A[k].ts).sort()[0], minDate = minTs.slice(0, 10), t = today();
    const add = (k, ts, date, label, amt) => { const a = out[k]; if (!a || !a.anchor || !amt || ts <= a.anchor.ts) return; a.rows.push({ ts, date, label, amt: r2(amt) }); };
    const [E, R, P, L, LP, REC] = await Promise.all([
      db.execute({ sql: 'SELECT * FROM mm_entries WHERE created_at > ?', args: [minTs] }),
      db.execute({ sql: 'SELECT r.amount, r.paid_at, r.due_date, l.name, l.account FROM mm_loan_rows r JOIN mm_loans l ON l.id = r.loan_id WHERE r.paid_at > ?', args: [minTs] }),
      db.execute("SELECT k, v FROM mm_settings WHERE k LIKE 'plan|%'"),
      db.execute({ sql: 'SELECT * FROM mm_lend WHERE created_at > ?', args: [minTs] }),
      db.execute({ sql: 'SELECT p.*, l.kind, l.person FROM mm_lend_pay p JOIN mm_lend l ON l.id = p.lend_id WHERE p.created_at > ?', args: [minTs] }),
      db.execute('SELECT * FROM mm_recurring'),
    ]);
    for (const e of E.rows) {
      const sign = e.type === 'INCOME' ? 1 : -1;
      add(entryAcc(e), e.created_at, e.date, (e.category || e.type.charAt(0) + e.type.slice(1).toLowerCase()) + (e.note ? ' · ' + e.note : ''), sign * Number(e.amount));
    }
    for (const r of R.rows) {
      add(r.account === 'CASH' || r.account === 'LITE' || r.account === 'CUB' ? r.account : 'MOM', r.paid_at, r.paid_at.slice(0, 10), 'Paid ' + r.name, -Number(r.amount));
      const change = r.name === 'AASIRVATHAM' ? Math.ceil(Number(r.amount) / 100) * 100 - Number(r.amount) : 0;
      if (change > 0) add('CASH', r.paid_at, r.paid_at.slice(0, 10), 'Gift to Mom (Aasirvatham change)', -change);
    }
    for (const r of P.rows) {
      let o; try { o = JSON.parse(r.v); } catch (_) { continue; }
      if (!o || !o.on || !o.amt) continue;
      const key = r.k.split('|')[2];
      if (key === 'w') { add('CUB', o.ts, o.ts.slice(0, 10), 'Withdrawn to cash', -o.amt); add('CASH', o.ts, o.ts.slice(0, 10), 'Withdrawn from CUB', o.amt); }
      if (key === 't') { add('CUB', o.ts, o.ts.slice(0, 10), "Moved to Mom's account", -o.amt); add('MOM', o.ts, o.ts.slice(0, 10), 'From CUB', o.amt); }
      if (key === 'l') { add('CUB', o.ts, o.ts.slice(0, 10), 'Loaded UPI Lite', -o.amt); add('LITE', o.ts, o.ts.slice(0, 10), 'From CUB', o.amt); }
      if (key === 'g') { add('MOM', o.ts, o.ts.slice(0, 10), 'Loaded UPI Lite', -o.amt); add('LITE', o.ts, o.ts.slice(0, 10), "From Mom's acc (govt)", o.amt); }
    }
    for (const l of L.rows) add('CASH', l.created_at, l.date, (l.kind === 'LENT' ? 'Gave to ' : 'Took from ') + l.person, (l.kind === 'LENT' ? -1 : 1) * Number(l.amount));
    for (const u of (await db.execute({ sql: 'SELECT * FROM mm_upcoming WHERE paid_at > ?', args: [minTs] })).rows)
      add(['CASH', 'MOM', 'LITE', 'CUB'].includes(u.account) ? u.account : 'CASH', u.paid_at, u.paid_at.slice(0, 10), 'Paid ' + u.name, -Number(u.amount));
    for (const p of LP.rows) add(['CUB', 'MOM'].includes(p.account) ? p.account : 'CASH', p.created_at, p.date, (p.kind === 'LENT' ? 'Got back from ' : 'Paid back to ') + p.person, (p.kind === 'LENT' ? 1 : -1) * Number(p.amount));
    // salary lands in CUB on the 1st of the month after it's earned; govt scheme lands in Mom's account on its day
    const pid = (await getSet('payroll_id')) || ME;
    for (let P2 = minDate.slice(0, 7); P2 <= t.slice(0, 7); P2 = nextMonth(P2)) {
      const payDate = P2 + '-01';
      if (out.CUB.anchor && payDate > out.CUB.anchor.at && payDate <= t) {
        const m = prevMonth(P2), [s, i] = await Promise.all([salaryOf(m, pid), incentiveOf(m, pid)]);
        if (s) add('CUB', payDate + 'T00:00:00.000Z', payDate, 'Salary · ' + m, s.take_home + (i ? i.total : 0));
      }
      for (const x of REC.rows) {
        const d = P2 + '-' + pad(Math.min(Number(x.day), lastDay(+P2.slice(0, 4), +P2.slice(5, 7))));
        if (P2 >= x.from_month && out.MOM.anchor && d > out.MOM.anchor.at && d <= t) add('MOM', d + 'T00:00:00.000Z', d, x.name, Number(x.amount));
      }
    }
    for (const k of ACCS) { const a = out[k]; a.rows.sort((x, y) => y.ts.localeCompare(x.ts)); if (a.anchor) a.balance = r2(a.anchor.v + a.rows.reduce((s, r) => s + r.amt, 0)); }
    return out;
  }
  app.post(BASE + '/account', ok(async (req, res) => {
    const b = req.body || {}, key = String(b.key || ''), v = Number(b.balance);
    if (!ACCS.includes(key) || !Number.isFinite(v)) return res.status(400).json({ error: 'Enter the balance.' });
    await setSet('acc|' + key, JSON.stringify({ v: r2(v), at: today(), ts: new Date().toISOString() }));
    res.json({ ok: true });
  }));
  app.post(BASE + '/upcoming', ok(async (req, res) => {
    const b = req.body || {}, name = String(b.name || '').trim().slice(0, 60), amount = r2(b.amount);
    if (!name) return res.status(400).json({ error: 'Name it.' });
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    if (!DATE_RE.test(b.due_date)) return res.status(400).json({ error: 'Pick the date to pay.' });
    const start = DATE_RE.test(b.start_date) ? b.start_date : today();
    if (start > b.due_date) return res.status(400).json({ error: 'Start keeping money before the pay date.' });
    await db.execute({ sql: 'INSERT INTO mm_upcoming (name, amount, due_date, start_date, account, created_at) VALUES (?,?,?,?,?,?)',
      args: [name, amount, b.due_date, start, ['CASH', 'MOM', 'LITE', 'CUB'].includes(b.account) ? b.account : 'CASH', new Date().toISOString()] });
    res.json({ ok: true });
  }));
  app.post(BASE + '/upcoming/:id/paid', ok(async (req, res) => {
    await db.execute({ sql: 'UPDATE mm_upcoming SET paid_at = ? WHERE id = ?', args: [(req.body || {}).paid ? new Date().toISOString() : null, Number(req.params.id)] });
    res.json({ ok: true });
  }));
  app.delete(BASE + '/upcoming/:id', ok(async (req, res) => { await db.execute({ sql: 'DELETE FROM mm_upcoming WHERE id = ?', args: [Number(req.params.id)] }); res.json({ ok: true }); }));
  app.post(BASE + '/plan-tick', ok(async (req, res) => {
    const b = req.body || {}, month = String(b.month || ''), key = String(b.key || '');
    if (!MONTH_RE.test(month) || !/^[a-z0-9|-]{1,40}$/i.test(key)) return res.status(400).json({ error: 'Bad tick' });
    await setSet('plan|' + month + '|' + key, JSON.stringify({ on: !!b.on, ts: new Date().toISOString(), amt: r2(b.amt) || 0 }));
    res.json({ ok: true });
  }));

  const TYPES = ['INCOME', 'EXPENSE', 'SAVING'];
  app.post(BASE + '/entries', ok(async (req, res) => {
    const b = req.body || {};
    const type = String(b.type || '').toUpperCase(), amount = r2(b.amount), date = String(b.date || '');
    if (!TYPES.includes(type)) return res.status(400).json({ error: 'Pick income, expense or saving.' });
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick the date.' });
    const goal = type === 'SAVING' && b.goal_id ? Number(b.goal_id) : null;
    const r = await db.execute({ sql: 'INSERT INTO mm_entries (date, type, category, amount, note, goal_id, created_at, account) VALUES (?,?,?,?,?,?,?,?)',
      args: [date, type, String(b.category || '').trim().slice(0, 40) || null, amount, String(b.note || '').trim().slice(0, 200) || null, goal, new Date().toISOString(), ACCS.includes(b.account) ? b.account : null] });
    res.json({ ok: true, id: Number(r.lastInsertRowid) });
  }));
  app.put(BASE + '/entries/:id', ok(async (req, res) => {
    const b = req.body || {};
    const type = String(b.type || '').toUpperCase(), amount = r2(b.amount), date = String(b.date || '');
    if (!TYPES.includes(type)) return res.status(400).json({ error: 'Pick income, expense or saving.' });
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick the date.' });
    const goal = type === 'SAVING' && b.goal_id ? Number(b.goal_id) : null;
    await db.execute({ sql: 'UPDATE mm_entries SET date = ?, type = ?, category = ?, amount = ?, note = ?, goal_id = ?, account = ? WHERE id = ?',
      args: [date, type, String(b.category || '').trim().slice(0, 40) || null, amount, String(b.note || '').trim().slice(0, 200) || null, goal, ACCS.includes(b.account) ? b.account : null, Number(req.params.id)] });
    res.json({ ok: true });
  }));
  app.delete(BASE + '/entries/:id', ok(async (req, res) => { await db.execute({ sql: 'DELETE FROM mm_entries WHERE id = ?', args: [Number(req.params.id)] }); res.json({ ok: true }); }));

  app.post(BASE + '/goals', ok(async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60), target = r2(req.body?.target);
    if (!name) return res.status(400).json({ error: 'Name the goal.' });
    await db.execute({ sql: 'INSERT INTO mm_goals (name, target, created_at) VALUES (?,?,?)', args: [name, target, new Date().toISOString()] });
    res.json({ ok: true });
  }));
  app.delete(BASE + '/goals/:id', ok(async (req, res) => {
    const id = Number(req.params.id);
    await db.execute({ sql: 'UPDATE mm_entries SET goal_id = NULL WHERE goal_id = ?', args: [id] });
    await db.execute({ sql: 'DELETE FROM mm_goals WHERE id = ?', args: [id] });
    res.json({ ok: true });
  }));

  app.post(BASE + '/reminders', ok(async (req, res) => {
    const b = req.body || {};
    const title = String(b.title || '').trim().slice(0, 60), repeat = b.repeat === 'ONCE' ? 'ONCE' : 'MONTHLY';
    if (!title) return res.status(400).json({ error: 'Name the reminder.' });
    const day = Number(b.due_day), date = String(b.due_date || '');
    if (repeat === 'MONTHLY' && !(day >= 1 && day <= 31)) return res.status(400).json({ error: 'Pick the day of month.' });
    if (repeat === 'ONCE' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick the date.' });
    await db.execute({ sql: 'INSERT INTO mm_reminders (title, amount, repeat, due_day, due_date, created_at) VALUES (?,?,?,?,?,?)',
      args: [title, r2(b.amount), repeat, repeat === 'MONTHLY' ? day : null, repeat === 'ONCE' ? date : null, new Date().toISOString()] });
    res.json({ ok: true });
  }));
  app.delete(BASE + '/reminders/:id', ok(async (req, res) => { await db.execute({ sql: 'DELETE FROM mm_reminders WHERE id = ?', args: [Number(req.params.id)] }); res.json({ ok: true }); }));

  // ── Loans & EMI: each loan has its own chart (one row per instalment, ticked when paid) ──
  const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  // Ongoing loans always have rows up to next month (same day + the last row's amount)
  async function extendOngoing() {
    const L = await db.execute('SELECT l.id, l.due_day, l.every, l.every_days, MAX(r.n) n, MAX(r.due_date) last FROM mm_loans l JOIN mm_loan_rows r ON r.loan_id = l.id WHERE l.ongoing = 1 GROUP BY l.id');
    const [ty, tm] = today().split('-').map(Number);
    const until = tm === 12 ? `${ty + 1}-01` : `${ty}-${pad(tm + 1)}`;
    for (const l of L.rows) {
      let [y, m] = String(l.last).split('-').map(Number), n = Number(l.n);
      const amt = (await db.execute({ sql: 'SELECT amount FROM mm_loan_rows WHERE loan_id = ? ORDER BY n DESC LIMIT 1', args: [l.id] })).rows[0].amount;
      const step = Math.max(1, Number(l.every) || 1);
      if (Number(l.every_days) > 0) {   // day-based: last date + N days, until a row reaches next month
        let d = new Date(String(l.last) + 'T00:00:00Z');
        while (d.toISOString().slice(0, 7) < until) {
          d = new Date(d.getTime() + Number(l.every_days) * 864e5); n++;
          await db.execute({ sql: 'INSERT INTO mm_loan_rows (loan_id, n, due_date, amount) VALUES (?,?,?,?)', args: [l.id, n, d.toISOString().slice(0, 10), amt] });
        }
        continue;
      }
      while (`${y}-${pad(m)}` < until) {
        m += step; while (m > 12) { m -= 12; y++; } n++;
        await db.execute({ sql: 'INSERT INTO mm_loan_rows (loan_id, n, due_date, amount) VALUES (?,?,?,?)', args: [l.id, n, `${y}-${pad(m)}-${pad(Math.min(Number(l.due_day), lastDay(y, m)))}`, amt] });
      }
    }
  }
  async function loansOf(month) {
    await extendOngoing().catch(e => console.error('[MONEY] extend:', e.message));
    const [L, R] = await Promise.all([db.execute('SELECT * FROM mm_loans ORDER BY id'), db.execute('SELECT * FROM mm_loan_rows ORDER BY loan_id, n')]);
    const t = today(), monthEnd = t.slice(0, 7) + '-31';
    const list = L.rows.map(l => {
      const ongoing = !!Number(l.ongoing);
      const rows = R.rows.filter(r => Number(r.loan_id) === Number(l.id)).map(r => ({ id: Number(r.id), n: Number(r.n), due_date: r.due_date, amount: Number(r.amount), paid: !!r.paid_at, paid_on: r.paid_at ? String(r.paid_at).slice(0, 10) : null, mode: r.pay_mode || null }));
      const paid = rows.filter(r => r.paid), unpaid = rows.filter(r => !r.paid);
      const thisMonth = rows.filter(r => r.due_date.slice(0, 7) === month);
      // ongoing: only what's due up to this month counts as balance (no end)
      const owed = ongoing ? unpaid.filter(r => r.due_date <= monthEnd) : unpaid;
      return { id: Number(l.id), name: l.name, total: Number(l.total), emi: Number(l.emi), due_day: l.due_day, note: l.note, ongoing, every: Number(l.every_days) > 0 ? Math.round(Number(l.every_days) / 30.4375 * 100) / 100 : Math.max(1, Number(l.every) || 1), every_days: Number(l.every_days) || null, category: l.category || (ongoing ? 'Bills' : 'EMI'), account: ['CASH', 'LITE', 'CUB'].includes(l.account) ? l.account : 'BANK',
        count: rows.length, paid_count: paid.length, paid_amt: r2(paid.reduce((s, r) => s + r.amount, 0)), balance: r2(owed.reduce((s, r) => s + r.amount, 0)),
        next: unpaid[0] || null, overdue: unpaid.filter(r => r.due_date < t).length, month_emi: r2(thisMonth.reduce((s, r) => s + r.amount, 0)), month_paid: r2(thisMonth.filter(r => r.paid).reduce((s, r) => s + r.amount, 0)), rows };
    });
    return { list, month_emi: r2(list.reduce((s, l) => s + l.month_emi, 0)), month_paid: r2(list.reduce((s, l) => s + l.month_paid, 0)), balance: r2(list.reduce((s, l) => s + l.balance, 0)) };
  }
  // Pasted chart → rows. Each line needs a date (dd/mm/yyyy, dd-mm-yy or yyyy-mm-dd) and an amount (last number on the line).
  function parseChart(text) {
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      let ds = '', m = line.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (m) ds = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
      else if ((m = line.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/))) ds = `${m[3].length === 2 ? '20' + m[3] : m[3]}-${pad(m[2])}-${pad(m[1])}`;
      else if ((m = line.match(/(\d{1,2})[\/.\s-]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\/.\s-]+(\d{2,4})/i))) {
        const mo = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[2].toLowerCase()) / 3 + 1;
        ds = `${m[3].length === 2 ? '20' + m[3] : m[3]}-${pad(mo)}-${pad(m[1])}`;
      }
      if (!ds) continue;
      const nums = (line.replace(m[0], ' ').match(/\d[\d,]*(?:\.\d+)?/g) || []).map(x => Number(x.replace(/,/g, ''))).filter(x => x > 0);
      if (!nums.length) continue;
      out.push({ due_date: ds, amount: r2(nums[nums.length - 1]) });
    }
    return out.sort((a, b) => a.due_date.localeCompare(b.due_date));
  }
  app.post(BASE + '/loans', ok(async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'Name the EMI.' });
    const rows = parseChart(b.chart);
    const emi = r2(b.emi), day = Number(b.due_day), months = Math.round(Number(b.months)), start = String(b.start_month || '');
    if (!rows.length) {
      if (!(emi > 0)) return res.status(400).json({ error: 'Enter the EMI amount (or paste the chart).' });
      if (!(day >= 1 && day <= 31)) return res.status(400).json({ error: 'Pick the due day.' });
      if (!(months >= 1 && months <= 600)) return res.status(400).json({ error: 'Enter the number of months.' });
      if (!/^\d{4}-\d{2}$/.test(start)) return res.status(400).json({ error: 'Pick the first EMI month.' });
      const [sy, sm] = start.split('-').map(Number);
      for (let i = 0; i < months; i++) {
        const y = sy + Math.floor((sm - 1 + i) / 12), mo = ((sm - 1 + i) % 12) + 1;
        rows.push({ due_date: `${y}-${pad(mo)}-${pad(Math.min(day, lastDay(y, mo)))}`, amount: emi });
      }
    }
    const t = today(), now = new Date().toISOString();
    const total = r2(b.total) || r2(rows.reduce((s, r) => s + r.amount, 0));
    const r = await db.execute({ sql: 'INSERT INTO mm_loans (name, total, emi, due_day, note, created_at, ongoing, every) VALUES (?,?,?,?,?,?,?,?)',
      args: [name, b.ongoing ? 0 : total, emi || rows[0].amount, day >= 1 && day <= 31 ? day : Number(rows[0].due_date.slice(8, 10)), String(b.note || '').trim().slice(0, 200) || null, now, b.ongoing ? 1 : 0, Math.min(12, Math.max(1, Math.round(Number(b.every)) || 1))] });
    const id = Number(r.lastInsertRowid);
    const cat = String(b.category || '').trim().slice(0, 30);
    if (cat) await db.execute({ sql: 'UPDATE mm_loans SET category = ? WHERE id = ?', args: [cat, id] });
    await db.batch(rows.map((x, i) => ({ sql: 'INSERT INTO mm_loan_rows (loan_id, n, due_date, amount, paid_at) VALUES (?,?,?,?,?)',
      args: [id, i + 1, x.due_date, x.amount, b.past_paid && x.due_date < t ? now : null] })), 'write');
    res.json({ ok: true, id, rows: rows.length });
  }));
  // edit a due: name, category, amount and due day (amount/day change only the unpaid rows)
  app.put(BASE + '/loans/:id', ok(async (req, res) => {
    const b = req.body || {}, id = Number(req.params.id);
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'Enter the name.' });
    const cat = String(b.category || '').trim().slice(0, 30) || null;
    const amt = r2(b.amount), day = Number(b.due_day);
    if (!(amt > 0)) return res.status(400).json({ error: 'Enter the amount.' });
    if (!(day >= 1 && day <= 31)) return res.status(400).json({ error: 'Pick the due day (1-31).' });
    await db.execute({ sql: 'UPDATE mm_loans SET name = ?, category = ?, emi = ?, due_day = ? WHERE id = ?', args: [name, cat, amt, day, id] });
    const R = await db.execute({ sql: 'SELECT id, due_date FROM mm_loan_rows WHERE loan_id = ? AND paid_at IS NULL', args: [id] });
    const ups = R.rows.map(r => {
      const [y, m] = String(r.due_date).split('-').map(Number);
      return { sql: 'UPDATE mm_loan_rows SET amount = ?, due_date = ? WHERE id = ?', args: [amt, `${y}-${pad(m)}-${pad(Math.min(day, lastDay(y, m)))}`, Number(r.id)] };
    });
    if (ups.length) await db.batch(ups, 'write');
    res.json({ ok: true });
  }));
  app.delete(BASE + '/loans/:id', ok(async (req, res) => {
    const id = Number(req.params.id);
    await db.batch([{ sql: 'DELETE FROM mm_loan_rows WHERE loan_id = ?', args: [id] }, { sql: 'DELETE FROM mm_loans WHERE id = ?', args: [id] }], 'write');
    res.json({ ok: true });
  }));
  app.delete(BASE + '/loan-rows/:id', ok(async (req, res) => {
    await db.execute({ sql: 'DELETE FROM mm_loan_rows WHERE id = ?', args: [Number(req.params.id)] });
    res.json({ ok: true });
  }));
  app.post(BASE + '/loan-rows/:id', ok(async (req, res) => {
    const b = req.body || {}, id = Number(req.params.id);
    if (b.amount != null && b.amount !== '') {
      const a = r2(b.amount); if (!(a > 0)) return res.status(400).json({ error: 'Enter the amount.' });
      await db.execute({ sql: 'UPDATE mm_loan_rows SET amount = ? WHERE id = ?', args: [a, id] });
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || ''))) await db.execute({ sql: 'UPDATE mm_loan_rows SET due_date = ? WHERE id = ?', args: [b.due_date, id] });
    if (b.paid != null) {
      const at = b.paid && /^\d{4}-\d{2}-\d{2}$/.test(String(b.paid_date || '')) ? b.paid_date + 'T12:00:00.000Z' : b.paid ? new Date().toISOString() : null;
      const mode = b.paid ? String(b.mode || '').trim().slice(0, 20) || null : null;
      await db.execute({ sql: 'UPDATE mm_loan_rows SET paid_at = ?, pay_mode = ? WHERE id = ?', args: [at, mode, id] });
    }
    // move the next payment of this due to a chosen date (later ones follow from it)
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.next_date || ''))) {
      const cur = (await db.execute({ sql: 'SELECT loan_id, n, amount FROM mm_loan_rows WHERE id = ?', args: [id] })).rows[0];
      if (cur) {
        const nx = (await db.execute({ sql: 'SELECT id, n FROM mm_loan_rows WHERE loan_id = ? AND n > ? AND paid_at IS NULL ORDER BY n LIMIT 1', args: [cur.loan_id, cur.n] })).rows[0];
        const lo = (await db.execute({ sql: 'SELECT ongoing FROM mm_loans WHERE id = ?', args: [cur.loan_id] })).rows[0];
        if (nx) {
          await db.execute({ sql: 'UPDATE mm_loan_rows SET due_date = ? WHERE id = ?', args: [b.next_date, Number(nx.id)] });
          // repeating due: drop the later unpaid rows so they are rebuilt from the new date
          if (lo && Number(lo.ongoing)) await db.execute({ sql: 'DELETE FROM mm_loan_rows WHERE loan_id = ? AND n > ? AND paid_at IS NULL', args: [cur.loan_id, Number(nx.n)] });
        } else {
          if (lo && Number(lo.ongoing)) {
            const mx = (await db.execute({ sql: 'SELECT MAX(n) n FROM mm_loan_rows WHERE loan_id = ?', args: [cur.loan_id] })).rows[0];
            await db.execute({ sql: 'INSERT INTO mm_loan_rows (loan_id, n, due_date, amount) VALUES (?,?,?,?)', args: [cur.loan_id, Number(mx.n) + 1, b.next_date, Number(cur.amount)] });
          }
        }
      }
    }
    res.json({ ok: true });
  }));

  // shopping list: tick = bought (price + date), untick = not bought
  app.post(BASE + '/wish/:id', ok(async (req, res) => {
    const b = req.body || {}, id = Number(req.params.id);
    if (b.bought) {
      const price = r2(b.price), date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? b.date : today();
      if (!(price > 0)) return res.status(400).json({ error: 'Enter the price.' });
      await db.execute({ sql: 'UPDATE mm_wish SET bought_on = ?, price = ? WHERE id = ?', args: [date, price, id] });
    } else await db.execute({ sql: 'UPDATE mm_wish SET bought_on = NULL, price = NULL WHERE id = ?', args: [id] });
    res.json({ ok: true });
  }));

  // ── 9 AM reminders, 9 PM daily update (checked every 10 min, each sent once a day) ──
  const rs = (n) => '₹' + Math.round(n).toLocaleString('en-IN');
  async function tick() {
    try {
      const { date, hhmm } = nowISTParts();
      const hour = Number(hhmm.slice(0, 2));
      const [y, mo, d] = date.split('-').map(Number);
      const tmr = new Date(Date.UTC(y, mo - 1, d + 1)), tDate = tmr.toISOString().slice(0, 10);
      const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      const dueOn = (r, ds) => { const [yy, mm, dd] = ds.split('-').map(Number); const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
        return r.repeat === 'ONCE' ? r.due_date === ds : Math.min(Number(r.due_day), last) === dd; };
      if (hour === 9) {
        const rem = await db.execute('SELECT * FROM mm_reminders WHERE active = 1');
        for (const r of rem.rows) {
          if (r.last_sent === date) continue;
          const now = dueOn(r, date), soon = dueOn(r, tDate);
          if (!now && !soon) continue;
          await pushToOwner({ title: `${now ? 'Due today' : 'Due tomorrow'}: ${r.title}`, body: Number(r.amount) > 0 ? rs(r.amount) : 'Tap to open My Money', tag: 'mm-rem-' + r.id, url: '/money.html' });
          await db.execute({ sql: 'UPDATE mm_reminders SET last_sent = ? WHERE id = ?', args: [date, r.id] });
          if (r.repeat === 'ONCE' && now) await db.execute({ sql: 'UPDATE mm_reminders SET active = 0 WHERE id = ?', args: [r.id] });
        }
        // unpaid EMIs due today or tomorrow
        const due = await db.execute({ sql: 'SELECT r.id, r.due_date, r.amount, l.name FROM mm_loan_rows r JOIN mm_loans l ON l.id = r.loan_id WHERE r.paid_at IS NULL AND r.due_date IN (?, ?) AND (r.reminded IS NULL OR r.reminded != ?)', args: [date, tDate, date] });
        for (const r of due.rows) {
          await pushToOwner({ title: `EMI ${r.due_date === date ? 'due today' : 'due tomorrow'}: ${r.name}`, body: rs(r.amount), tag: 'mm-emi-' + r.id, url: '/money.html' });
          await db.execute({ sql: 'UPDATE mm_loan_rows SET reminded = ? WHERE id = ?', args: [date, r.id] });
        }
        // lend / borrow with a due date today or tomorrow, still not settled
        for (const l of await lendOf()) {
          if (!l.balance || !l.due_date || (l.due_date !== date && l.due_date !== tDate)) continue;
          const sent = await db.execute({ sql: 'SELECT reminded FROM mm_lend WHERE id = ?', args: [l.id] });
          if (sent.rows[0] && sent.rows[0].reminded === date) continue;
          const when = l.due_date === date ? 'today' : 'tomorrow';
          await pushToOwner({ title: l.kind === 'LENT' ? `Collect ${when}: ${l.person}` : `Pay back ${when}: ${l.person}`, body: rs(l.balance), tag: 'mm-lend-' + l.id, url: '/money.html' });
          await db.execute({ sql: 'UPDATE mm_lend SET reminded = ? WHERE id = ?', args: [date, l.id] });
        }
      }
      if (hour === 21 && (await getSet('daily_sent')) !== date) {
        await setSet('daily_sent', date);
        const pid = (await getSet('payroll_id')) || ME;
        if (!pid) return;
        const month = date.slice(0, 7), im = incomeMonthNow();   // this month's incentive; "left" from the income month being spent
        cache.delete(`i|${month}|${pid}`); cache.delete(`s|${month}|${pid}`);
        const [inc, isal, iinc, ent, lo, todayEnt] = await Promise.all([incentiveOf(month, pid), salaryOf(im, pid), incentiveOf(im, pid), flowEntries(im), loansOf(nextMonth(im)), entriesOf(month)]);
        const t = totals(ent, isal, iinc, lo.month_emi, await recurringOf(nextMonth(im)));
        const todayInc = inc && inc.days ? Number(inc.days[d - 1] || 0) : 0;
        const spentToday = r2(todayEnt.filter(e => e.type === 'EXPENSE' && e.date === date).reduce((s, e) => s + e.amount, 0));
        const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        await pushToOwner({ title: `My Money · ${d}/${mo}`, body: `${SALES_INCENTIVE_ON ? 'Incentive today ' + rs(todayInc) + ' · ' : ''}Incentive this month ${rs(inc ? inc.total : 0)}. Spent today ${rs(spentToday)}. Left from ${MN[Number(im.slice(5, 7)) - 1]} income ${rs(t.left)}.`, tag: 'mm-daily', url: '/money.html' });
      }
    } catch (e) { console.error('[MONEY] tick:', e.message); }
  }
  setInterval(tick, 10 * 60000).unref?.();

  return { init };
}

module.exports = { registerMoney };
