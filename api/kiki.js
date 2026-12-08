// API für die Kiki-Seiten (Vercel Serverless Function, Pfad: /api/kiki)
// Speicher: Neon (Postgres) über den HTTP-Endpunkt, ohne zusätzliche Pakete.
// Gespeichert werden nur Vorname, Schuhmaße, Platz und Fortschritt.
const crypto = require('crypto');
const VIDEOS = require('./_kiki_videos.js');

const DB_URL = process.env.KIKI_DATABASE_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
const SQL_ENDPOINT = process.env.KIKI_SQL_ENDPOINT || ''; // nur für lokale Tests
const ADMIN = process.env.KIKI_ADMIN || '';

// Die sechs freien Plätze. Die zentrale Position ist fest vergeben und taucht hier nicht auf.
const SLOTS = {
  lh: 'Links hinten',
  lv: 'Links vorn',
  hm1: 'Hinter der Mitte 1',
  hm2: 'Hinter der Mitte 2',
  rv: 'Rechts vorn',
  rh: 'Rechts hinten'
};

function endpoint() {
  if (SQL_ENDPOINT) return SQL_ENDPOINT;
  const u = new URL(DB_URL.replace(/^postgres(ql)?:/, 'https:'));
  return 'https://' + u.host + '/sql';
}

async function sql(query, params) {
  if (!DB_URL) throw new Error('Datenbank nicht verbunden');
  const r = await fetch(endpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': DB_URL,
      'Neon-Raw-Text-Output': 'true'
    },
    body: JSON.stringify({ query, params: params || [] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.message) throw new Error(j.message || 'Datenbankfehler ' + r.status);
  return j.rows || [];
}

let ready = null;
function init() {
  if (!ready) {
    ready = (async () => {
      await sql('CREATE TABLE IF NOT EXISTS kiki_members (token text PRIMARY KEY, data jsonb NOT NULL, created bigint NOT NULL)');
      await sql('CREATE TABLE IF NOT EXISTS kiki_slots (slot text PRIMARY KEY, token text NOT NULL)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const cleanName = (s) => String(s || '').replace(/[<>]/g, '').trim().slice(0, 40);
const validToken = (k) => typeof k === 'string' && /^[A-Za-z0-9_-]{8,32}$/.test(k);

async function getMember(k) {
  if (!validToken(k)) return null;
  const rows = await sql('SELECT data FROM kiki_members WHERE token = $1', [k]);
  return rows.length ? parse(rows[0].data) : null;
}
const saveMember = (k, m) =>
  sql(
    'INSERT INTO kiki_members (token, data, created) VALUES ($1, $2::jsonb, $3) ON CONFLICT (token) DO UPDATE SET data = EXCLUDED.data',
    [k, JSON.stringify(m), m.created || Date.now()]
  );

async function takenSlots() {
  const rows = await sql('SELECT slot, token FROM kiki_slots');
  const out = {};
  rows.forEach((r) => (out[r.slot] = r.token));
  return out; // slot -> token
}

async function allMembers() {
  const rows = await sql('SELECT token, data FROM kiki_members ORDER BY created');
  return rows.map((r) => ({ k: r.token, ...parse(r.data) }));
}

function isAdmin(pw) {
  if (!ADMIN || typeof pw !== 'string') return false;
  const a = Buffer.from(pw), b = Buffer.from(ADMIN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Slot für ein Mitglied belegen (atomar über den Primärschlüssel). true, wenn es geklappt hat.
async function claim(k, m, slot) {
  if (m.slot === slot) return true;
  const ins = await sql(
    'INSERT INTO kiki_slots (slot, token) VALUES ($1, $2) ON CONFLICT (slot) DO NOTHING RETURNING slot',
    [slot, k]
  );
  if (!ins.length) {
    const cur = await sql('SELECT token FROM kiki_slots WHERE slot = $1', [slot]);
    if (!cur.length || cur[0].token !== k) return false;
  }
  if (m.slot && m.slot !== slot) await sql('DELETE FROM kiki_slots WHERE slot = $1 AND token = $2', [m.slot, k]);
  m.slot = slot;
  await saveMember(k, m);
  return true;
}

const freeSlot = (k, m) => (m.slot ? sql('DELETE FROM kiki_slots WHERE slot = $1 AND token = $2', [m.slot, k]) : null);

function videoList(m) {
  return VIDEOS.map((v) => ({
    id: v.id,
    title: v.title,
    desc: v.desc,
    embed: v.embed || '',
    mp4: v.mp4 || '',
    available: !!(v.embed || v.mp4),
    done: !!(m.progress && m.progress[v.id])
  }));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  const send = (code, obj) => res.status(code).json(obj);
  try {
    const q = req.method === 'GET' ? req.query || {} : req.body || {};
    const a = q.a;
    await init();

    // Öffentlich: nur welche Plätze vergeben sind, ohne Namen
    if (a === 'slots') {
      const t = await takenSlots();
      return send(200, { taken: Object.keys(t).filter((s) => SLOTS[s]) });
    }

    // Admin
    if (typeof a === 'string' && a.startsWith('admin_')) {
      if (!isAdmin(q.admin)) return send(401, { error: 'Passwort falsch' });
      if (a === 'admin_list') {
        const members = await allMembers();
        return send(200, { members, slots: SLOTS, videos: VIDEOS.map((v) => ({ id: v.id, title: v.title })) });
      }
      if (a === 'admin_add') {
        const name = cleanName(q.name);
        if (!name) return send(400, { error: 'Name fehlt' });
        const k = crypto.randomBytes(9).toString('base64url');
        const m = { name, slot: null, laenge: null, groesse: null, progress: {}, created: Date.now() };
        await saveMember(k, m);
        if (q.slot && SLOTS[q.slot]) {
          const ok = await claim(k, m, q.slot);
          if (!ok) return send(200, { ok: true, k, warning: 'Platz war schon vergeben' });
        }
        return send(200, { ok: true, k });
      }
      if (a === 'admin_slot') {
        const m = await getMember(q.k);
        if (!m) return send(404, { error: 'Unbekannt' });
        if (!q.slot) {
          await freeSlot(q.k, m);
          m.slot = null;
          await saveMember(q.k, m);
          return send(200, { ok: true });
        }
        if (!SLOTS[q.slot]) return send(400, { error: 'Platz unbekannt' });
        const ok = await claim(q.k, m, q.slot);
        return send(ok ? 200 : 409, ok ? { ok: true } : { error: 'Platz ist schon vergeben' });
      }
      if (a === 'admin_del') {
        if (validToken(q.k)) {
          await sql('DELETE FROM kiki_slots WHERE token = $1', [q.k]);
          await sql('DELETE FROM kiki_members WHERE token = $1', [q.k]);
        }
        return send(200, { ok: true });
      }
      return send(400, { error: 'Unbekannte Aktion' });
    }

    // Mitglieder
    const k = q.k;
    const m = await getMember(k);
    if (!m) return send(401, { error: 'Dieser Link ist ungültig. Schreib Roy kurz.' });

    if (a === 'me') {
      const t = await takenSlots();
      const members = await allMembers();
      const group = {};
      VIDEOS.forEach((v) => (group[v.id] = members.filter((x) => x.progress && x.progress[v.id]).length));
      const taken = {};
      Object.keys(t).forEach((s) => { if (SLOTS[s]) taken[s] = t[s] === k ? 'mine' : 'other'; });
      return send(200, {
        name: m.name,
        slot: m.slot,
        laenge: m.laenge,
        groesse: m.groesse,
        slots: SLOTS,
        taken,
        videos: videoList(m),
        group,
        total: members.length
      });
    }

    if (a === 'claim') {
      if (!SLOTS[q.slot]) return send(400, { error: 'Platz unbekannt' });
      const ok = await claim(k, m, q.slot);
      return ok ? send(200, { ok: true, slot: q.slot }) : send(409, { error: 'Der Platz ist leider gerade vergeben worden.' });
    }

    if (a === 'release') {
      await freeSlot(k, m);
      m.slot = null;
      await saveMember(k, m);
      return send(200, { ok: true });
    }

    if (a === 'profile') {
      const l = Number(String(q.laenge).replace(',', '.'));
      const g = Number(String(q.groesse).replace(',', '.'));
      if (!(l >= 20 && l <= 35)) return send(400, { error: 'Fußlänge bitte in cm angeben, zum Beispiel 27,5.' });
      if (!(g >= 34 && g <= 50)) return send(400, { error: 'Schuhgröße bitte als EU-Größe angeben, zum Beispiel 43.' });
      m.laenge = Math.round(l * 10) / 10;
      m.groesse = g;
      await saveMember(k, m);
      return send(200, { ok: true });
    }

    if (a === 'progress') {
      if (!VIDEOS.some((v) => v.id === q.video)) return send(400, { error: 'Video unbekannt' });
      m.progress = m.progress || {};
      if (q.done) m.progress[q.video] = Date.now();
      else delete m.progress[q.video];
      await saveMember(k, m);
      return send(200, { ok: true });
    }

    return send(400, { error: 'Unbekannte Aktion' });
  } catch (e) {
    return res.status(500).json({ error: 'Serverfehler: ' + (e && e.message ? e.message : 'unbekannt') });
  }
};
