// Purchase Pro — No-GST expense bill photos: only the photo is kept (date + optional note).
// No bill entry, no supplier, no ledger. They show on the Photos page so they can be
// downloaded and marked Accounted with the other bills.

function registerExpPhotos({ api, db, auditStmt, who, nowIso, late }) {
  let ready = null;
  const table = () => ready || (ready = db.execute(`CREATE TABLE IF NOT EXISTS pp_exp_photos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, firm INTEGER NOT NULL, photo_date TEXT NOT NULL, note TEXT,
    photos TEXT NOT NULL DEFAULT '[]', accounted_at TEXT, accounted_by_name TEXT,
    created_at TEXT, created_by TEXT, created_by_name TEXT, deleted_at TEXT, deleted_by_name TEXT)`).catch(e => { ready = null; throw e; }));
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const out = (r) => { let p = []; try { p = JSON.parse(r.photos || '[]'); } catch { /* bad json → none */ } return { ...r, photos: p }; };

  api.get('/exp-photos', async (req, res) => {
    try {
      await table();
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
