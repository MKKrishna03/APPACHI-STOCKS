// Purchase Pro — No-GST expense bill photos: only the photo is kept (date + optional note).
// No bill entry, no supplier, no ledger. They show on the Photos page so they can be
// downloaded and marked Accounted with the other bills.

function registerExpPhotos({ api, db, auditStmt, who, nowIso, late }) {
  let ready = null;
  const table = () => ready || (ready = db.execute(`CREATE TABLE IF NOT EXISTS pp_exp_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, firm INTEGER NOT NULL, photo_date TEXT NOT NULL, note TEXT,
    photos TEXT NOT NULL DEFAULT '[]', accounted_at TEXT, accounted_by_name TEXT,
    created_at TEXT, created_by TEXT, created_by_name TEXT, deleted_at TEXT, deleted_by_name TEXT)`).catch(e => { ready = null; throw e; }));
  // phone QR sessions for No-GST photos: the SERVER saves each phone photo (the PC page can be closed)
  let ready2 = null;
  const table2 = () => ready2 || (ready2 = db.execute(`CREATE TABLE IF NOT EXISTS pp_exp_sessions (
    token TEXT PRIMARY KEY, firm INTEGER NOT NULL, ym TEXT NOT NULL, note TEXT, done TEXT NOT NULL DEFAULT '[]', created_at TEXT)`).catch(e => { ready2 = null; throw e; }));
  const LABEL = 'No-GST bills';
  const istYm = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso)).slice(0, 7);
  const istToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  let sweeping = Promise.resolve(0);
  // save every phone photo of the last 8 days' No-GST sessions that is not saved yet (one sweep at a time)
  const sweep = () => (sweeping = sweeping.catch(() => 0).then(async () => {
    await table(); await table2();
    const since = new Date(Date.now() - 8 * 86400000).toISOString();
    const rows = (await db.execute({ sql: `SELECT u.token, u.firm, u.urls, u.created_at, u.created_by, e.ym, e.note, e.done FROM pp_upload_sessions u
      LEFT JOIN pp_exp_sessions e ON e.token = u.token WHERE u.label = ? AND u.created_at > ?`, args: [LABEL, since] })).rows;
    let n = 0;
    for (const r of rows) {
      let urls = [], done = []; try { urls = JSON.parse(r.urls || '[]'); done = JSON.parse(r.done || '[]'); } catch { continue; }
      const todo = urls.filter(u => !done.includes(u)); if (!todo.length) continue;
      const ym = r.ym || istYm(r.created_at);
      if (!r.ym) await db.execute({ sql: 'INSERT OR IGNORE INTO pp_exp_sessions (token, firm, ym, note, done, created_at) VALUES (?,?,?,?,?,?)', args: [r.token, r.firm, ym, null, '[]', nowIso()] });
      for (const u of todo) {
        let photos = [];
        try { photos = await late.finalizePhotos([u], r.firm, `NOGST ${r.note || ym}`); } catch { /* expired temp photo: skip it */ }
        if (photos.length) {
          const date = ym === istToday().slice(0, 7) ? istToday() : `${ym}-01`;
          await db.execute({ sql: 'INSERT INTO pp_exp_photos (firm, photo_date, note, photos, created_at, created_by, created_by_name) VALUES (?,?,?,?,?,?,?)', args: [r.firm, date, r.note || null, JSON.stringify(photos), nowIso(), r.created_by || null, 'Phone'] });
          n++;
        }
        done.push(u);
        await db.execute({ sql: 'UPDATE pp_exp_sessions SET done = ? WHERE token = ?', args: [JSON.stringify(done), r.token] });
      }
    }
    return n;
  }));

  // PC asks for a phone QR: body { firm, ym, note } → { token, url }
  api.post('/exp-photos/session', async (req, res) => {
    try {
      await table2();
      const b = req.body || {}, firm = Number(b.firm), ym = String(b.ym || '');
      if (!firm) return res.status(400).json({ error: 'Pick the firm.' });
      if (!/^\d{4}-\d{2}$/.test(ym)) return res.status(400).json({ error: 'Pick the month.' });
      const token = require('crypto').randomBytes(12).toString('hex'), now = Date.now();
      await db.execute({ sql: 'INSERT INTO pp_upload_sessions (token, firm, label, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)',
        args: [token, firm, LABEL, who(req).id, new Date(now).toISOString(), new Date(now + 30 * 60000).toISOString()] });
      await db.execute({ sql: 'INSERT INTO pp_exp_sessions (token, firm, ym, note, done, created_at) VALUES (?,?,?,?,?,?)', args: [token, firm, ym, String(b.note || '').trim().slice(0, 120) || null, '[]', nowIso()] });
      res.json({ token, url: `/purchase-pro/m/${token}` });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // PC polls this while the QR is open: saves new phone photos, says how many this QR has saved
  api.get('/exp-photos/session/:token', async (req, res) => {
    try {
      await sweep();
      const r = (await db.execute({ sql: 'SELECT e.done, u.expires_at FROM pp_exp_sessions e JOIN pp_upload_sessions u ON u.token = e.token WHERE e.token = ?', args: [String(req.params.token)] })).rows[0];
      if (!r) return res.status(404).json({ error: 'QR not found.' });
      res.json({ saved: JSON.parse(r.done || '[]').length, expired: r.expires_at < nowIso() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const out = (r) => { let p = []; try { p = JSON.parse(r.photos || '[]'); } catch { /* bad json → none */ } return { ...r, photos: p }; };

  api.get('/exp-photos', async (req, res) => {
    try {
      await table();
      await sweep().catch(() => 0); // phone photos that came in while no PC was watching
      const firm = Number(req.query.firm), from = String(req.query.from || ''), to = String(req.query.to || '');
      let sql = 'SELECT * FROM pp_exp_photos WHERE deleted_at IS NULL AND firm = ?'; const args = [firm];
      if (DATE_RE.test(from)) { sql += ' AND photo_date >= ?'; args.push(from); }
      if (DATE_RE.test(to)) { sql += ' AND photo_date <= ?'; args.push(to); }
      res.json((await db.execute({ sql: sql + ' ORDER BY photo_date, id', args })).rows.map(out));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // body: { firm, date, note, photos: [temp urls from POST /photos] }
  api.post('/exp-photos', async (req, res) => {
    try {
      await table();
      const b = req.body || {}, firm = Number(b.firm), date = String(b.date || ''), note = String(b.note || '').trim().slice(0, 120) || null;
      if (!firm) return res.status(400).json({ error: 'Pick the firm.' });
      if (!DATE_RE.test(date)) return res.status(400).json({ error: 'Pick the bill date.' });
      const urls = (Array.isArray(b.photos) ? b.photos : []).map(String).filter(Boolean).slice(0, 20);
      if (!urls.length) return res.status(400).json({ error: 'Add the bill photo.' });
      const photos = await late.finalizePhotos(urls, firm, `NOGST ${note || date}`);
      if (!photos.length) return res.status(400).json({ error: 'Photo upload expired — add it again.' });
      const user = who(req), at = nowIso();
      const r = await db.execute({ sql: 'INSERT INTO pp_exp_photos (firm, photo_date, note, photos, created_at, created_by, created_by_name) VALUES (?,?,?,?,?,?,?) RETURNING *', args: [firm, date, note, JSON.stringify(photos), at, user.id, user.name] });
      await db.execute(auditStmt({ entity: 'exp_photo', entity_id: Number(r.rows[0].id), action: 'CREATE', after: r.rows[0], user })).catch(() => {});
      res.json(out(r.rows[0]));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // body: { ids: [id], accounted: bool }
  api.post('/exp-photos/accounted', async (req, res) => {
    try {
      await table();
      const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean);
      if (!ids.length) return res.status(400).json({ error: 'Nothing picked.' });
      const on = !!req.body?.accounted, user = who(req), at = on ? nowIso() : null;
      await db.execute({ sql: `UPDATE pp_exp_photos SET accounted_at = ?, accounted_by_name = ? WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, args: [at, on ? user.name : null, ...ids] });
      res.json({ ok: true, accounted_at: at, accounted_by_name: on ? user.name : null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // remove a wrong photo (kept in the table, only hidden)
  api.delete('/exp-photos/:id', async (req, res) => {
    try {
      await table();
      const id = Number(req.params.id), user = who(req);
      const cur = (await db.execute({ sql: 'SELECT * FROM pp_exp_photos WHERE id = ? AND deleted_at IS NULL', args: [id] })).rows[0];
      if (!cur) return res.status(404).json({ error: 'Already removed.' });
      await db.execute({ sql: 'UPDATE pp_exp_photos SET deleted_at = ?, deleted_by_name = ? WHERE id = ?', args: [nowIso(), user.name, id] });
      await db.execute(auditStmt({ entity: 'exp_photo', entity_id: id, action: 'DELETE', before: cur, user })).catch(() => {});
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}

module.exports = { registerExpPhotos };
