# uns-stoppage — Stoppage Reason Tracker

A Node.js HTTP function that classifies why machines aren't running. Reads completed state durations from the [uns-state](../uns-state/) PostgreSQL table, auto-classifies stoppages with default reason codes, and accepts manual operator overrides via POST.

## How It Works

```
GET /uns-stoppage (auto-classify + query)
POST /uns-stoppage (manual override)
    │
    ▼
┌─────────────────────────────────────────────┐
│  uns-stoppage (Node.js HTTP function)       │
│                                             │
│  On GET:                                    │
│  1. Find unclassified non-ACTIVE states     │
│     in uns_state table                      │
│  2. Auto-classify with default reasons:     │
│     IDLE→NO_WORK, ALARM→FAULT, etc.        │
│  3. Return stoppages + 24h summary          │
│                                             │
│  On POST:                                   │
│  1. Operator submits real reason            │
│  2. Update stoppage record                  │
│     (overrides auto-classification)         │
└─────────────────────────────────────────────┘
               │
               ▼
          PostgreSQL
    (uns_state → uns_stoppage)
```

## Auto-Classification Rules

When a non-ACTIVE state is found in `uns_state` without a matching `uns_stoppage` record, it gets auto-classified:

| Machine State | Reason Code | Category    | Default Text                         |
| ------------- | ----------- | ----------- | ------------------------------------ |
| `IDLE`        | `NO_WORK`   | planned     | No program scheduled                 |
| `WAITING`     | `STARVED`   | unplanned   | Waiting for operator or material     |
| `ALARM`       | `FAULT`     | unplanned   | Machine fault or alarm condition     |
| `SETUP`       | `SETUP`     | planned     | Tool change or program loading       |
| `OFFLINE`     | `OFFLINE`   | planned     | Machine powered down                 |

Operators can override any auto-classified stoppage with the real reason via POST.

## API Usage

### GET — Auto-classify and query stoppages

```bash
# All stoppages (auto-classifies any new ones first)
curl https://api.fnkit.dev/uns-stoppage

# Filter by machine
curl "https://api.fnkit.dev/uns-stoppage?machine=cnc-01"

# Filter by time range
curl "https://api.fnkit.dev/uns-stoppage?from=2026-02-26T00:00:00Z&to=2026-02-27T00:00:00Z"

# Stoppages needing operator input (auto-classified, >15 min)
curl "https://api.fnkit.dev/uns-stoppage?needs_input=true&min_duration_s=900"

# Filter by site and area
curl "https://api.fnkit.dev/uns-stoppage?site=site1&area=area1"
```

### GET Response

```json
{
  "auto_classified": 3,
  "stoppage_count": 12,
  "stoppages": [
    {
      "id": 1,
      "machine": "cnc-01",
      "state": "ALARM",
      "state_id": 42,
      "reason_code": "FAULT",
      "reason_text": "Machine fault or alarm condition",
      "category": "unplanned",
      "duration_s": 15.0,
      "auto_classified": true,
      "started_at": "2026-02-26T15:10:35Z",
      "ended_at": "2026-02-26T15:10:50Z"
    }
  ],
  "summary_24h": [
    { "reason_code": "NO_WORK", "category": "planned", "count": 8, "total_seconds": 480.0, "avg_seconds": 60.0 },
    { "reason_code": "FAULT", "category": "unplanned", "count": 3, "total_seconds": 45.0, "avg_seconds": 15.0 },
    { "reason_code": "SETUP", "category": "planned", "count": 5, "total_seconds": 200.0, "avg_seconds": 40.0 }
  ]
}
```

### POST — Manual override by state_id

```bash
curl -X POST -H "Content-Type: application/json" \
  -d '{"state_id": 42, "reason_code": "TOOL_BREAK", "reason_text": "Drill snapped mid-cycle", "category": "unplanned"}' \
  https://api.fnkit.dev/uns-stoppage
```

### POST — Manual override by machine (most recent stoppage)

```bash
curl -X POST -H "Content-Type: application/json" \
  -d '{"machine": "cnc-01", "reason_code": "MATERIAL", "reason_text": "Waiting for raw stock delivery", "category": "unplanned"}' \
  https://api.fnkit.dev/uns-stoppage
```

### POST Response

```json
{
  "updated": true,
  "stoppage": {
    "id": 1,
    "machine": "cnc-01",
    "state": "ALARM",
    "reason_code": "TOOL_BREAK",
    "reason_text": "Drill snapped mid-cycle",
    "category": "unplanned",
    "auto_classified": false,
    "duration_s": 15.0
  }
}
```

## Common Reason Codes

Auto-classified defaults plus suggested manual codes:

| Code           | Category  | Description                    |
| -------------- | --------- | ------------------------------ |
| `NO_WORK`      | planned   | No program scheduled           |
| `SETUP`        | planned   | Tool change / program loading  |
| `OFFLINE`      | planned   | Machine powered down           |
| `BREAK`        | planned   | Operator break                 |
| `MAINTENANCE`  | planned   | Scheduled maintenance          |
| `FAULT`        | unplanned | Generic machine fault          |
| `TOOL_BREAK`   | unplanned | Tool breakage                  |
| `TOOL_WEAR`    | unplanned | Tool life exceeded             |
| `STARVED`      | unplanned | Waiting for material           |
| `MATERIAL`     | unplanned | Material quality issue         |
| `OPERATOR`     | unplanned | Waiting for operator           |
| `QUALITY`      | unplanned | Quality hold / inspection      |
| `ELECTRICAL`   | unplanned | Electrical fault               |
| `HYDRAULIC`    | unplanned | Hydraulic system fault         |
| `COOLANT`      | unplanned | Coolant system issue           |

## PostgreSQL Table

Auto-created on first run:

```sql
CREATE TABLE IF NOT EXISTS uns_stoppage (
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
```

The `state_id` column links back to `uns_state.id` — each stoppage maps 1:1 to a completed non-ACTIVE state.

## Quick Start

```bash
# Ensure fnkit-network, postgres, and uns-state are running
docker network create fnkit-network 2>/dev/null || true
# (uns-state should already be running and populating uns_state table)

# Build and start
docker compose up -d

# Check logs
docker logs -f uns-stoppage

# Auto-classify + query
curl http://localhost:8080/uns-stoppage
```

## Useful Queries

### Stoppage Pareto (top reasons by total time)

```sql
SELECT reason_code, category,
       COUNT(*) AS count,
       ROUND(SUM(duration_s) / 60, 1) AS total_minutes
FROM uns_stoppage
WHERE started_at >= NOW() - INTERVAL '24 hours'
GROUP BY reason_code, category
ORDER BY total_minutes DESC;
```

### Planned vs Unplanned downtime

```sql
SELECT category,
       COUNT(*) AS count,
       ROUND(SUM(duration_s) / 3600, 2) AS total_hours
FROM uns_stoppage
WHERE started_at >= NOW() - INTERVAL '24 hours'
GROUP BY category;
```

### Unplanned stoppages per machine

```sql
SELECT machine, reason_code,
       COUNT(*) AS count,
       ROUND(SUM(duration_s) / 60, 1) AS total_minutes
FROM uns_stoppage
WHERE category = 'unplanned'
  AND started_at >= NOW() - INTERVAL '8 hours'
GROUP BY machine, reason_code
ORDER BY machine, total_minutes DESC;
```

## GET Query Parameters

| Parameter        | Example                | Description                                          |
| ---------------- | ---------------------- | ---------------------------------------------------- |
| `machine`        | `cnc-01`               | Filter by machine name                               |
| `site`           | `site1`                | Filter by site                                       |
| `area`           | `area1`                | Filter by area                                       |
| `from`           | `2026-02-26T00:00:00Z` | Stoppages starting after this time                   |
| `to`             | `2026-02-27T00:00:00Z` | Stoppages ending before this time                    |
| `needs_input`    | `true`                 | Only auto-classified stoppages (needing operator input) |
| `min_duration_s` | `900`                  | Only stoppages longer than N seconds (900 = 15 min)  |

## Configuration

| Variable         | Default                                                            | Description                          |
| ---------------- | ------------------------------------------------------------------ | ------------------------------------ |
| `FUNCTION_TARGET`| `uns-stoppage`                                                     | Function name                        |
| `DATABASE_URL`   | `postgres://fnkit:fnkit@fnkit-postgres:5432/fnkit?sslmode=disable` | PostgreSQL connection string         |
| `CACHE_URL`      | `redis://fnkit-cache:6379`                                         | Valkey/Redis connection              |
| `STATE_TABLE`    | `uns_state`                                                        | Source table (from uns-state)        |
| `STOPPAGE_TABLE` | `uns_stoppage`                                                     | Stoppage table name                  |

## Built With

- [fnkit](https://github.com/functionkit/fnkit) — scaffolded with `fnkit node uns-stoppage`
- [@google-cloud/functions-framework](https://github.com/GoogleCloudPlatform/functions-framework-nodejs) — HTTP function framework
- [pg](https://github.com/brianc/node-postgres) — PostgreSQL client
- [ioredis](https://github.com/redis/ioredis) — Valkey/Redis client
