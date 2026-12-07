const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_FILE = path.join(DATA_DIR, 'clinic_db.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '30mb' }));

app.get('/server-info.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-store');
  res.send('window.__CLINIC_SERVER__ = true;');
});

app.get('/book', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use('/uploads', express.static(UPLOADS_DIR));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  maxAge: 0,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store')
}));

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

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

function readDb() {
  const defaultDb = {
    lang: 'en',
    mode: 'doctor',
    consentMode: 'general',
    passwords: { doctor: '1234', reception: '0000' },
    ghlSecret: 'altahhan_ghl_2026',
    ghlOutboundUrl: '',
    activeDoctorId: 'd1',
    selectedPatientId: null,
    selectedTooth: 36,
    services: [
      { id: 's1', name: 'Dental Exam', price: 400 },
      { id: 's2', name: 'Composite Filling', price: 800 },
      { id: 's3', name: 'Root Canal Treatment', price: 1500 },
      { id: 's4', name: 'Crown / Veneer', price: 2500 },
      { id: 's5', name: 'Scaling & Polishing', price: 600 },
      { id: 's6', name: 'Teeth Whitening', price: 2000 },
      { id: 's7', name: 'Consultation', price: 200 }
    ],
    doctors: [
      { id: 'd1', name: 'Dr. Kerolos Magdy Altahhan', specialty: 'Founder • Prosthodontics & Implants', role: 'founder', status: 'approved', pin: '1234', commission: 100, photo: '' },
      { id: 'd2', name: 'Dr. Saif El-Din', specialty: 'Orthodontics & Cosmetic Dentistry', role: 'doctor', status: 'approved', pin: '2222', commission: 40, photo: '' },
      { id: 'd3', name: 'Dr. Mariam Khaled', specialty: 'Endodontics & Pediatric Dentistry', role: 'doctor', status: 'approved', pin: '3333', commission: 40, photo: '' }
    ],
    auditLogs: [],
    chatMessages: [],
    labCases: [],
    expenses: [],
    inventory: [
      { id: 'inv1', name: 'Composite Syringes (A2/A3)', qty: 14, minQty: 5 },
      { id: 'inv2', name: 'Local Anesthesia Cartridges', qty: 45, minQty: 20 },
      { id: 'inv3', name: 'Endo K-Files & ProTaper', qty: 8, minQty: 5 }
    ],
    patients: [],
    appointments: []
  };
  try {
    if (!fs.existsSync(DB_FILE)) return defaultDb;
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return { ...defaultDb, ...parsed };
  } catch (e) {
    return defaultDb;
  }
}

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
    state.doctors.forEach(d => { if (d.photo) d.photo = saveImg(d.photo, `doc_${d.id}`); });
  }
  if (Array.isArray(state.patients)) {
    state.patients.forEach(p => {
      if (p.consent && p.consent.signatureData) p.consent.signatureData = saveImg(p.consent.signatureData, `sig_${p.id}`);
      if (Array.isArray(p.xrays)) p.xrays.forEach((x, idx) => { if (x.data) x.data = saveImg(x.data, `xray_${p.id}_${idx}`); });
    });
  }
  return state;
}

function runAutoBackup(jsonStr) {
  try {
    const today = new Date().toISOString().split('T')[0];
    const backupFile = path.join(BACKUPS_DIR, `clinic_backup_${today}.json`);
    if (!fs.existsSync(backupFile)) fs.writeFileSync(backupFile, jsonStr, 'utf8');
  } catch (e) {}
}

function writeDb(state) {
  const cleaned = externalizeBase64Images(state);
  const jsonStr = JSON.stringify(cleaned, null, 2);
  fs.writeFileSync(DB_FILE, jsonStr, 'utf8');
  if (Array.isArray(cleaned.patients) && cleaned.patients.length > 0) runAutoBackup(jsonStr);
  return cleaned;
}

function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

app.get('/api/network-info', (req, res) => {
  const host = req.headers.host || '';
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const isCloud = host.includes('railway.app') || host.includes('onrender.com') || (!host.includes('localhost') && !host.startsWith('192.168.') && !host.startsWith('10.') && !host.startsWith('172.'));
  if (isCloud && host) {
    return res.json({ ip: host, port: '', lanUrl: `${proto}://${host}`, isCloud: true });
  }
  const ip = getLocalIP();
  res.json({ ip, port: PORT, lanUrl: `http://${ip}:${PORT}`, isCloud: false });
});

// Privacy-safe public endpoint for external patients (/book)
app.get('/api/public/info', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const st = readDb();
  const doctors = (st.doctors || []).filter(d => d.status === 'approved' || d.role === 'founder').map(d => ({ id: d.id, name: d.name, specialty: d.specialty, photo: d.photo || '' }));
  const examSv = (st.services || []).find(x => x.name && x.name.toLowerCase().includes('exam')) || (st.services && st.services[0]) || { name: 'Dental Examination', price: 400 };
  const bookedSlots = (st.appointments || []).filter(a => a.status !== 'cancelled').map(a => ({ doctorId: a.doctorId, date: a.date, time: a.time }));
  res.json({ doctors, examPrice: Number(examSv.price) || 400, bookedSlots });
});

// Atomic booking endpoint for external patients (prevents race-condition overwrites & protects privacy)
app.post('/api/public/book', (req, res) => {
  try {
    const st = readDb();
    const { name, phone, age, occupation, address, referral, visitReason, doctorId, date, time, paymentMethod, comments, medicalChecklist, source } = req.body || {};
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required' });

    const today = new Date().toISOString().split('T')[0];
    const targetDate = date || today;
    const targetTime = time || new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    const targetDoc = doctorId || (st.doctors[0] && st.doctors[0].id) || 'd1';

    if (source === 'Online') {
      const slotTaken = st.appointments.some(a => a.doctorId === targetDoc && a.date === targetDate && a.time === targetTime && a.status !== 'cancelled');
      if (slotTaken) return res.status(409).json({ error: 'This time slot is already booked' });
    }

    const examSv = (st.services || []).find(x => x.name && x.name.toLowerCase().includes('exam')) || { price: 400 };
    let pt = st.patients.find(p => p.phone === phone.trim());
    if (!pt) {
      pt = {
        id: 'p_' + Date.now(),
        code: 'PT-' + Math.floor(10000 + Math.random() * 90000),
        name: name.trim(),
        phone: phone.trim(),
        age: age || '-',
        gender: '-',
        occupation: occupation || '-',
        address: address || '-',
        referral: referral || (source === 'Online' ? 'Online' : 'Waiting Area'),
        visitReason: visitReason || 'Dental Examination',
        medicalChecklist: Array.isArray(medicalChecklist) ? medicalChecklist : [],
        notes: (comments || '').trim(),
        paidAmount: 0,
        teeth: {},
        createdAt: today
      };
      st.patients.unshift(pt);
    }

    const appt = {
      id: 'a_' + Date.now(),
      patientId: pt.id,
      doctorId: targetDoc,
      date: targetDate,
      time: targetTime,
      procedure: comments ? `Dental Exam (${comments.trim()})` : (visitReason || 'Dental Examination'),
      source: source || 'Online',
      paymentMethod: paymentMethod || 'Cash at Reception',
      status: source === 'Waiting Area' ? 'arrived' : 'booked',
      fee: Number(examSv.price) || 400
    };
    st.appointments.unshift(appt);
    st.auditLogs.unshift({
      id: 'log_' + Date.now(),
      ts: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      actor: source === 'Online' ? 'Online Patient' : 'Waiting Area',
      action: `${name.trim()} booked (${targetDate} ${targetTime})`
    });

    const cleaned = writeDb(st);
    const title = source === 'Online' ? 'New Online Booking' : 'Waiting Area Check-In';
    const body = `${name.trim()} — ${targetDate} at ${targetTime} (${appt.paymentMethod})`;
    broadcastUpdate({ state: cleaned, senderId: 'public_portal', notifyTitle: title, notifyBody: body });
    res.status(201).json({ ok: true, appointment: appt });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save booking' });
  }
});

app.get('/api/full-state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ state: readDb() });
});

app.post('/api/full-state', (req, res) => {
  const { state, senderId, notifyTitle, notifyBody, forceClear } = req.body;
  if (!state) return res.status(400).json({ error: 'Missing state' });
  try {
    const existing = readDb();
    if (!forceClear && Array.isArray(state.patients) && state.patients.length === 0 && Array.isArray(existing.patients) && existing.patients.length > 0) {
      return res.json({ ok: false, blockedEmptyOverwrite: true, state: existing });
    }
    const cleanedState = writeDb(state);
    broadcastUpdate({ state: cleanedState, senderId, notifyTitle, notifyBody });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to save state' });
  }
});

app.post('/api/verify-pin', (req, res) => {
  const { mode, doctorId, pin } = req.body;
  try {
    const st = readDb();
    if (mode === 'reception') return res.json({ ok: st.passwords && pin === st.passwords.reception });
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

app.post('/api/webhooks/ghl', (req, res) => {
  try {
    const st = readDb();
    const incomingSecret = req.query.secret || req.headers['x-ghl-secret'] || '';
    if (st.ghlSecret && incomingSecret !== st.ghlSecret) return res.status(401).json({ error: 'Invalid webhook secret' });

    const body = req.body || {};
    const name = (body.full_name || body.name || [body.first_name, body.last_name].filter(Boolean).join(' ') || 'GHL Patient').trim();
    const phone = String(body.phone || body.contact_phone || '').trim();
    const notes = String(body.notes || body.comments || body.message || '').trim();
    const today = new Date().toISOString().split('T')[0];
    let apptDate = today, apptTime = '06:00 PM';
    if (body.startTime || body.date) {
      const d = new Date(body.startTime || body.date);
      if (!isNaN(d.getTime())) { apptDate = d.toISOString().split('T')[0]; apptTime = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }); }
    }
    if (body.time) apptTime = String(body.time);

    const examSv = (st.services || []).find(x => x.name && x.name.toLowerCase().includes('exam')) || { price: 400 };
    const defaultDocId = (st.doctors && st.doctors[0] && st.doctors[0].id) || 'd1';
    let pt = phone ? st.patients.find(p => p.phone === phone) : null;
    if (!pt) {
      pt = { id: 'p_' + Date.now(), code: 'PT-' + Math.floor(10000 + Math.random() * 90000), name, phone: phone || '-', age: '-', gender: '-', occupation: '-', address: body.city || body.address || '-', referral: 'GoHighLevel', visitReason: 'Dental Examination', medicalChecklist: [], notes, paidAmount: 0, teeth: {}, createdAt: today };
      st.patients.unshift(pt);
    }
    st.appointments.unshift({ id: 'a_' + Date.now(), patientId: pt.id, doctorId: defaultDocId, date: apptDate, time: apptTime, procedure: notes ? `Dental Exam (${notes})` : 'Dental Examination', source: 'GHL Online', paymentMethod: 'Cash at Reception', status: 'booked', fee: Number(examSv.price) || 400 });
    st.auditLogs.unshift({ id: 'log_' + Date.now(), ts: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }), actor: 'GHL Webhook', action: `New booking for ${name} on ${apptDate} at ${apptTime}` });

    const cleaned = writeDb(st);
    broadcastUpdate({ state: cleaned, senderId: 'ghl_webhook', notifyTitle: 'New GoHighLevel Booking', notifyBody: `${name} booked on ${apptDate} at ${apptTime}` });
    res.json({ ok: true, patientId: pt.id });
  } catch (e) {
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

app.post('/api/ghl-outbound', async (req, res) => {
  const { webhookUrl, payload } = req.body || {};
  if (!webhookUrl || !String(webhookUrl).startsWith('https://')) return res.status(400).json({ error: 'Valid https:// URL required' });
  try {
    const r = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(500).json({ error: 'Failed to reach GHL webhook' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log('====================================================');
  console.log('AL-TAHHAN DENTAL CLINICS - Production Ready Server');
  console.log(`Data Directory: ${DATA_DIR}`);
  console.log(`Local URL:      http://localhost:${PORT}`);
  console.log(`LAN URL:        http://${ip}:${PORT}`);
  console.log('====================================================');
});
