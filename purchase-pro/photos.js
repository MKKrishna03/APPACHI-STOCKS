// Purchase Pro — bill photos (Cloudinary) + AI scan.
// Same approach as the old Purchase: PC upload or phone upload via QR code,
// then OCR text (browser Tesseract) → Groq text model, falling back to the
// Groq vision model on the image. Photos go to their own "purchase_pro/" folder.

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const sharp = require('sharp');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const OK_MIME = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/;

function uploadBuffer(buf, mimetype, { folder, publicId }) {
  const isPdf = mimetype === 'application/pdf';
  return new Promise((resolve, reject) => {
    const s = cloudinary.uploader.upload_stream({
      folder,
      ...(publicId ? { public_id: publicId } : {}),
      resource_type: isPdf ? 'raw' : 'image',
      ...(isPdf ? {} : { transformation: [{ width: 1800, height: 1800, crop: 'limit', quality: 'auto' }] }),
    }, (err, r) => (err ? reject(err) : resolve(r.secure_url)));
    s.end(buf);
  });
}

function safeId(...parts) {
  const s = parts.filter(Boolean).join('_').replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 60);
  return s ? `${s}_${Date.now().toString(36)}` : undefined;
}

// ── AI scan prompts ─────────────────────────────────────────────────────
const BILL_NO_HINT = 'bill_no is the invoice / bill number, printed next to a label like "Invoice No", "Inv No", "Bill No", "Tax Invoice No", "Voucher No" or "No." near the top of the bill (often in a box at the top right). Examples: "AJPL-35", "A-35", "NH-MC/06", "M57", "INV/26-27/112". Copy it exactly as printed, with letters, dashes and slashes. It is NOT the e-way bill no, GSTIN, PAN, order/challan no, HSN code, phone number or the date.';
const GST_CHECK = BILL_NO_HINT + ' Also extract the buyer/recipient GSTIN from the bill (the one in the "Bill To" / buyer address block, NOT the supplier GSTIN). Put it in a field called "buyer_gstin". Return it exactly as printed. Also put the buyer/recipient name from that block in "buyer_name" (the firm the bill is made out to, NOT the supplier).';
const SHAPE = `{
  "bill_no": "", "date": "YYYY-MM-DD or empty", "supplier_name": "", "supplier_gstin": "", "buyer_gstin": "", "buyer_name": "",
  "taxable_value": null, "cgst": null, "sgst": null, "igst": null, "round_off": null, "total_value": null, "tds": null, "net_value": null,
  "issue_wt": null, "wastage_wt": null,
  "items": [{"description":"","hsn":"","huid":"","pcs":null,"gross_wt":null,"less_wt":null,"net_wt":null,"rate":null,"tax_pct":null,"amount":null}]
}`;
const ITEM_RULES = `Rules for items (one entry per printed row of the item table, in the same order, nothing invented):
- description: the row's description exactly as printed (e.g. "GOLD ORNAMENTS (JW)", "JOBWORK SERVICE CHARGES", "FINE GOLD (99.90)", "ADD: COPPER", "REFINING CHARGES"). Never merge two rows into one, and never skip a row.
- On labour / job-work / refining bills the metal rows (gold, silver, copper) carry the WEIGHT and usually no amount, and a separate charges row (JOBWORK / REFINING / MAKING CHARGES, SAC 9988xx) carries the AMOUNT. Keep them as separate items.
- CGST, SGST, IGST, round off, TDS, taxable value and total lines are NOT items: put them only in the top-level fields.
- hsn: the HSN/SAC code column (4-8 digits, e.g. 7113, 711319, 998892). Never put it in huid.
- huid: only a hallmark HUID: exactly 6 letters+digits with at least one letter (e.g. "AB12CD"). Leave "" if none.
- gross_wt / net_wt: weight in grams from the weight / quantity column of THAT row, with every decimal as printed (e.g. 325.860). If there is only one weight column use it for both. A service / charges row usually has no weight: use null.
- pcs: number of pieces from a "Pcs" / "Qty" / "Nos" / "Pass Pcs" / "No. of pieces" column of that row (on hallmarking bills the passed pieces), else null.
- rate: rate if printed, else null. amount: the rupee amount printed on THAT row (null if that row has none). tax_pct: the FULL GST % (CGST 2.5% + SGST 2.5% = 5; IGST 3% = 3); use the same % on every row of the bill.
- Read digits carefully: never drop, add or swap digits; keep the decimal point where it is printed. Check: taxable_value = sum of item amounts, total_value = taxable_value + cgst + sgst + igst + round_off.
- date: the invoice date as YYYY-MM-DD (Indian bills print DD-MM-YYYY or DD/MM/YYYY).
- issue_wt / wastage_wt: labour / cooly bills often print under the item "Issue Wt: 22055.00" and "Less: Wastage@20% 4411.00". Put the Issue Wt number in issue_wt and the wastage weight in wastage_wt, exactly as printed (grams). These lines are NOT items. null if not printed.`;
const VISION_PROMPT = `You are reading a photo of a bill/invoice for an Indian jewellery business. Extract the fields and return ONLY valid JSON (no markdown, no explanation).
Return this structure:
${SHAPE}
Use null for missing numbers. ${GST_CHECK}
${ITEM_RULES}`;
// Compact line format on purpose: Groq's free plan allows only ~1000 output tokens a minute,
// and JSON for a 20+ row statement is longer than that.
// Read strip by strip (a whole page of 20+ small rows makes the AI skip and shift rows),
// in a compact line format (Groq's free plan allows only ~1000 output tokens a minute).
const STMT_LINES = `R|<invoice no>|<invoice date DD-MM-YYYY>|<sub total>|<sgst>|<cgst>|<igst>|<amount>
  (one R line per invoice / sales bill row, top to bottom; leave a value empty if that column is not printed)
P|<date DD-MM-YYYY>|<details as printed, e.g. NEFT, RTGS, CASH, cheque no>|<amount>
  (one P line per payment / receipt row = money the supplier RECEIVED from us: "By Bank", "Received", "Payment", RTGS/NEFT/UPI/cash/cheque, usually in the Credit column)
T|<grand total of the invoice amount column>   (only if a totals row is printed)
C|<credit note amount>   (only if printed)
N|<net amount>   (only if printed)
Rules: invoice no = the "Invoice No" / "Bill No" column exactly as printed (e.g. M-1709/26-27), never the booking no or HUID. Skip header rows and opening / closing balance rows. Amounts as plain numbers WITH the decimal point and without commas (5,12,400.00 → 512400.00). Read every digit carefully; amount = sub total + sgst + cgst + igst.`;
const STATEMENT_PROMPT = `This image is one horizontal strip of a supplier's monthly "Statement of Account" (a table with one invoice per row; columns are usually Invoice No, Booking No, HUID, Invoice Date, Name, Pcs, Sub Total, SGST, CGST, Amount).
Write ONLY these lines, nothing else (no markdown, no explanation). If the strip has no invoice rows, payment rows or totals, write NONE.
${'' /* the line format is shared with STATEMENT_TEXT_PROMPT */}${STMT_LINES}`;
// Same lines, for a statement given as text (PDF text layer, or an Excel sheet as CSV)
const STATEMENT_TEXT_PROMPT = `Below is the text of a supplier's "Statement of Account" / ledger sent to APPACHI JEWELLERY (from a PDF or Excel; columns may be broken or separated by commas).
Write ONLY these lines, nothing else (no markdown, no explanation). If there are no invoice rows, payment rows or totals, write NONE.
${STMT_LINES}

STATEMENT TEXT:
`;
const TEXT_PROMPT = `You are a bill/invoice data extraction assistant for an Indian jewellery business. Extract fields from the following raw OCR text of a bill and return ONLY valid JSON (no markdown, no explanation).
Return this structure:
${SHAPE}
Use null for missing numbers. The OCR text can have misread characters and broken columns; fix obvious OCR mistakes. ${GST_CHECK}
${ITEM_RULES}

OCR TEXT:
`;

async function groq(body, retry = true, overloadTry = 0) {
  if (!process.env.GROQ_API_KEY) throw new Error('AI scan is not set up (GROQ_API_KEY missing).');
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(process.env.GROQ_API_KEY).trim()}` },
    body: JSON.stringify({ temperature: 0, ...body }),
    signal: AbortSignal.timeout(90000),   // a stuck AI call never hangs the page
  }).catch(e => { throw new Error(/abort|timeout/i.test(e.name + e.message) ? 'AI is busy — it took too long. Try again in a minute.' : 'Could not reach the AI: ' + e.message); });
  if (res.status === 429 && retry) {
    // per-minute limit: wait what Groq asks (up to 30 s) and try once more
    const wait = Math.min(30, Math.max(1, parseFloat(res.headers.get('retry-after')) || 6));
    await res.text().catch(() => {});
    await new Promise(r => setTimeout(r, wait * 1000));
    return groq(body, false, overloadTry);
  }
  // Groq "over capacity" / server hiccup: back off and try again (3 s, 8 s, 15 s)
  if ([500, 502, 503, 504].includes(res.status) && overloadTry < 3) {
    await res.text().catch(() => {});
    await new Promise(r => setTimeout(r, [3000, 8000, 15000][overloadTry]));
    return groq(body, retry, overloadTry + 1);
  }
  if (!res.ok) {
    const t = await res.text();
    if (res.status === 429) throw new Error('AI is busy (quota). Try again in a minute.');
    if (res.status >= 500) throw new Error('AI is busy — Groq is overloaded right now. Try again in a minute.');
    throw new Error(`AI error ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '{}';
}
// Groq retires models often — pick from what the account can use right now (cached 1 hour).
let modelCache = { at: 0, ids: [] };
async function groqModels() {
  if (Date.now() - modelCache.at < 3600000 && modelCache.ids.length) return modelCache.ids;
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${String(process.env.GROQ_API_KEY).trim()}` } });
    const d = await r.json();
    modelCache = { at: Date.now(), ids: (d.data || []).filter(m => m.active !== false).map(m => m.id) };
  } catch {}
  return modelCache.ids;
}
const TEXT_PREF = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant'];
const VISION_RE = /(vision|-vl\b|-vl-|scout|maverick|llama-4|gemma-?3|pixtral|multimodal)/i;
// retired / not allowed / blocked for this project → try the next model
const isGone = (e) => /\b(404|400|403)\b/.test(e.message) && /model|image|vision|support|blocked|access|permission/i.test(e.message);
const BLOCKED_MSG = 'Groq has blocked the AI models for this project. Open console.groq.com → Settings → Project → Limits and allow llama-3.3-70b-versatile and meta-llama/llama-4-scout-17b-16e-instruct.';
const allBlocked = (e) => e && /blocked at the project level/i.test(e.message);

async function groqText(prompt) {
  const ids = await groqModels();
  const list = [...TEXT_PREF.filter(m => !ids.length || ids.includes(m)), ...ids.filter(m => /gpt-oss|llama|qwen/i.test(m) && !TEXT_PREF.includes(m) && !/guard|whisper|tts|vision|scout|maverick/i.test(m))];
  let last;
  for (const model of list.length ? list : TEXT_PREF) {
    try { return await groq({ model, messages: [{ role: 'user', content: prompt }], response_format: { type: 'json_object' } }); }
    catch (e) { last = e; if (!isGone(e)) throw e; }
  }
  if (allBlocked(last)) { const err = new Error(BLOCKED_MSG); err.gone = true; throw err; }
  if (last) last.gone = true;
  throw last || Object.assign(new Error('No AI text model available on Groq.'), { gone: true });
}
// Plain text answer (no JSON mode) from the first text model that works
async function groqPlain(prompt) {
  const ids = await groqModels();
  const list = [...TEXT_PREF.filter(m => !ids.length || ids.includes(m)), ...ids.filter(m => /gpt-oss|llama|qwen/i.test(m) && !TEXT_PREF.includes(m) && !/guard|whisper|tts|vision|scout|maverick|safeguard/i.test(m))];
  let last;
  for (const model of list.length ? list : TEXT_PREF) {
    try { return await groq({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 4000, ...(/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}) }); }
    catch (e) { last = e; if (!isGone(e)) throw e; }
  }
  if (allBlocked(last)) throw new Error(BLOCKED_MSG);
  throw last || new Error('No AI text model available on Groq.');
}
async function groqVision(prompt, mime, b64) {
  // qwen3.x models read photos too (tested on our bills: far better than the browser OCR text)
  const all = await groqModels();
  const ids = [...all.filter(m => /qwen/i.test(m) && !/guard/i.test(m)), ...all.filter(m => VISION_RE.test(m) && !/qwen/i.test(m))];
  if (!ids.length) throw new Error('Groq has no photo-reading model right now. Retake the photo straight and clear so the text scan can read it.');
  let last;
  for (const model of ids) {
    try { return await groq({ model, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } }] }] }); }
    catch (e) { last = e; if (!isGone(e)) throw e; }
  }
  if (allBlocked(last)) throw new Error(BLOCKED_MSG);
  throw new Error('Groq could not read the photo (' + (last?.message || 'no model').slice(0, 120) + '). Retake it straight and clear so the text scan can read it.');
}

function parseJSON(raw) {
  const s = String(raw).replace(/<think>[\s\S]*?<\/think>/gi, '');
  try { return JSON.parse(s.replace(/^\s*```[a-z]*\n?/i, '').replace(/```\s*$/i, '').trim()); } catch {}
  const a = s.indexOf('{'), b = s.lastIndexOf('}'); // JSON with some words around it
  try { return a >= 0 && b > a ? JSON.parse(s.slice(a, b + 1)) : {}; } catch { return {}; }
}

// Clean what the AI returned: numbers as numbers, HSN codes never in the HUID box.
function tidyFields(f) {
  const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(String(v).replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? n : null; };
  for (const k of ['taxable_value', 'cgst', 'sgst', 'igst', 'round_off', 'total_value', 'tds', 'net_value', 'issue_wt', 'wastage_wt']) if (k in f) f[k] = num(f[k]);
  if (f.bill_no) f.bill_no = String(f.bill_no).trim().replace(/^(invoice|inv|bill)\s*(no\.?|number)?\s*[:.-]?\s*/i, '');
  if (Array.isArray(f.items)) {
    f.items = f.items.filter(it => it && typeof it === 'object').map(it => {
      for (const k of ['pcs', 'gross_wt', 'less_wt', 'net_wt', 'rate', 'tax_pct', 'amount']) it[k] = num(it[k]);
      const h = String(it.huid || '').replace(/\s/g, '').toUpperCase();
      it.huid = /^[A-Z0-9]{6}$/.test(h) && /[A-Z]/.test(h) ? h : '';
      if (it.description) it.description = String(it.description).trim().toUpperCase();
      return it;
    }).filter(it => it.description || it.net_wt || it.gross_wt || it.amount)
      // tax / total lines the AI sometimes lists as rows
      .filter(it => it.net_wt || it.gross_wt || !/^(C\s*GST|S\s*GST|I\s*GST|ROUND\s*OFF|ROUNDING|TDS|TCS|TAXABLE|SUB\s*TOTAL|GRAND\s*TOTAL|TOTAL|NET\s*(AMOUNT|PAYABLE))\b/i.test(it.description || ''));
    // GST % from the bill's own tax ÷ taxable (the AI often gives the CGST half, e.g. 9 for 18)
    const tax = (f.cgst || 0) + (f.sgst || 0) + (f.igst || 0);
    if (f.taxable_value > 0 && tax > 0) {
      const pct = (tax / f.taxable_value) * 100;
      const near = [0.25, 1.5, 3, 5, 12, 18, 28].find(r => Math.abs(r - pct) < Math.max(0.15, r * 0.03));
      if (near) f.items.forEach(it => { it.tax_pct = near; });
    }
  }
  return f;
}

// Our GSTIN: APPACHI JEWELLERY PVT LTD (firm.js). OUR_GSTIN_2 can add another if ever needed.
function gstMatches(extracted) {
  const norm = (s) => String(s || '').replace(/\s/g, '').toUpperCase();
  const a = norm(extracted);
  if (!a) return false;
  return [require('./firm').FIRM_GSTIN, process.env.OUR_GSTIN_2].filter(Boolean).map(norm).some(b => {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    let diff = 0; // tolerate up to 2 OCR mistakes (O/0, I/1)
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 2) return false;
    return true;
  });
}

function registerPhotos({ api, db, nowIso, who }) {
  const photoHash = require('./photohash').registerPhotoHash({ db, nowIso });
  async function init() {
    await db.execute(`CREATE TABLE IF NOT EXISTS pp_upload_sessions (
      token TEXT PRIMARY KEY, firm INTEGER, label TEXT, urls TEXT NOT NULL DEFAULT '[]',
      created_by TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    )`);
    await db.execute({ sql: 'DELETE FROM pp_upload_sessions WHERE expires_at < ?', args: [nowIso()] });
    // New photos wait here until the bill is saved; only then do they go to Cloudinary.
    await db.execute(`CREATE TABLE IF NOT EXISTS pp_temp_photos (
      id TEXT PRIMARY KEY, firm INTEGER, mime TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL
    )`);
    // Inbox: bill photos snapped on the phone any time, waiting to be entered (never thrown away)
    await db.execute(`CREATE TABLE IF NOT EXISTS pp_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, firm INTEGER NOT NULL, temp_id TEXT, url TEXT NOT NULL, note TEXT,
      status TEXT NOT NULL DEFAULT 'new', created_by TEXT, created_by_name TEXT, created_at TEXT NOT NULL,
      done_at TEXT, done_url TEXT
    )`);
    await cleanTemp();
  }
  // Never-saved photos are thrown away after 7 days.
  async function cleanTemp() {
    await db.execute({ sql: "DELETE FROM pp_temp_photos WHERE created_at < ? AND id NOT IN (SELECT temp_id FROM pp_inbox WHERE status = 'new' AND temp_id IS NOT NULL)", args: [new Date(Date.now() - 7 * 86400000).toISOString()] }).catch(() => {});
  }
  setInterval(cleanTemp, 6 * 3600000).unref();

  const folderFor = (firm) => `purchase_pro/${Number(firm) === 1 ? 'aj' : 'ajpvt'}/bills`;

  // ── Temporary photos ──
  // URL: /purchase-pro/api/temp/<id>[?rot=90|180|270][&crop=x,y,w,h]
  // (turned first, then crop = fractions of the turned photo, 0–1)
  const TEMP_RE = /^\/purchase-pro\/api\/temp\/([a-f0-9]{24})(?:\.pdf)?(?:\?(?:rot=(90|180|270))?&?(?:crop=([\d.]+),([\d.]+),([\d.]+),([\d.]+))?)?$/;
  async function storeTemp(file, firm) {
    let { buffer, mimetype } = file;
    if (mimetype !== 'application/pdf') {
      // phone photos are big — keep a clear 2400px JPG, turned the right way up
      try {
        buffer = await sharp(buffer).rotate().resize(2400, 2400, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        mimetype = 'image/jpeg';
      } catch {} // e.g. HEIC this sharp can't open — keep the original, Cloudinary converts it on save
    }
    if (buffer.length > 8 * 1024 * 1024) throw new Error('File is too big (over 8 MB).');
    const id = crypto.randomBytes(12).toString('hex');
    await db.execute({ sql: 'INSERT INTO pp_temp_photos (id, firm, mime, data, created_at) VALUES (?,?,?,?,?)', args: [id, Number(firm) || 2, mimetype, buffer, nowIso()] });
    return `/purchase-pro/api/temp/${id}${mimetype === 'application/pdf' ? '.pdf' : ''}`;
  }
  // Bytes of a temp photo with its crop applied, or null if it is not a (live) temp URL.
  async function readTemp(url) {
    const m = String(url).match(TEMP_RE);
    if (!m) return null;
    const r = await db.execute({ sql: 'SELECT mime, data FROM pp_temp_photos WHERE id = ?', args: [m[1]] });
    if (!r.rows[0]) throw new Error('A photo was not saved in time and has expired (photos are kept 7 days until the bill is saved). Please attach it again.');
    let buf = Buffer.from(r.rows[0].data), mime = r.rows[0].mime;
    if (m[2] && mime.startsWith('image/')) {
      buf = await sharp(buf).rotate(Number(m[2])).jpeg({ quality: 88 }).toBuffer();
      mime = 'image/jpeg';
    }
    if (m[3] && mime.startsWith('image/')) {
      const img = sharp(buf);
      const { width: W, height: H } = await img.metadata();
      const [x, y, w, h] = m.slice(3, 7).map(Number);
      const left = Math.max(0, Math.round(x * W)), top = Math.max(0, Math.round(y * H));
      const box = { left, top, width: Math.max(1, Math.min(W - left, Math.round(w * W))), height: Math.max(1, Math.min(H - top, Math.round(h * H))) };
      buf = await img.extract(box).jpeg({ quality: 88 }).toBuffer();
      mime = 'image/jpeg';
    }
    return { id: m[1], buf, mime };
  }
  const isTemp = (u) => TEMP_RE.test(String(u));
  // Called when a bill is saved: temp photos → Cloudinary, everything else kept as it is.
  async function finalizePhotos(urls, firm, label) {
    const out = [], done = [];
    for (const u of urls) {
      const t = await readTemp(u);
      if (!t) { if (/^https:\/\//.test(u)) out.push(u); continue; }
      const cloud = await uploadBuffer(t.buf, t.mime, { folder: folderFor(firm), publicId: safeId(label) });
      out.push(cloud);
      done.push(t.id);
      photoHash.record(cloud, t.buf);   // fingerprint for the duplicate photo check
      await db.execute({ sql: "UPDATE pp_inbox SET status = 'done', done_at = ?, done_url = ? WHERE temp_id = ? AND status = 'new'", args: [nowIso(), cloud, t.id] }).catch(() => {});
    }
    for (const id of new Set(done)) await db.execute({ sql: 'DELETE FROM pp_temp_photos WHERE id = ?', args: [id] }).catch(() => {});
    return [...new Set(out)];
  }

  api.get('/temp/:id', async (req, res) => {
    try {
      const p = [req.query.rot ? `rot=${req.query.rot}` : '', req.query.crop ? `crop=${req.query.crop}` : ''].filter(Boolean).join('&');
      const q = p ? `?${p}` : '';
      const t = await readTemp(`/purchase-pro/api/temp/${req.params.id}${q}`).catch(() => null);
      if (!t) return res.status(404).send('Photo expired');
      res.set({ 'Content-Type': t.mime, 'Cache-Control': 'private, max-age=86400' }).send(t.buf);
    } catch (e) { res.status(500).send(e.message); }
  });

  // PC upload (gated) — kept temporary until the bill is saved
  api.post('/photos', upload.single('photo'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file received.' });
      if (!OK_MIME.test(req.file.mimetype)) return res.status(400).json({ error: 'Only photos (JPG, PNG, WEBP, HEIC) or PDF.' });
      // already on a bill? (same photo uploaded again) → the page warns
      const [url, dup] = await Promise.all([storeTemp(req.file, req.body.firm), photoHash.findDup(req.file.buffer)]);
      res.json({ url, dup });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Phone upload session: the PC shows a QR code, the phone opens /purchase-pro/m/<token>.
  api.post('/upload-sessions', async (req, res) => {
    try {
      const token = crypto.randomBytes(12).toString('hex');
      const now = Date.now();
      await db.execute({
        sql: 'INSERT INTO pp_upload_sessions (token, firm, label, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)',
        args: [token, Number(req.body?.firm) || 2, String(req.body?.label || '').slice(0, 80), who(req).id, new Date(now).toISOString(), new Date(now + 30 * 60000).toISOString()],
      });
      res.json({ token, url: `/purchase-pro/m/${token}` });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  api.get('/upload-sessions/:token', async (req, res) => {
    try {
      const r = await db.execute({ sql: 'SELECT urls, expires_at FROM pp_upload_sessions WHERE token = ?', args: [req.params.token] });
      if (!r.rows[0]) return res.status(404).json({ error: 'Upload link not found.' });
      res.json({ urls: JSON.parse(r.rows[0].urls || '[]'), expired: r.rows[0].expires_at < nowIso() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── Inbox ──
  const tempIdOf = (u) => (String(u).match(/\/temp\/([a-f0-9]{24})/) || [])[1] || null;
  api.post('/inbox', upload.single('photo'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No photo received.' });
      if (!OK_MIME.test(req.file.mimetype)) return res.status(400).json({ error: 'Only photos (JPG, PNG, WEBP, HEIC) or PDF.' });
      const firm = Number(req.body.firm) || 2, u = who(req);
      const url = await storeTemp(req.file, firm);
      await db.execute({ sql: 'INSERT INTO pp_inbox (firm, temp_id, url, note, created_by, created_by_name, created_at) VALUES (?,?,?,?,?,?,?)',
        args: [firm, tempIdOf(url), url, String(req.body.note || '').slice(0, 200) || null, u.id, u.name, nowIso()] });
      const n = await db.execute({ sql: "SELECT COUNT(*) AS n FROM pp_inbox WHERE firm = ? AND status = 'new'", args: [firm] });
      res.json({ url, waiting: Number(n.rows[0].n) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  api.get('/inbox', async (req, res) => {
    try {
      const firm = Number(req.query.firm) || 2, status = req.query.status === 'done' ? 'done' : 'new';
      const r = await db.execute({ sql: `SELECT i.*, b.id AS bill_id, b.bill_no, b.kind, p.name AS party_name FROM pp_inbox i
          LEFT JOIN pp_bills b ON i.done_url IS NOT NULL AND b.deleted_at IS NULL AND b.photos LIKE '%' || i.done_url || '%'
          LEFT JOIN pp_parties p ON p.id = b.party_id
          WHERE i.firm = ? AND i.status = ? ORDER BY i.created_at ${status === 'done' ? 'DESC LIMIT 200' : 'ASC'}`, args: [firm, status] });
      res.json(r.rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  api.get('/inbox/count', async (req, res) => {
    try {
      const r = await db.execute({ sql: "SELECT COUNT(*) AS n FROM pp_inbox WHERE firm = ? AND status = 'new'", args: [Number(req.query.firm) || 2] });
      res.json({ n: Number(r.rows[0].n) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  api.patch('/inbox/:id', async (req, res) => {
    try {
      await db.execute({ sql: 'UPDATE pp_inbox SET note = ? WHERE id = ?', args: [String(req.body?.note || '').slice(0, 200) || null, Number(req.params.id)] });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Not a bill (blurry, duplicate…): removed from the Inbox and the photo thrown away
  api.delete('/inbox/:id', async (req, res) => {
    try {
      const r = await db.execute({ sql: "SELECT temp_id FROM pp_inbox WHERE id = ? AND status = 'new'", args: [Number(req.params.id)] });
      if (!r.rows[0]) return res.status(404).json({ error: 'Not in the Inbox any more.' });
      await db.execute({ sql: "UPDATE pp_inbox SET status = 'deleted', done_at = ? WHERE id = ?", args: [nowIso(), Number(req.params.id)] });
      if (r.rows[0].temp_id) await db.execute({ sql: 'DELETE FROM pp_temp_photos WHERE id = ?', args: [r.rows[0].temp_id] }).catch(() => {});
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // AI scan (gated)
  api.post('/scan', async (req, res) => {
    try {
      const { image_url, ocr_text } = req.body || {};
      const temp = isTemp(image_url) ? await readTemp(image_url) : null;
      const okImg = temp ? temp.mime.startsWith('image/')
        : image_url && /^https:\/\/res\.cloudinary\.com\//.test(image_url) && !/\/raw\/|\.pdf($|\?)/i.test(image_url);
      async function vision() {
        let buf;
        if (temp) buf = await sharp(temp.buf).resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        else {
          // always a clear JPG, max 1600px (a crop step in the URL still applies — relative coords)
          const src = image_url.includes('/image/upload/') ? image_url.replace('/image/upload/', '/image/upload/w_1600,h_1600,c_limit,q_85,f_jpg/') : image_url;
          const img = await fetch(src);
          if (!img.ok) throw new Error('Could not read the photo.');
          buf = Buffer.from(await img.arrayBuffer());
        }
        return parseJSON(await groqVision(VISION_PROMPT, 'image/jpeg', buf.toString('base64')));
      }
      const hasText = ocr_text && String(ocr_text).trim().length > 40;
      let fields;
      // 1st choice: the AI reads the photo itself. Browser OCR text of a phone photo is too garbled
      // (lost bill numbers, wrong weights, mixed-up rows) — it is only the fallback now.
      if (okImg) {
        try { fields = await vision(); } catch (e) { if (!hasText) throw e; }
        if (fields && !Object.keys(fields).length) fields = undefined;
      }
      if (fields === undefined) {
        if (!hasText) return res.status(400).json({ error: 'Upload a bill photo first.' });
        fields = parseJSON(await groqText(TEXT_PROMPT + String(ocr_text).slice(0, 12000)));
      }
      tidyFields(fields);
      fields.gst_valid = gstMatches(fields.buyer_gstin) || gstMatches(fields.our_gstin);
      // billed to someone else (e.g. FINE JEWELS): a buyer GSTIN that is not ours, or a buyer name without APPACHI
      const bName = String(fields.buyer_name || '').trim(), bGst = String(fields.buyer_gstin || '').replace(/\s/g, '');
      fields.other_buyer = (bGst.length >= 10 && !fields.gst_valid) || (bName && !/appachi/i.test(bName)) ? (bName || bGst) : '';
      res.json({ fields });
    } catch (e) { res.status(/quota/.test(e.message) ? 429 : 500).json({ error: e.message }); }
  });

  // ── Monthly statement scan (e.g. hallmarking centre's "Statement of account") ──
  // Reads every invoice row so the screen can tick each one off against our bills.
  // AI scan of an issue voucher photo (gold / silver given to a worker)
  const ISSUE_PROMPT = `You are reading a photo of an ISSUE VOUCHER from an Indian jewellery business: gold or silver weight given to a worker / goldsmith / refinery.
Return ONLY valid JSON (no markdown):
{"issue_no": "", "date": "YYYY-MM-DD or empty", "worker_name": "", "metal": "GOLD or SILVER or empty", "voucher_type": "BULLION or REFINERY or OLD SILVER or empty", "description": "", "pcs": 0, "gross_wt": 0, "net_wt": 0}
Rules:
- voucher_type: from the voucher's printed title / heading and contents. "Bullion issue" or bullion / fine bar given → BULLION. Given to a refinery or for refining → REFINERY. Old silver given → OLD SILVER. Not clear → empty.
- issue_no: the voucher / issue number exactly as printed (e.g. "OGIV/NOV26/3", "OSIV/NOV26/12", "IV-0042").
- worker_name: the person / firm the metal is ISSUED TO (not our own company APPACHI).
- description: what was given, short (e.g. "22K OLD GOLD", "FINE SILVER BAR"). Several lines → join with " + ".
- weights in grams as plain numbers (no "g"). If there are several lines, give the TOTALS. If only one weight is shown, put it in both gross_wt and net_wt.
- Dates printed as DD/MM/YYYY or DD-MM-YY must be converted to YYYY-MM-DD.
- Unknown → empty string or 0. Never guess.`;
  api.post('/scan-issue', async (req, res) => {
    try {
      const { image_url } = req.body || {};
      let buf;
      if (isTemp(image_url)) {
        const t = await readTemp(image_url);
        if (!t.mime.startsWith('image/')) return res.status(400).json({ error: 'AI scan reads photos, not PDF.' });
        buf = await sharp(t.buf).resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      } else if (image_url && /^https:\/\/res\.cloudinary\.com\//.test(image_url) && !/\/raw\/|\.pdf($|\?)/i.test(image_url)) {
        const src = image_url.includes('/image/upload/') ? image_url.replace('/image/upload/', '/image/upload/w_1600,h_1600,c_limit,q_85,f_jpg/') : image_url;
        const img = await fetch(src);
        if (!img.ok) throw new Error('Could not read the photo.');
        buf = Buffer.from(await img.arrayBuffer());
      } else return res.status(400).json({ error: 'Attach a photo first.' });
      const f = parseJSON(await groqVision(ISSUE_PROMPT, 'image/jpeg', buf.toString('base64'))) || {};
      const num = (v) => { const x = Number(String(v ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0; };
      const out = {
        issue_no: String(f.issue_no || '').trim().toUpperCase(),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(f.date || '')) ? f.date : '',
        worker_name: String(f.worker_name || '').trim(),
        metal: /SILVER/i.test(f.metal || '') ? 'SILVER' : /GOLD/i.test(f.metal || '') ? 'GOLD' : '',
        description: String(f.description || '').trim().toUpperCase(),
        pcs: Math.round(num(f.pcs)), gross_wt: num(f.gross_wt), net_wt: num(f.net_wt),
      };
      if (!out.net_wt && out.gross_wt) out.net_wt = out.gross_wt;
      if (!out.gross_wt && out.net_wt) out.gross_wt = out.net_wt;
      // Voucher type: past vouchers with the same number prefix (e.g. "OSIV/…") win; else what the AI read.
      const VT = { BULLION: 'BULLION ISSUE VOUCHER', 'BULLION ISSUE VOUCHER': 'BULLION ISSUE VOUCHER', REFINERY: 'REFINERY', 'OLD SILVER': 'OLD SILVER' };
      out.voucher_type = VT[String(f.voucher_type || '').trim().toUpperCase()] || '';
      const pre = (out.issue_no.match(/^[A-Z]+(?=[\/\-\s])/) || [])[0];
      if (pre) {
        try {
          const r = await db.execute({ sql: `SELECT item_type FROM pp_issues WHERE deleted_at IS NULL AND (issue_no LIKE ? OR issue_no LIKE ?) AND UPPER(item_type) IN ('BULLION ISSUE VOUCHER','REFINERY','OLD SILVER') ORDER BY id DESC LIMIT 1`, args: [pre + '/%', pre + '-%'] });
          if (r.rows[0]) out.voucher_type = String(r.rows[0].item_type).toUpperCase();
        } catch {}
      }
      res.json({ fields: out });
    } catch (e) { res.status(/busy|overloaded|429|503/i.test(e.message) ? 503 : 500).json({ error: e.message }); }
  });

  // Supplier statement → every invoice row and payment row on it.
  // Takes any mix of: image_urls (photos, or PDF pages the browser turned into images) and
  // texts (PDF text layer / Excel sheets converted in the browser). image_url (one photo) still works.
  // Runs in the background: POST starts a job, GET /scan-statement/:id shows progress / result.
  const stmtJobs = new Map();
  api.post('/scan-statement', (req, res) => {
    const id = require('crypto').randomBytes(8).toString('hex');
    const job = { step: 'Starting…', done: false, at: Date.now() };
    stmtJobs.set(id, job);
    for (const [k, j] of stmtJobs) if (Date.now() - j.at > 3600000) stmtJobs.delete(k);
    readStatement(req.body || {}, (t) => { job.step = t; })
      .then(out => { job.result = out; }, e => { job.error = e.message; job.status = e.status || (/quota|busy/.test(e.message) ? 429 : 500); })
      .finally(() => { job.done = true; });
    res.json({ job: id });
  });
  api.get('/scan-statement/:id', (req, res) => {
    const j = stmtJobs.get(req.params.id);
    if (!j) return res.status(404).json({ error: 'This reading was lost (server restarted). Press Read statement again.' });
    res.json({ done: j.done, step: j.step, result: j.result || null, error: j.error || null });
  });
  async function readStatement(b, onStep) {
    const fail = (status, msg) => Object.assign(new Error(msg), { status });
    {
      const urls = [...(Array.isArray(b.image_urls) ? b.image_urls : []), ...(b.image_url ? [b.image_url] : [])].filter(Boolean).slice(0, 12);
      const texts = (Array.isArray(b.texts) ? b.texts : []).map(t => String(t || '')).filter(t => t.trim()).slice(0, 20);
      if (!urls.length && !texts.length) throw fail(400, 'Add the statement first (photo, PDF or Excel).');
      const num = (v) => { if (v === null || v === undefined || String(v).trim() === '') return null; const n = Number(String(v).replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? n : null; };
      const isoDate = (d) => { const m = String(d || '').trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/); if (!m) return ''; const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; };
      const rows = [], pays = [], seen = new Set(), seenPay = new Set(); let total = null, credit = null, net = null;
      // one answer (R / P / T / C / N lines) → rows; the same row read twice (strip overlap, page repeat) counts once
      const take = (raw) => {
        for (const line of String(raw).replace(/<think>[\s\S]*?<\/think>/gi, '').split(/\r?\n/)) {
          const p = line.replace(/^[\s`*-]+/, '').split('|').map(x => x.trim());
          if (p[0] === 'R' && p.length >= 4) {
            const inv = p[1].toUpperCase().replace(/\s+/g, '');
            if (!inv || seen.has(inv)) continue;
            seen.add(inv);
            // exactly 8 fields = sub|sgst|cgst|igst|amount in place; otherwise amount = the last number on the line
            const vals = p.slice(3).map(num), lastNum = [...vals].reverse().find(v => v != null) ?? null;
            const [sub, sg, cg, ig, amt] = p.length === 8 ? vals.slice(0, 5) : [vals[0] ?? null, null, null, null, lastNum];
            const r = { invoice_no: inv, date: isoDate(p[2]), sub_total: sub, sgst: sg, cgst: cg, igst: ig, amount: amt };
            if (sub != null && amt != null) r.row_ok = Math.abs(sub + (sg || 0) + (cg || 0) + (ig || 0) - amt) <= 1.01;
            rows.push(r);
          } else if (p[0] === 'P' && p.length >= 3) {
            const amt = num(p[p.length - 1]), date = isoDate(p[1]);
            if (amt == null || !amt) continue;
            const k = date + '|' + amt + '|' + (p.length >= 4 ? p[2] : '');
            if (seenPay.has(k)) continue;
            seenPay.add(k);
            pays.push({ date, details: p.length >= 4 ? p[2] : '', amount: Math.abs(amt) });
          } else if (p[0] === 'T' && num(p[1]) != null) total = num(p[1]);
          else if (p[0] === 'C' && num(p[1]) != null) credit = num(p[1]);
          else if (p[0] === 'N' && num(p[1]) != null) net = num(p[1]);
        }
      };
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      // the free plan's per-minute limit: wait and go on
      const retry = async (fn) => { for (let k = 0; ; k++) { try { return await fn(); } catch (e) { if (!/quota|busy/i.test(e.message) || k >= 3) throw e; await wait(20000); } } };

      let part = 0; const parts = urls.length * 4 + Math.min(30, texts.reduce((t, x) => t + Math.ceil(x.length / 4500), 0));
      const tick = () => onStep(`AI is reading part ${++part} of about ${Math.max(part, parts)}…`);
      // ── photos: overlapping horizontal strips over each photo (header/logo strips just answer NONE)
      for (const url of urls) {
        let buf;
        if (isTemp(url)) {
          const t = await readTemp(url);
          if (!t.mime.startsWith('image/')) throw fail(400, 'A PDF must be opened on this page (it is read page by page) — upload it again.');
          buf = t.buf;
        } else if (/^https:\/\/res\.cloudinary\.com\//.test(url)) {
          const img = await fetch(url); if (!img.ok) throw new Error('Could not read a photo.');
          buf = Buffer.from(await img.arrayBuffer());
        } else continue;
        const { width: W, height: H } = await sharp(buf).rotate().metadata();
        const n = Math.min(6, Math.max(2, Math.round(H / Math.max(W * 0.33, 1)))), step = H / n, ov = Math.round(step * 0.18);
        for (let i = 0; i < n; i++) {
          const y0 = Math.max(0, Math.round(i * step - ov)), y1 = Math.min(H, Math.round((i + 1) * step + ov));
          const strip = await sharp(buf).rotate().extract({ left: 0, top: y0, width: W, height: y1 - y0 }).resize({ width: 2000, withoutEnlargement: false }).jpeg({ quality: 90 }).toBuffer();
          tick(); take(await retry(() => groqVision(STATEMENT_PROMPT, 'image/jpeg', strip.toString('base64'))));
        }
      }
      // ── text (PDF text layer / Excel): in chunks of whole lines, small enough for the per-minute limit
      const chunks = [];
      for (const t of texts) {
        let cur = '';
        for (const line of t.split(/\r?\n/)) {
          if (cur.length + line.length > 4500 && cur) { chunks.push(cur); cur = ''; }
          cur += line.slice(0, 1000) + '\n';
        }
        if (cur.trim()) chunks.push(cur);
      }
      for (const c of chunks.slice(0, 30)) { tick(); take(await retry(() => groqPlain(STATEMENT_TEXT_PROMPT + c))); }

      const out = { rows, payments: pays, total, credit_note: credit, net };
      if (!rows.length && !pays.length) throw fail(422, 'Could not read any invoice or payment rows. For a photo: straight, flat and close enough to read. For a PDF / Excel: make sure it is the supplier statement.');
      const sum = Math.round(rows.reduce((t, r) => t + (r.amount || 0), 0) * 100) / 100;
      out.rows_sum = sum;
      out.total_ok = out.total == null ? null : Math.abs(sum - out.total) < 1;
      return out;
    }
  }

  // ── Public (no login): the phone page + its upload endpoint. Token = access. ──
  const pub = express.Router();
  async function liveSession(token) {
    const r = await db.execute({ sql: 'SELECT * FROM pp_upload_sessions WHERE token = ? AND expires_at > ?', args: [String(token), nowIso()] });
    return r.rows[0] || null;
  }
  pub.get('/m/:token', (req, res) => res.sendFile(require('path').join(__dirname, 'mobile.html')));
  pub.get('/m/:token/info', async (req, res) => {
    const s = await liveSession(req.params.token).catch(() => null);
    if (!s) return res.status(404).json({ error: 'This upload link has expired. Make a new QR code on the computer.' });
    res.json({ label: s.label, count: JSON.parse(s.urls || '[]').length });
  });
  pub.post('/m/:token/photo', upload.single('photo'), async (req, res) => {
    try {
      const s = await liveSession(req.params.token);
      if (!s) return res.status(404).json({ error: 'This upload link has expired.' });
      if (!req.file || !OK_MIME.test(req.file.mimetype)) return res.status(400).json({ error: 'Only photos or PDF.' });
      const url = await storeTemp(req.file, s.firm); // goes to Cloudinary only when the bill is saved
      // Append atomically so two quick uploads don't overwrite each other.
      await db.execute({
        sql: `UPDATE pp_upload_sessions SET urls = json_insert(urls, '$[#]', ?) WHERE token = ?`,
        args: [url, s.token],
      });
      const n = await db.execute({ sql: 'SELECT json_array_length(urls) AS n FROM pp_upload_sessions WHERE token = ?', args: [s.token] });
      res.json({ url, count: Number(n.rows[0].n) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return { init, publicRouter: pub, finalizePhotos, isTemp, photoHash };
}

module.exports = { registerPhotos, groq, groqModels, groqPlain, STATEMENT_TEXT_PROMPT };
