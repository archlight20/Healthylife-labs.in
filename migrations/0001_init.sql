-- HealthyLife labs.in: tables for the booking API (src/worker.js) on Cloudflare D1.
-- Apply with:  npx wrangler d1 migrations apply healthylife-db --remote
-- Times are ISO 8601 in UTC (for example 2026-12-21T03:00:00.000Z); day and slot are India time.

-- One row per booking. The readable columns are for looking bookings up in the D1 console;
-- "data" holds the whole booking as JSON (tests with prices, patient, address, discount).
CREATE TABLE bookings (
  id             TEXT PRIMARY KEY,          -- HL-YYMMDD-XXXXXX (YYMMDD is the appointment day)
  created_at     TEXT NOT NULL,
  status         TEXT NOT NULL,             -- confirmed | cancelled
  day            TEXT NOT NULL,             -- YYYY-MM-DD
  slot           TEXT NOT NULL,             -- HH:MM
  mode           TEXT NOT NULL,             -- home | lab
  patient_name   TEXT NOT NULL,
  patient_phone  TEXT NOT NULL,             -- 10 digits, no +91
  patient_email  TEXT,
  tests          TEXT NOT NULL,             -- test names, comma separated
  address        TEXT,                      -- home collection only
  total          INTEGER NOT NULL,          -- rupees payable, after the discount
  emailed        TEXT,                      -- JSON list: "team", "customer"
  email_error    TEXT,
  cancelled_at   TEXT,
  cancel_reason  TEXT,
  cancel_note    TEXT,
  cancel_emailed TEXT,                      -- JSON list, as emailed
  data           TEXT NOT NULL,
  ip_hash        TEXT                       -- SHA-256 of the visitor's address (bookings-per-hour limit only)
);
CREATE INDEX bookings_by_day ON bookings (day, slot);
CREATE INDEX bookings_by_ip ON bookings (ip_hash, created_at);

-- "Get a call back" requests from the home page
CREATE TABLE callbacks (
  id       TEXT PRIMARY KEY,                -- CB-XXXXXXXX
  at       TEXT NOT NULL,
  kind     TEXT NOT NULL,                   -- booking | support
  phone    TEXT NOT NULL,
  name     TEXT,
  consent  INTEGER NOT NULL DEFAULT 0,
  emailed  INTEGER NOT NULL DEFAULT 0,
  ip_hash  TEXT
);
CREATE INDEX callbacks_by_phone ON callbacks (phone, at);
CREATE INDEX callbacks_by_ip ON callbacks (ip_hash, at);

-- Wrong booking ID / mobile pairs when cancelling, so numbers cannot be guessed by trying many
CREATE TABLE cancel_misses (
  ip_hash  TEXT NOT NULL,
  at       TEXT NOT NULL
);
CREATE INDEX cancel_misses_by_ip ON cancel_misses (ip_hash, at);
