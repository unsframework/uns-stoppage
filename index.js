const functions = require('@google-cloud/functions-framework')
const Redis = require('ioredis')
const { Pool } = require('pg')

// ── Cache connection ─────────────────────────────────────────────────
const CACHE_URL = process.env.CACHE_URL || 'redis://fnkit-cache:6379'
const DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://fnkit:fnkit@fnkit-postgres:5432/fnkit?sslmode=disable'
const STATE_TABLE = process.env.STATE_TABLE || 'uns_state'
const STOPPAGE_TABLE = process.env.STOPPAGE_TABLE || 'uns_stoppage'

let cache
let db

function connectCache() {
  if (!cache) {
    cache = new Redis(CACHE_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 3,
      retryStrategy(times) {
        if (times > 3) return null
        return Math.min(times * 200, 2000)
      },
    })
    cache.on('error', (err) =>
      console.error('[uns-stoppage] Cache error:', err.message),
    )
  }
  return cache
}

function connectDB() {
  if (!db) {
    db = new Pool({ connectionString: DATABASE_URL })
    db.on('error', (err) =>
      console.error('[uns-stoppage] DB error:', err.message),
    )
  }
  return db
}

// ── Auto-classification rules ────────────────────────────────────────
// Maps machine states to default stoppage reason codes and categories.
// Operators can override these via POST.

const AUTO_CLASSIFY = {
  IDLE: {
    reason_code: 'NO_WORK',
    reason_text: 'No program scheduled',
    category: 'planned',
  },
  WAITING: {
    reason_code: 'STARVED',
    reason_text: 'Waiting for operator or material',
    category: 'unplanned',
  },
  ALARM: {
    reason_code: 'FAULT',
    reason_text: 'Machine fault or alarm condition',
    category: 'unplanned',
  },
  SETUP: {
    reason_code: 'SETUP',
    reason_text: 'Tool change or program loading',
    category: 'planned',
  },
  OFFLINE: {
    reason_code: 'OFFLINE',
    reason_text: 'Machine powered down',
    category: 'planned',
  },
}

// ── Main function ────────────────────────────────────────────────────
//
// GET  /uns-stoppage              → auto-classify unclassified stoppages from uns_state
// GET  /uns-stoppage?machine=X    → get stoppages for a specific machine
// GET  /uns-stoppage?from=&to=    → get stoppages in a time range
// POST /uns-stoppage              → manual override: assign reason to a specific stoppage
//   Body: { "state_id": 42, "reason_code": "TOOL_BREAK", "reason_text": "Drill snapped", "category": "unplanned" }
//   Or:   { "machine": "cnc-01", "reason_code": "MATERIAL", "reason_text": "Waiting for raw stock", "category": "unplanned" }

functions.http('uns-stoppage', async (req, res) => {
  const pool = connectDB()
  const rdb = connectCache()

  try {
    await rdb.connect().catch(() => {})

    // Ensure stoppage table exists
    await ensureTable(pool)

    if (req.method === 'POST') {
      return await handlePost(req, res, pool)
    }

    // GET — auto-classify + return stoppages
    return await handleGet(req, res, pool)
  } catch (err) {
    console.error('[uns-stoppage] Error:', err)
    res
      .status(500)
      .json({ error: 'Internal error', detail: err.message })
  }
})

// ── GET Handler ──────────────────────────────────────────────────────
// 1. Find unclassified state rows (non-ACTIVE states not yet in uns_stoppage)
// 2. Auto-classify them with default reason codes
// 3. Return all stoppages (optionally filtered by machine/time)

async function handleGet(req, res, pool) {
  const machine = req.query.machine || null
  const from = req.query.from || null
  const to = req.query.to || null
  const needsInput = req.query.needs_input === 'true'
  const minDuration = parseFloat(req.query.min_duration_s) || null
  const site = req.query.site || null
  const area = req.query.area || null

  // Auto-classify any new unclassified stoppages
  const classified = await autoClassify(pool)

  // Query stoppages
  let query = `
    SELECT s.id, s.logged_at, s.enterprise, s.site, s.area, s.machine,
           s.state_id, s.state, s.reason_code, s.reason_text, s.category,
           s.duration_s, s.auto_classified,
           s.started_at, s.ended_at
    FROM ${STOPPAGE_TABLE} s
    WHERE 1=1
  `
  const params = []
  let paramIdx = 1

  // Filter: only auto-classified stoppages that need operator input
  if (needsInput) {
    query += ` AND s.auto_classified = true`
  }

  // Filter: minimum duration in seconds (e.g. 900 for 15 minutes)
  if (minDuration) {
    query += ` AND s.duration_s >= $${paramIdx++}`
    params.push(minDuration)
  }

  if (machine) {
    query += ` AND s.machine = $${paramIdx++}`
    params.push(machine)
  }
  if (site) {
    query += ` AND s.site = $${paramIdx++}`
    params.push(site)
  }
  if (area) {
    query += ` AND s.area = $${paramIdx++}`
    params.push(area)
  }
  if (from) {
    query += ` AND s.started_at >= $${paramIdx++}`
    params.push(from)
  }
  if (to) {
    query += ` AND s.ended_at <= $${paramIdx++}`
    params.push(to)
  }

  query += ' ORDER BY s.started_at DESC LIMIT 200'

  const result = await pool.query(query, params)

  // Summary stats
  const summary = await pool.query(
    `
    SELECT
      reason_code,
      category,
      COUNT(*) AS count,
      ROUND(SUM(duration_s)::numeric, 1) AS total_seconds,
      ROUND(AVG(duration_s)::numeric, 1) AS avg_seconds
    FROM ${STOPPAGE_TABLE}
    WHERE started_at >= NOW() - INTERVAL '24 hours'
    GROUP BY reason_code, category
    ORDER BY total_seconds DESC
  `,
  )

  res.status(200).json({
    auto_classified: classified,
    stoppage_count: result.rows.length,
    stoppages: result.rows,
    summary_24h: summary.rows,
  })
}

// ── POST Handler ─────────────────────────────────────────────────────
// Manual override — operator assigns a specific reason to a stoppage.
//
// Option 1: By state_id (links to uns_state row)
//   { "state_id": 42, "reason_code": "TOOL_BREAK", "reason_text": "...", "category": "unplanned" }
//
// Option 2: By machine (updates the most recent stoppage for that machine)
//   { "machine": "cnc-01", "reason_code": "MATERIAL", "reason_text": "...", "category": "unplanned" }

async function handlePost(req, res, pool) {
  const body = req.body || {}

  if (!body.reason_code) {
    return res.status(400).json({ error: 'reason_code is required' })
  }

  if (!body.category) {
    return res
      .status(400)
      .json({ error: 'category is required (planned or unplanned)' })
  }

  if (body.state_id) {
    // Update by state_id
    const result = await pool.query(
      `
      UPDATE ${STOPPAGE_TABLE}
      SET reason_code = $1, reason_text = $2, category = $3, auto_classified = false, logged_at = NOW()
      WHERE state_id = $4
      RETURNING *
    `,
      [
        body.reason_code,
        body.reason_text || '',
        body.category,
        body.state_id,
      ],
    )

    if (result.rows.length === 0) {
      // State_id not yet classified — check if it exists in uns_state
      const stateRow = await pool.query(
        `SELECT * FROM ${STATE_TABLE} WHERE id = $1 AND state != 'ACTIVE'`,
        [body.state_id],
      )

      if (stateRow.rows.length === 0) {
        return res.status(404).json({
          error: `State ID ${body.state_id} not found or is ACTIVE (not a stoppage)`,
        })
      }

      // Insert manual classification
      const s = stateRow.rows[0]
      await pool.query(
        `
        INSERT INTO ${STOPPAGE_TABLE}
          (enterprise, site, area, machine, state_id, state, reason_code, reason_text, category, duration_s, auto_classified, started_at, ended_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, $11, $12)
      `,
        [
          s.enterprise,
          s.site,
          s.area,
          s.machine,
          s.id,
          s.state,
          body.reason_code,
          body.reason_text || '',
          body.category,
          s.duration_s,
          s.started_at,
          s.ended_at,
        ],
      )

      return res.status(201).json({
        updated: true,
        state_id: body.state_id,
        reason_code: body.reason_code,
        category: body.category,
        auto_classified: false,
      })
    }

    return res.status(200).json({
      updated: true,
      stoppage: result.rows[0],
    })
  }

  if (body.machine) {
    // Update most recent stoppage for this machine
    const result = await pool.query(
      `
      UPDATE ${STOPPAGE_TABLE}
      SET reason_code = $1, reason_text = $2, category = $3, auto_classified = false, logged_at = NOW()
      WHERE id = (
        SELECT id FROM ${STOPPAGE_TABLE}
        WHERE machine = $4
        ORDER BY started_at DESC
        LIMIT 1
      )
      RETURNING *
    `,
      [
        body.reason_code,
        body.reason_text || '',
        body.category,
        body.machine,
      ],
    )

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: `No stoppages found for machine ${body.machine}`,
      })
    }

    return res.status(200).json({
      updated: true,
      stoppage: result.rows[0],
    })
  }

  return res.status(400).json({
    error: 'Provide either state_id or machine to identify the stoppage',
  })
}

// ── Auto-Classification ──────────────────────────────────────────────
// Finds state rows in uns_state where state != ACTIVE and no matching
// row exists in uns_stoppage yet. Creates a stoppage record with the
// default classification for that state.

async function autoClassify(pool) {
  const result = await pool.query(`
    SELECT st.*
    FROM ${STATE_TABLE} st
    LEFT JOIN ${STOPPAGE_TABLE} sp ON sp.state_id = st.id
    WHERE st.state != 'ACTIVE'
      AND sp.id IS NULL
    ORDER BY st.started_at DESC
    LIMIT 500
  `)

  if (result.rows.length === 0) return 0

  let classified = 0

  for (const row of result.rows) {
    const rule = AUTO_CLASSIFY[row.state]
    if (!rule) continue

    try {
      await pool.query(
        `
        INSERT INTO ${STOPPAGE_TABLE}
          (enterprise, site, area, machine, state_id, state, reason_code, reason_text, category, duration_s, auto_classified, started_at, ended_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11, $12)
        ON CONFLICT (state_id) DO NOTHING
      `,
        [
          row.enterprise,
          row.site,
          row.area,
          row.machine,
          row.id,
          row.state,
          rule.reason_code,
          rule.reason_text,
          rule.category,
          row.duration_s,
          row.started_at,
          row.ended_at,
        ],
      )
      classified++
    } catch (err) {
      console.error(
        `[uns-stoppage] Failed to classify state ${row.id}:`,
        err.message,
      )
    }
  }

  if (classified > 0) {
    console.log(`[uns-stoppage] Auto-classified ${classified} stoppages`)
  }

  return classified
}

// ── Table Setup ──────────────────────────────────────────────────────

async function ensureTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${STOPPAGE_TABLE} (
      id              BIGSERIAL    PRIMARY KEY,
      logged_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      enterprise      TEXT         NOT NULL,
      site            TEXT         NOT NULL,
      area            TEXT         NOT NULL,
      machine         TEXT         NOT NULL,
      state_id        BIGINT       UNIQUE,
      state           TEXT         NOT NULL,
      reason_code     TEXT         NOT NULL,
      reason_text     TEXT         NOT NULL DEFAULT '',
      category        TEXT         NOT NULL,
      duration_s      NUMERIC      NOT NULL,
      auto_classified BOOLEAN      NOT NULL DEFAULT true,
      started_at      TIMESTAMPTZ,
      ended_at        TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_${STOPPAGE_TABLE}_machine ON ${STOPPAGE_TABLE} (machine);
    CREATE INDEX IF NOT EXISTS idx_${STOPPAGE_TABLE}_time ON ${STOPPAGE_TABLE} (started_at, ended_at);
    CREATE INDEX IF NOT EXISTS idx_${STOPPAGE_TABLE}_reason ON ${STOPPAGE_TABLE} (reason_code, category);
  `)
}
