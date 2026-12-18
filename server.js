
const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const ML_URL = process.env.ML_URL || 'http://127.0.0.1:8000';

// Neon PostgreSQL connection
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is missing.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Create PostgreSQL tables
async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS people (
      sender TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      receiver TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      happened_at TEXT NOT NULL,
      hour INTEGER NOT NULL,
      app TEXT,
      status TEXT NOT NULL,
      message TEXT,
      personal_avg DOUBLE PRECISION NOT NULL,
      amount_ratio DOUBLE PRECISION NOT NULL,
      receiver_repeat_24h INTEGER NOT NULL DEFAULT 0,
      tx_count_1h INTEGER NOT NULL DEFAULT 0,
      receiver_known INTEGER NOT NULL DEFAULT 0,
      text_flag INTEGER NOT NULL DEFAULT 0,
      rule_score INTEGER NOT NULL,
      ml_score DOUBLE PRECISION,
      rf_score DOUBLE PRECISION,
      anomaly_score DOUBLE PRECISION,
      final_score INTEGER NOT NULL,
      risk_level TEXT NOT NULL,
      model_version TEXT,
      explanation TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text
    );

    CREATE INDEX IF NOT EXISTS idx_tx_sender
      ON transactions(sender);

    CREATE INDEX IF NOT EXISTS idx_tx_receiver
      ON transactions(receiver);

    CREATE INDEX IF NOT EXISTS idx_tx_time
      ON transactions(happened_at);

    CREATE TABLE IF NOT EXISTS esp32_alerts (
      id TEXT PRIMARY KEY,
      score INTEGER NOT NULL,
      level TEXT NOT NULL,
      case_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP::text,
      acknowledged_at TEXT
    );

    CREATE TABLE IF NOT EXISTS esp32_device_status (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_seen_ms BIGINT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      level TEXT NOT NULL DEFAULT 'SAFE',
      case_id TEXT NOT NULL DEFAULT 'WAITING',
      buzzer TEXT NOT NULL DEFAULT 'OFF'
    );
  `);

  await seedDatabase();
  console.log('Neon PostgreSQL database is ready.');
}

// Seed initial demo data only if people table is empty
async function seedDatabase() {
  const check = await pool.query(
    'SELECT COUNT(*) AS n FROM people'
  );

  if (Number(check.rows[0].n) > 0) {
    console.log('Existing database data found. Skipping seed.');
    return;
  }

  console.log('Creating initial demo data...');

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

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    for (let p = 1; p <= 100; p++) {
      const sender =
        `person${String(p).padStart(3, '0')}@upi`;

      const name =
        `${names[(p - 1) % names.length]}${p > 10 ? ' ' + p : ''}`;

      await client.query(
        'INSERT INTO people(sender, name) VALUES($1, $2)',
        [sender, name]
      );

      const avg = 500 + ((p * 137) % 2500);

      for (let j = 0; j < 10; j++) {
        const receiver =
          `merchant${String((p * 3 + j) % 25 + 1).padStart(2, '0')}@upi`;

        const amount = Math.round(
          avg * [.65,.8,.9,1,1.05,1.12,.75,1.2,.95,1.08][j] / 10
        ) * 10;

        const d = new Date(
          Date.now() - (1000 - j) * 3600000 - (p * 10 * 3600000)
        );

        const id =
          `SEED-${String(p).padStart(3, '0')}-${String(j + 1).padStart(2, '0')}`;

        const values = [
          id, sender, receiver, amount, d.toISOString(),
          d.getHours(),
          ['Google Pay','PhonePe','Paytm'][j % 3],
          'Success',
          'Synthetic historical sample',
          avg,
          amount / avg,
          0, 0, 1, 0, 0,
          0, 0, 0, 0,
          'Safe',
          'seed-v1',
          '{"source":"synthetic_demo_history","label":"unverified"}'
        ];

        await client.query(`
          INSERT INTO transactions (
            id,sender,receiver,amount,happened_at,hour,app,status,
            message,personal_avg,amount_ratio,receiver_repeat_24h,
            tx_count_1h,receiver_known,text_flag,rule_score,
            ml_score,rf_score,anomaly_score,final_score,
            risk_level,model_version,explanation
          )
          VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
            $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
          )
        `, values);
      }
    }

    await client.query('COMMIT');
    console.log('Demo data created successfully.');

  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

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
app.get('/api/esp32/alerts/next', requireEsp32Auth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, score, level, case_id, created_at
      FROM esp32_alerts
      WHERE acknowledged_at IS NULL
      ORDER BY created_at ASC
      LIMIT 1
    `);

    res.json({ alert: result.rows[0] || null });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not retrieve alerts.' });
  }
});

// ESP32 acknowledges an alert
app.post('/api/esp32/alerts/:id/ack', requireEsp32Auth, async (req, res) => {
  try {
    const result = await pool.query(`
      UPDATE esp32_alerts
      SET acknowledged_at = CURRENT_TIMESTAMP::text
      WHERE id = $1 AND acknowledged_at IS NULL
    `, [req.params.id]);

    res.json({
      ok: true,
      acknowledged: result.rowCount > 0
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not acknowledge alert.' });
  }
});

// ESP32 heartbeat
app.post('/api/esp32/heartbeat', requireEsp32Auth, async (req, res) => {
  try {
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

    await pool.query(`
      INSERT INTO esp32_device_status
        (id, last_seen_ms, score, level, case_id, buzzer)
      VALUES (1, $1, $2, $3, $4, $5)
      ON CONFLICT (id) DO UPDATE SET
        last_seen_ms = EXCLUDED.last_seen_ms,
        score = EXCLUDED.score,
        level = EXCLUDED.level,
        case_id = EXCLUDED.case_id,
        buzzer = EXCLUDED.buzzer
    `, [
      Date.now(),
      score,
      risk,
      String(caseId || 'UNKNOWN').slice(0, 40),
      buzzerValue
    ]);

    res.json({ ok: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not save heartbeat.' });
  }
});

// Website hardware status
app.get('/api/esp32/status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT * FROM esp32_device_status WHERE id = 1
    `);

    const device = result.rows[0];

    const connected =
      !!device && Date.now() - Number(device.last_seen_ms) < 30000;

    res.json({
      connected,
      mode: 'cloud-heartbeat',
      score: device?.score ?? null,
      level: device?.level ?? null,
      caseId: device?.case_id ?? null,
      buzzer: device?.buzzer ?? null,
      lastSeen: device
        ? new Date(Number(device.last_seen_ms)).toISOString()
        : null
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not retrieve device status.' });
  }
});

// Backend and ML health
app.get('/api/health', async (req, res) => {
  let ml = { ok: false };

  try {
    const r = await fetch(`${ML_URL}/health`, {
      signal: AbortSignal.timeout(1500)
    });
    ml = await r.json();
  } catch (e) {
    ml.error = 'ML service unavailable';
  }

  try {
    await pool.query('SELECT 1');

    res.json({
      ok: true,
      database: 'Neon PostgreSQL',
      ml
    });

  } catch (error) {
    res.status(503).json({
      ok: false,
      database: 'unavailable',
      ml
    });
  }
});

// People API
app.get('/api/people', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        p.sender,
        p.name,
        COUNT(CASE WHEN lower(t.status)='success' THEN 1 END)::integer
          AS successful_count,
        ROUND(
          (AVG(CASE WHEN lower(t.status)='success' THEN t.amount END))::numeric,
          2
        ) AS average_amount,
        COUNT(t.id)::integer AS transaction_count
      FROM people p
      LEFT JOIN transactions t
        ON lower(t.sender)=lower(p.sender)
      GROUP BY p.sender, p.name
      ORDER BY p.sender
    `);

    res.json(result.rows);

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not retrieve people.' });
  }
});

// Transaction history API
app.get('/api/transactions', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT *
      FROM transactions
      ORDER BY happened_at DESC
      LIMIT 1000
    `);

    res.json(result.rows.map(x => ({
      ...x,
      explanation: JSON.parse(x.explanation)
    })));

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not retrieve transactions.' });
  }
});

// Analyse and save a new transaction
app.post('/api/transactions', async (req, res) => {
  const client = await pool.connect();

  try {
    const b = req.body || {};

    const sender = String(b.sender || '').trim().toLowerCase();
    const receiver = String(b.receiver || '').trim().toLowerCase();
    const amount = Number(b.amount);
    const status = String(b.status || 'Success');

    if (!sender || !receiver || !Number.isFinite(amount) || amount <= 0) {
      client.release();
      return res.status(400).json({
        error: 'Sender, receiver and a positive amount are required.'
      });
    }

    const when = b.happened_at ? new Date(b.happened_at) : new Date();

    if (Number.isNaN(when.getTime())) {
      client.release();
      return res.status(400).json({
        error: 'Invalid transaction date.'
      });
    }

    const avgResult = await pool.query(`
      SELECT AVG(amount) AS avg, COUNT(*) AS n
      FROM transactions
      WHERE lower(sender)=lower($1)
        AND lower(status)='success'
    `, [sender]);

    const avgRow = avgResult.rows[0];
    const personalAvg = Number(avgRow.avg) || 1500;
    const averageCount = Number(avgRow.n);
    const ratio = amount / personalAvg;

    const cutoff24 = new Date(
      when.getTime() - 86400000
    ).toISOString();

    const cutoff1 = new Date(
      when.getTime() - 3600000
    ).toISOString();

    const repeatResult = await pool.query(`
      SELECT COUNT(*) AS n
      FROM transactions
      WHERE lower(sender)=lower($1)
        AND lower(receiver)=lower($2)
        AND happened_at >= $3
    `, [sender, receiver, cutoff24]);

    const repeats = Number(repeatResult.rows[0].n);

    const hourResult = await pool.query(`
      SELECT COUNT(*) AS n
      FROM transactions
      WHERE lower(sender)=lower($1)
        AND happened_at >= $2
    `, [sender, cutoff1]);

    const countHour = Number(hourResult.rows[0].n);

    const knownResult = await pool.query(`
      SELECT COUNT(*) AS n
      FROM transactions
      WHERE lower(sender)=lower($1)
        AND lower(receiver)=lower($2)
    `, [sender, receiver]);

    const known = Number(knownResult.rows[0].n) > 0 ? 1 : 0;

    const message = String(b.message || '').toLowerCase();

    const textFlag =
      /\b(otp|kyc|urgent|blocked|prize|lottery|refund|verify|pin|password)\b/.test(message)
        ? 1 : 0;

    let rule = 0;
    const signals = [];

    let absoluteAmountPoints = 0;

    if (amount >= 200000) absoluteAmountPoints = 40;
    else if (amount >= 100000) absoluteAmountPoints = 30;
    else if (amount >= 50000) absoluteAmountPoints = 20;
    else if (amount >= 20000) absoluteAmountPoints = 10;
    else if (amount >= 5000) absoluteAmountPoints = 5;

    let ratioPoints = 0;

    if (ratio >= 10) ratioPoints = 40;
    else if (ratio >= 5) ratioPoints = 30;
    else if (ratio >= 3) ratioPoints = 20;
    else if (ratio >= 2) ratioPoints = 10;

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

    if (!known && averageCount > 0) {
      rule += 5;
      signals.push('First observed payment to this receiver');
    }

    if (textFlag) {
      rule += 10;
      signals.push('Message contains pressure or credential-related wording');
    }

    rule = Math.min(100, rule);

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
      average_sample_count: averageCount,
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

    await client.query('BEGIN');

    await client.query(`
      INSERT INTO transactions (
        id,sender,receiver,amount,happened_at,hour,app,status,
        message,personal_avg,amount_ratio,receiver_repeat_24h,
        tx_count_1h,receiver_known,text_flag,rule_score,
        ml_score,rf_score,anomaly_score,final_score,
        risk_level,model_version,explanation
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
        $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
      )
    `, [
      row.id, row.sender, row.receiver, row.amount,
      row.happened_at, row.hour, row.app, row.status,
      row.message, row.personal_avg, row.amount_ratio,
      row.receiver_repeat_24h, row.tx_count_1h,
      row.receiver_known, row.text_flag, row.rule_score,
      row.ml_score, row.rf_score, row.anomaly_score,
      row.final_score, row.risk_level, row.model_version,
      row.explanation
    ]);

    await client.query(`
      INSERT INTO esp32_alerts(id, score, level, case_id)
      VALUES($1, $2, $3, $4)
    `, [
      `${id}-ALERT`,
      final,
      riskLevel(final).toUpperCase(),
      id
    ]);

    await client.query('COMMIT');

    res.status(201).json({
      ...row,
      explanation,
      esp32: {
        sent: false,
        queued: true,
        delivery: 'waiting-for-device-poll'
      }
    });

  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Rollback failed:', rollbackError);
    }

    console.error(error);
    res.status(500).json({
      error: 'Could not analyse transaction.'
    });

  } finally {
    client.release();
  }
});

// Dashboard metrics
app.get('/api/metrics', async (req, res) => {
  try {
    const countResult = await pool.query(
      'SELECT COUNT(*) AS n FROM transactions'
    );

    const peopleResult = await pool.query(
      'SELECT COUNT(*) AS n FROM people'
    );

    const mlPath = path.join(
      __dirname,
      'models',
      'metrics.json'
    );

    let mlMetrics = null;

    try {
      mlMetrics = JSON.parse(fs.readFileSync(mlPath, 'utf8'));
    } catch (e) {}

    res.json({
      transaction_count: Number(countResult.rows[0].n),
      people_count: Number(peopleResult.rows[0].n),
      ml_metrics: mlMetrics
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Could not retrieve metrics.' });
  }
});

// Start only after database setup succeeds
async function startServer() {
  try {
    await initDatabase();

    app.listen(PORT, () => {
      console.log(`PayGuard AI running on port ${PORT}`);
    });

  } catch (error) {
    console.error('Database startup failed:', error);
    process.exit(1);
  }
}

startServer();
