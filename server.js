const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'clinic_db.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const BACKUPS_DIR = path.join(__dirname, 'backups');

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '30mb' }));

app.get('/book', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/server-info.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-store');
  res.send('window.__CLINIC_SERVER__ = true;');
});

app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store')
}));

const clients = new Set();

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

function broadcastUpdate(meta = {}) {
  const payload = `data: ${JSON.stringify({ ...meta, ts: Date.now() })}\n\n`;
  for (const client of clients) client.write(payload);
}

// Extract base64 images into /uploads/ folder so clinic_db.json stays lightweight
function externalizeBase64Images(state) {
  const saveImg = (dataUri, prefix) => {
    if (!dataUri || !String(dataUri).startsWith('data:image/')) return dataUri;
    const match = dataUri.match(/^data:image\/(\w+);base64,(.+)$/);
    if (!match) return dataUri;
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), Buffer.from(match[2], 'base64'));
    return `/uploads/${filename}`;
  };

  if (Array.isArray(state.doctors)) {
    state.doctors.forEach(d => {
      if (d.photo) d.photo = saveImg(d.photo, `doc_${d.id}`);
    });
  }
  if (Array.isArray(state.patients)) {
    state.patients.forEach(p => {
      if (p.consent && p.consent.signatureData) {
        p.consent.signatureData = saveImg(p.consent.signatureData, `sig_${p.id}`);
      }
      if (Array.isArray(p.xrays)) {
        p.xrays.forEach((x, idx) => {
          if (x.data) x.data = saveImg(x.data, `xray_${p.id}_${idx}`);
        });
      }
    });
  }
  return state;
}

// Automatic daily backup inside /backups/
function runAutoBackup(jsonStr) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const backupFile = path.join(BACKUPS_DIR, `clinic_backup_${today}.json`);
    if (!fs.existsSync(backupFile)) {
      fs.writeFileSync(backupFile, jsonStr, 'utf8');
    }
  } catch (e) {}
}

app.get('/api/network-info', (req, res) => {
  const ip = getLocalIP();
  res.json({ ip, port: PORT, lanUrl: `http://${ip}:${PORT}` });
});

app.get('/api/full-state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!fs.existsSync(DB_FILE)) return res.json({ state: null });
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    res.json({ state: JSON.parse(raw) });
  } catch (e) {
    res.json({ state: null });
  }
});

app.post('/api/full-state', (req, res) => {
  const { state, senderId, notifyTitle, notifyBody, forceClear } = req.body;
  if (!state) return res.status(400).json({ error: 'Missing state' });
  try {
    // Safety guard: never allow an empty device to accidentally wipe existing patients unless forceClear=true
    if (!forceClear && Array.isArray(state.patients) && state.patients.length === 0 && fs.existsSync(DB_FILE)) {
      const existing = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (Array.isArray(existing.patients) && existing.patients.length > 0) {
        return res.json({ ok: false, blockedEmptyOverwrite: true, state: existing });
      }
    }
    const cleanedState = externalizeBase64Images(state);
    const jsonStr = JSON.stringify(cleanedState, null, 2);
    fs.writeFileSync(DB_FILE, jsonStr, 'utf8');
    if (Array.isArray(cleanedState.patients) && cleanedState.patients.length > 0) {
      runAutoBackup(jsonStr);
    }
    broadcastUpdate({ state: cleanedState, senderId, notifyTitle, notifyBody });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save state' });
  }
});

// Server-side PIN verification endpoint
app.post('/api/verify-pin', (req, res) => {
  const { mode, doctorId, pin } = req.body;
  try {
    if (!fs.existsSync(DB_FILE)) return res.json({ ok: false });
    const st = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (mode === 'reception') {
      return res.json({ ok: st.passwords && pin === st.passwords.reception });
    }
    if (mode === 'doctor') {
      const doc = (st.doctors || []).find(d => d.id === doctorId);
      if (!doc || doc.status === 'suspended' || doc.status === 'pending') return res.json({ ok: false });
      const validPin = doc.role === 'founder' ? (st.passwords?.doctor || doc.pin) : doc.pin;
      return res.json({ ok: pin === validPin, role: doc.role });
    }
    res.json({ ok: false });
  } catch (e) {
    res.json({ ok: false });
  }
});

// GoHighLevel (GHL) Incoming Booking Webhook
app.post('/api/webhooks/ghl', (req, res) => {
  try {
    let st = { patients: [], appointments: [], doctors: [], services: [], auditLogs: [], ghlSecret: '' };
    if (fs.existsSync(DB_FILE)) {
      st = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    }
    const incomingSecret = req.query.secret || req.headers['x-ghl-secret'] || '';
    if (st.ghlSecret && incomingSecret !== st.ghlSecret) {
      return res.status(401).json({ error: 'Invalid webhook secret' });
    }

    const body = req.body || {};
    const name = (body.full_name || body.name || [body.first_name, body.last_name].filter(Boolean).join(' ') || 'GHL Patient').trim();
    const phone = String(body.phone || body.contact_phone || '').trim();
    const notes = String(body.notes || body.comments || body.message || '').trim();
    const today = new Date().toISOString().split('T')[0];

    let apptDate = today;
    let apptTime = '06:00 PM';
    if (body.startTime || body.date) {
      const d = new Date(body.startTime || body.date);
      if (!isNaN(d.getTime())) {
        apptDate = d.toISOString().split('T')[0];
        apptTime = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
      }
    }
    if (body.time) apptTime = String(body.time);

    const examSv = (st.services || []).find(x => x.name && x.name.toLowerCase().includes('exam')) || { price: 400 };
    const defaultDocId = (st.doctors && st.doctors[0] && st.doctors[0].id) || 'd1';

    if (!Array.isArray(st.patients)) st.patients = [];
    if (!Array.isArray(st.appointments)) st.appointments = [];
    if (!Array.isArray(st.auditLogs)) st.auditLogs = [];

    let pt = phone ? st.patients.find(p => p.phone === phone) : null;
    if (!pt) {
      pt = {
        id: 'p_' + Date.now(),
        code: 'PT-' + Math.floor(10000 + Math.random() * 90000),
        name,
        phone: phone || '-',
        age: '-',
        gender: '-',
        occupation: '-',
        address: body.city || body.address || '-',
        referral: 'GoHighLevel',
        visitReason: 'Dental Examination',
        medicalChecklist: [],
        notes,
        paidAmount: 0,
        teeth: {},
        createdAt: today
      };
      st.patients.unshift(pt);
    }

    st.appointments.unshift({
      id: 'a_' + Date.now(),
      patientId: pt.id,
      doctorId: defaultDocId,
      date: apptDate,
      time: apptTime,
      procedure: notes ? `Dental Exam (${notes})` : 'Dental Examination',
      source: 'GHL Online',
      paymentMethod: 'Cash at Reception',
      status: 'booked',
      fee: Number(examSv.price) || 400
    });

    st.auditLogs.unshift({
      id: 'log_' + Date.now(),
      ts: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      actor: 'GHL Webhook',
      action: `New booking for ${name} on ${apptDate} at ${apptTime}`
    });

    const jsonStr = JSON.stringify(st, null, 2);
    fs.writeFileSync(DB_FILE, jsonStr, 'utf8');
    broadcastUpdate({
      state: st,
      senderId: 'ghl_webhook',
      notifyTitle: 'New GoHighLevel Booking',
      notifyBody: `${name} booked on ${apptDate} at ${apptTime}`
    });
    res.json({ ok: true, patientId: pt.id });
  } catch (e) {
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Outbound GHL Proxy: sends clinic events (Finished visit, Recall, Payment) to GHL Workflow URL
app.post('/api/ghl-outbound', async (req, res) => {
  const { webhookUrl, payload } = req.body || {};
  if (!webhookUrl || !String(webhookUrl).startsWith('https://')) {
    return res.status(400).json({ error: 'Valid https:// GHL webhook URL required' });
  }
  try {
    const r = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(500).json({ error: 'Failed to reach GHL webhook' });
  }
});

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

app.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log('====================================================');
  console.log('AL-TAHHAN DENTAL CLINICS - Production Ready Server');
  console.log(`Database File: ${DB_FILE}`);
  console.log(`Uploads Dir:   ${UPLOADS_DIR}`);
  console.log(`Backups Dir:   ${BACKUPS_DIR}`);
  console.log(`Laptop URL:    http://localhost:${PORT}`);
  console.log(`Mobile/iPad:   http://${ip}:${PORT}`);
  console.log('====================================================');
});
