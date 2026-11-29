// Purchase Pro — confirm before changing saved data.
//   Edit + save (PUT)  → the person's own login PIN   (header x-pp-pin)
//   Delete (DELETE)    → staff: a one-time PIN sent to the owner (header x-pp-otp)
//                        owner: their own login PIN
// The browser gets 428 { need: 'pin' | 'otp' } and asks, then repeats the call with the header.
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const OTP_MIN = 10;                 // one-time PIN lasts 10 minutes
const SKIP_DELETE = /^\/inbox\//;   // inbox photos are not saved entries

function registerGuard({ api, db, nowIso, notifyOwner }) {
  const isOwner = (req) => req.session?.role === 'OWNER';
  const uid = (req) => String(req.session?.userId ?? '');

  // wrong PIN 5 times → wait 5 minutes
  const fails = new Map();
  const locked = (k) => { const f = fails.get(k); return f && f.n >= 5 && Date.now() - f.at < 5 * 60000; };
  const fail = (k) => { const f = fails.get(k); fails.set(k, { n: f && Date.now() - f.at < 5 * 60000 ? f.n + 1 : 1, at: Date.now() }); };

  async function pinOk(req, pin) {
    if (!pin) return false;
    if (req.session.userId === 'admin') {
      const h = process.env.ADMIN_PASSWORD_HASH;
      return !!h && bcrypt.compare(String(pin), h);
    }
    const r = await db.execute({ sql: 'SELECT pin_hash FROM employees WHERE id = ?', args: [Number(req.session.userId)] });
    const h = r.rows[0]?.pin_hash;
    return !!h && bcrypt.compare(String(pin), h);
  }

  // A short name for what is being deleted, for the owner's notification.
  const TABLES = { bills: ['pp_bills', 'bill_no', 'Bill'], payments: ['pp_payments', 'reference', 'Payment'], issues: ['pp_issues', 'issue_no', 'Issue voucher'], receipts: ['pp_receipts', 'receipt_no', 'Receipt voucher'], openings: ['pp_openings', null, 'Opening balance'] };
  async function describe(path) {
    const m = path.match(/^\/([a-z0-9]+)\/([^/]+)$/);
    if (!m) return path;
    const [, kind, id] = m;
    try {
      if (kind === 'parties') { const r = await db.execute({ sql: 'SELECT name FROM pp_parties WHERE id = ?', args: [Number(id)] }); return 'Supplier ' + (r.rows[0]?.name || id); }
      if (kind === 'gstr2b') return 'GSTR-2B ' + id;
      const t = TABLES[kind];
      if (t) {
        const r = await db.execute({ sql: `SELECT t.*, p.name AS party_name FROM ${t[0]} t LEFT JOIN pp_parties p ON p.id = t.party_id WHERE t.id = ?`, args: [Number(id)] });
        const row = r.rows[0] || {};
        return [t[2], t[1] && row[t[1]], row.party_name && '· ' + row.party_name].filter(Boolean).join(' ');
      }
    } catch {}
    return kind + ' ' + id;
  }

  async function init() {
    await db.execute(`CREATE TABLE IF NOT EXISTS pp_delete_otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, user_id TEXT NOT NULL, user_name TEXT,
      path TEXT NOT NULL, what TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT)`);
  }

  // Staff asks for a delete PIN → owner gets it by notification + banner
  api.post('/delete-otp', async (req, res) => {
    try {
      const path = String(req.body?.path || '');
      if (!/^\/[a-z0-9]+\/[^/]+$/.test(path)) return res.status(400).json({ error: 'Nothing to delete.' });
      if (isOwner(req)) return res.json({ owner: true });
      const code = String(crypto.randomInt(1000, 10000));
      const now = new Date(), exp = new Date(now.getTime() + OTP_MIN * 60000).toISOString();
      const what = await describe(path);
      const name = req.session.name || uid(req);
      await db.execute({ sql: 'UPDATE pp_delete_otps SET used_at = ? WHERE user_id = ? AND path = ? AND used_at IS NULL', args: ['replaced', uid(req), path] });
      await db.execute({ sql: 'INSERT INTO pp_delete_otps (code, user_id, user_name, path, what, created_at, expires_at) VALUES (?,?,?,?,?,?,?)', args: [code, uid(req), name, path, what, nowIso(), exp] });
      notifyOwner?.({ title: `Delete PIN ${code}`, body: `${name} wants to delete ${what}. Give this PIN only if OK.`, tag: 'pp-del-' + code })?.catch?.(() => {});
      res.json({ ok: true, expires_at: exp });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Owner's banner: delete PINs still waiting
  api.get('/delete-otp/active', async (req, res) => {
    try {
      if (!isOwner(req)) return res.status(403).json({ error: 'Owner only' });
      const r = await db.execute({ sql: 'SELECT id, code, user_name, what, expires_at FROM pp_delete_otps WHERE used_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 5', args: [new Date().toISOString()] });
      res.json({ list: r.rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // The check itself — runs before every edit and delete route
  return {
    init,
    middleware: async (req, res, next) => {
      const edit = req.method === 'PUT';
      const del = req.method === 'DELETE' && !SKIP_DELETE.test(req.path);
      if (!edit && !del) return next();
      try {
        const k = uid(req);
        if (locked(k)) return res.status(429).json({ error: 'Too many wrong PINs. Wait 5 minutes.' });
        if (edit || isOwner(req)) {
          const pin = req.get('x-pp-pin');
          if (!pin) return res.status(428).json({ need: 'pin', error: 'Enter your PIN.' });
          if (!(await pinOk(req, pin))) { fail(k); return res.status(428).json({ need: 'pin', wrong: true, error: 'Wrong PIN.' }); }
          fails.delete(k);
          return next();
        }
        const otp = String(req.get('x-pp-otp') || '').trim();
        if (!otp) return res.status(428).json({ need: 'otp', error: 'Delete PIN needed from the owner.' });
        const r = await db.execute({ sql: 'SELECT id FROM pp_delete_otps WHERE user_id = ? AND path = ? AND code = ? AND used_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1', args: [k, req.path, otp, new Date().toISOString()] });
        if (!r.rows[0]) { fail(k); return res.status(428).json({ need: 'otp', wrong: true, error: 'Wrong or expired delete PIN.' }); }
        fails.delete(k);
        await db.execute({ sql: 'UPDATE pp_delete_otps SET used_at = ? WHERE id = ?', args: [nowIso(), r.rows[0].id] });
        next();
      } catch (e) { res.status(500).json({ error: e.message }); }
    },
  };
}

module.exports = { registerGuard };
