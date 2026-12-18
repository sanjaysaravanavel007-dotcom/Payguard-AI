const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const ML_URL = process.env.ML_URL || 'http://127.0.0.1:8000';

const DATA = path.join(__dirname, 'data');
fs.mkdirSync(DATA, { recursive: true });

const db = new Database(path.join(DATA, 'payguard.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS esp32_device_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_ms INTEGER NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  level TEXT NOT NULL DEFAULT 'SAFE',
  case_id TEXT NOT NULL DEFAULT 'WAITING',
  buzzer TEXT NOT NULL DEFAULT 'OFF'
  );
CREATE TABLE IF NOT EXISTS people(
 sender TEXT PRIMARY KEY,
 name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions(
 id TEXT PRIMARY KEY,
 sender TEXT NOT NULL,
 receiver TEXT NOT NULL,
 amount REAL NOT NULL,
 happened_at TEXT NOT NULL,
 hour INTEGER NOT NULL,
 app TEXT,
 status TEXT NOT NULL,
 message TEXT,
 personal_avg REAL NOT NULL,
 amount_ratio REAL NOT NULL,
 receiver_repeat_24h INTEGER NOT NULL DEFAULT 0,
 tx_count_1h INTEGER NOT NULL DEFAULT 0,
 receiver_known INTEGER NOT NULL DEFAULT 0,
 text_flag INTEGER NOT NULL DEFAULT 0,
 rule_score INTEGER NOT NULL,
 ml_score REAL,
 rf_score REAL,
 anomaly_score REAL,
 final_score INTEGER NOT NULL,
 risk_level TEXT NOT NULL,
 model_version TEXT,
 explanation TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_tx_sender
ON transactions(sender);

CREATE INDEX IF NOT EXISTS idx_tx_receiver
ON transactions(receiver);

CREATE INDEX IF NOT EXISTS idx_tx_time
ON transactions(happened_at);

CREATE TABLE IF NOT EXISTS esp32_alerts(
 id TEXT PRIMARY KEY,
 score INTEGER NOT NULL,
 level TEXT NOT NULL,
 case_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 acknowledged_at TEXT
);
`);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const q = {
 people: db.prepare(
   'SELECT * FROM people ORDER BY sender'
 ),

 senderAvg: db.prepare(
   "SELECT AVG(amount) avg, COUNT(*) n FROM transactions WHERE lower(sender)=lower(?) AND lower(status)='success'"
 ),

 repeat: db.prepare(
   "SELECT COUNT(*) n FROM transactions WHERE lower(sender)=lower(?) AND lower(receiver)=lower(?) AND happened_at >= ?"
 ),

 countHour: db.prepare(
   "SELECT COUNT(*) n FROM transactions WHERE lower(sender)=lower(?) AND happened_at >= ?"
 ),

 known: db.prepare(
   'SELECT COUNT(*) n FROM transactions WHERE lower(sender)=lower(?) AND lower(receiver)=lower(?)'
 ),

 insert: db.prepare(`
 INSERT INTO transactions
 (
 id,sender,receiver,amount,happened_at,hour,app,status,
 message,personal_avg,amount_ratio,receiver_repeat_24h,
 tx_count_1h,receiver_known,text_flag,rule_score,
 ml_score,rf_score,anomaly_score,final_score,
 risk_level,model_version,explanation
 )
 VALUES (
 @id,@sender,@receiver,@amount,@happened_at,@hour,
 @app,@status,@message,@personal_avg,@amount_ratio,
 @receiver_repeat_24h,@tx_count_1h,@receiver_known,
 @text_flag,@rule_score,@ml_score,@rf_score,
 @anomaly_score,@final_score,@risk_level,
 @model_version,@explanation
 )
 `)
};

// Demo people
const names = [
 'Aarav Sharma',
 'Diya Patel',
 'Vivaan Kumar',
 'Ananya Iyer',
 'Aditya Reddy',
 'Isha Nair',
 'Arjun Mehta',
 'Saanvi Rao',
 'Reyansh Gupta',
 'Aadhya Menon'
];

// Seed initial demo data
const seed = db.transaction(() => {

 if (db.prepare('SELECT COUNT(*) n FROM people').get().n > 0) {
   return;
 }

 const addPerson = db.prepare(
   'INSERT INTO people(sender,name) VALUES(?,?)'
 );

 const addTx = db.prepare(`
 INSERT INTO transactions(
 id,sender,receiver,amount,happened_at,hour,app,status,
 message,personal_avg,amount_ratio,receiver_repeat_24h,
 tx_count_1h,receiver_known,text_flag,rule_score,
 ml_score,rf_score,anomaly_score,final_score,
 risk_level,model_version,explanation
 )
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
 `);

 const receivers = Array.from(
   { length: 25 },
   (_, i) => `merchant${String(i + 1).padStart(2, '0')}@upi`
 );

 for (let p = 1; p <= 100; p++) {

   const sender = `person${String(p).padStart(3, '0')}@upi`;

   const name =
     `${names[(p - 1) % names.length]}${p > 10 ? ' ' + p : ''}`;

   addPerson.run(sender, name);

   const avg = 500 + ((p * 137) % 2500);

   for (let j = 0; j < 10; j++) {

     const receiver = receivers[(p * 3 + j) % receivers.length];

     const amount = Math.round(
       avg * [.65,.8,.9,1,1.05,1.12,.75,1.2,.95,1.08][j] / 10
     ) * 10;

     const d = new Date(
       Date.now() - (1000 - j) * 3600000 - (p * 10 * 3600000)
     );

     const id =
       `SEED-${String(p).padStart(3, '0')}-${String(j + 1).padStart(2, '0')}`;

     addTx.run(
       id, sender, receiver, amount, d.toISOString(),
       d.getHours(), ['Google Pay','PhonePe','Paytm'][j % 3],
       'Success', 'Synthetic historical sample', avg,
       amount / avg, 0, 0, 1, 0, 0, 0, 0, 0, 0,
       'Safe', 'seed-v1',
       '{"source":"synthetic_demo_history","label":"unverified"}'
     );
   }
 }
});

seed();

// Risk levels
function riskLevel(score) {
 if (score < 20) return 'Safe';
 if (score < 40) return 'Low';
 if (score < 60) return 'Medium';
 if (score < 80) return 'High';
 return 'Critical';
}

// ML prediction
async function mlPredict(features) {
 try {

   const r = await fetch(`${ML_URL}/predict`, {
     method: 'POST',
     headers: { 'content-type': 'application/json' },
     body: JSON.stringify(features),
     signal: AbortSignal.timeout(4500)
   });

   if (!r.ok) {
     throw new Error(`ML HTTP ${r.status}`);
   }

   return await r.json();

 } catch (e) {

   return {
     ml_score: null,
     rf_score: null,
     anomaly_score: null,
     model_version: null,
     error: e.message
   };
 }
}

// ESP32 authentication
function requireEsp32Auth(req, res, next) {

 const expected = process.env.ESP32_DEVICE_TOKEN;
 const supplied = req.get('authorization') || '';

 if (!expected) {
   return res.status(503).json({
     error: 'ESP32_DEVICE_TOKEN is not configured on the server.'
   });
 }

 if (supplied !== `Bearer ${expected}`) {
   return res.status(401).json({
     error: 'Unauthorized ESP32 device.'
   });
 }

 next();
}
// ESP32 retrieves the next pending alert
app.get(
 '/api/esp32/alerts/next',
 requireEsp32Auth,
 (req, res) => {

   const alert = db.prepare(`
     SELECT id, score, level, case_id, created_at
     FROM esp32_alerts
     WHERE acknowledged_at IS NULL
     ORDER BY created_at ASC
     LIMIT 1
   `).get();

   res.json({
     alert: alert || null
   });
 }
);

// ESP32 confirms that an alert has been processed
app.post(
 '/api/esp32/alerts/:id/ack',
 requireEsp32Auth,
 (req, res) => {

   const result = db.prepare(`
     UPDATE esp32_alerts
     SET acknowledged_at = CURRENT_TIMESTAMP
     WHERE id = ? AND acknowledged_at IS NULL
   `).run(req.params.id);

   res.json({
     ok: true,
     acknowledged: result.changes > 0
   });
 }
);

// Hardware status
// ESP32 heartbeat
app.post('/api/esp32/heartbeat', requireEsp32Auth, (req, res) => {
  const { score, level, caseId, buzzer } = req.body || {};

  const validLevels = [
    'SAFE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'
  ];

  const risk = String(level || '').toUpperCase();
  const buzzerValue = String(buzzer || '').toUpperCase();

  if (
    !Number.isInteger(score) ||
    score < 0 || score > 100 ||
    !validLevels.includes(risk) ||
    !['ON', 'OFF'].includes(buzzerValue)
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid heartbeat data'
    });
  }

  db.prepare(`
    INSERT INTO esp32_device_status
    (id, last_seen_ms, score, level, case_id, buzzer)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      last_seen_ms = excluded.last_seen_ms,
      score = excluded.score,
      level = excluded.level,
      case_id = excluded.case_id,
      buzzer = excluded.buzzer
  `).run(
    Date.now(),
    score,
    risk,
    String(caseId || 'UNKNOWN').slice(0, 40),
    buzzerValue
  );

  res.json({ ok: true });
});

// Website hardware status
app.get('/api/esp32/status', (req, res) => {
  const device = db.prepare(`
    SELECT * FROM esp32_device_status
    WHERE id = 1
  `).get();

  const connected =
    !!device && Date.now() - device.last_seen_ms < 30000;

  res.json({
    connected,
    mode: 'cloud-heartbeat',
    score: device?.score ?? null,
    level: device?.level ?? null,
    caseId: device?.case_id ?? null,
    buzzer: device?.buzzer ?? null,
    lastSeen: device
      ? new Date(device.last_seen_ms).toISOString()
      : null
  });
});

// ML and backend health
app.get('/api/health', async (_req, res) => {

 let ml = { ok: false };

 try {

   const r = await fetch(`${ML_URL}/health`, {
     signal: AbortSignal.timeout(1500)
   });

   ml = await r.json();

 } catch (e) {

   ml.error = 'ML service unavailable';
 }

 res.json({
   ok: true,
   database: 'SQLite',
   ml
 });
});

// People API
app.get('/api/people', (_req, res) => {

 const rows = db.prepare(`
 SELECT
 p.sender,
 p.name,
 COUNT(CASE WHEN lower(t.status)='success' THEN 1 END) successful_count,
 ROUND(AVG(CASE WHEN lower(t.status)='success' THEN t.amount END),2) average_amount,
 COUNT(t.id) transaction_count
 FROM people p
 LEFT JOIN transactions t
 ON lower(t.sender)=lower(p.sender)
 GROUP BY p.sender
 ORDER BY p.sender
 `).all();

 res.json(rows);
});

// Transaction history API
app.get('/api/transactions', (_req, res) => {

 const rows = db.prepare(`
 SELECT *
 FROM transactions
 ORDER BY happened_at DESC
 LIMIT 1000
 `).all();

 res.json(
   rows.map(x => ({
     ...x,
     explanation: JSON.parse(x.explanation)
   }))
 );
});
// Analyse a new transaction
app.post('/api/transactions', async (req, res) => {

 try {

   const b = req.body || {};

   const sender = String(b.sender || '').trim().toLowerCase();
   const receiver = String(b.receiver || '').trim().toLowerCase();
   const amount = Number(b.amount);
   const status = String(b.status || 'Success');

   if (!sender || !receiver || !Number.isFinite(amount) || amount <= 0) {
     return res.status(400).json({
       error: 'Sender, receiver and a positive amount are required.'
     });
   }

   const when = b.happened_at
     ? new Date(b.happened_at)
     : new Date();

   if (Number.isNaN(when.getTime())) {
     return res.status(400).json({
       error: 'Invalid transaction date.'
     });
   }

   const avgRow = q.senderAvg.get(sender);
   const personalAvg = Number(avgRow.avg) || 1500;
   const ratio = amount / personalAvg;

   const cutoff24 = new Date(
     when.getTime() - 86400000
   ).toISOString();

   const cutoff1 = new Date(
     when.getTime() - 3600000
   ).toISOString();

   const repeats = q.repeat.get(
     sender, receiver, cutoff24
   ).n;

   const countHour = q.countHour.get(
     sender, cutoff1
   ).n;

   const known = q.known.get(
     sender, receiver
   ).n > 0 ? 1 : 0;

   const message = String(b.message || '').toLowerCase();

   const textFlag =
     /\b(otp|kyc|urgent|blocked|prize|lottery|refund|verify|pin|password)\b/.test(message)
       ? 1 : 0;

   let rule = 0;
   let signals = [];

   // Absolute transaction amount risk
   let absoluteAmountPoints = 0;

   if (amount >= 200000) {
     absoluteAmountPoints = 40;
   } else if (amount >= 100000) {
     absoluteAmountPoints = 30;
   } else if (amount >= 50000) {
     absoluteAmountPoints = 20;
   } else if (amount >= 20000) {
     absoluteAmountPoints = 10;
   } else if (amount >= 5000) {
     absoluteAmountPoints = 5;
   }

   // Unusual spending risk
   let ratioPoints = 0;

   if (ratio >= 10) {
     ratioPoints = 40;
   } else if (ratio >= 5) {
     ratioPoints = 30;
   } else if (ratio >= 3) {
     ratioPoints = 20;
   } else if (ratio >= 2) {
     ratioPoints = 10;
   }

   const amountRisk = Math.min(
     70,
     absoluteAmountPoints + ratioPoints
   );

   if (amountRisk > 0) {

     signals.push(`Amount risk: ${amountRisk} points`);

     signals.push(
       `Transaction is ${ratio.toFixed(1)}x personal average`
     );
   }

   rule += amountRisk;

   // Behaviour-based rules
   if (when.getHours() < 5) {
     rule += 15;
     signals.push('Transaction occurred between midnight and 5 AM');
   }

   if (repeats > 0) {
     rule += Math.min(25, 10 + 5 * (repeats - 1));
     signals.push(
       `${repeats} earlier payment(s) to this receiver in 24 hours`
     );
   }

   if (countHour >= 4) {
     rule += 10;
     signals.push(
       `${countHour} earlier sender transactions in the last hour`
     );
   }

   if (!known && avgRow.n > 0) {
     rule += 5;
     signals.push('First observed payment to this receiver');
   }

   if (textFlag) {
     rule += 10;
     signals.push('Message contains pressure or credential-related wording');
   }

   rule = Math.min(100, rule);

   // ML features
   const features = {
     amount,
     hour: when.getHours(),
     personal_avg: personalAvg,
     amount_ratio: ratio,
     receiver_repeat_24h: repeats,
     tx_count_1h: countHour,
     receiver_known: known,
     text_flag: textFlag
   };

   const ml = await mlPredict(features);
   const mlScore = ml.ml_score;

   const final = mlScore === null
     ? rule
     : Math.round(0.6 * rule + 0.4 * mlScore);

   const id =
     'PG-' + Date.now() + '-' +
     Math.random().toString(36).slice(2, 7).toUpperCase();

   const explanation = {
     signals,
     personal_average: personalAvg,
     average_sample_count: avgRow.n,
     amount_ratio: ratio,
     repeat_count_24h: repeats,
     rule_score: rule,
     ml,
     scoring: mlScore === null
       ? 'Rules-only fallback: ML service unavailable'
       : 'Hybrid score = 60% rules + 40% ML'
   };

   const row = {
     id,
     sender,
     receiver,
     amount,
     happened_at: when.toISOString(),
     hour: when.getHours(),
     app: String(b.app || 'Other'),
     status,
     message: String(b.message || ''),
     personal_avg: personalAvg,
     amount_ratio: ratio,
     receiver_repeat_24h: repeats,
     tx_count_1h: countHour,
     receiver_known: known,
     text_flag: textFlag,
     rule_score: rule,
     ml_score: mlScore,
     rf_score: ml.rf_score,
     anomaly_score: ml.anomaly_score,
     final_score: final,
     risk_level: riskLevel(final),
     model_version: ml.model_version,
     explanation: JSON.stringify(explanation)
   };

   // Save transaction
   q.insert.run(row);

   // Queue alert for ESP32 cloud polling
   const esp32 = {
     sent: false,
     queued: true,
     delivery: 'waiting-for-device-poll'
   };

   db.prepare(`
     INSERT INTO esp32_alerts(id, score, level, case_id)
     VALUES(?, ?, ?, ?)
   `).run(
     `${id}-ALERT`,
     final,
     riskLevel(final).toUpperCase(),
     id
   );

   res.status(201).json({
     ...row,
     explanation,
     esp32
   });

 } catch (e) {

   console.error(e);

   res.status(500).json({
     error: 'Could not analyse transaction.'
   });
 }
});

// Dashboard metrics
app.get('/api/metrics', (_req, res) => {

 const count = db.prepare(
   'SELECT COUNT(*) n FROM transactions'
 ).get().n;

 const mlPath = path.join(
   __dirname,
   'models',
   'metrics.json'
 );

 let mlMetrics = null;

 try {
   mlMetrics = JSON.parse(
     fs.readFileSync(mlPath)
   );
 } catch (e) {}

 res.json({
   transaction_count: count,
   people_count: db.prepare(
     'SELECT COUNT(*) n FROM people'
   ).get().n,
   ml_metrics: mlMetrics
 });
});

// Start server
app.listen(PORT, () => {
 console.log(
   `PayGuard AI running at http://localhost:${PORT}`
 );
});