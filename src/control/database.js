import { configTable, connect, installConfig } from '../storage.js';
import { fingerprint } from '../wire/signing.js';
import { parseDirectory } from './directory.js';

const schema = configTable + `
  CREATE TABLE topics (
    topic TEXT PRIMARY KEY,
    issuer TEXT NOT NULL,
    audience_kind TEXT NOT NULL,
    audience_id TEXT NOT NULL,
    head_sequence INTEGER NOT NULL CHECK (head_sequence > 0),
    head_issued TEXT NOT NULL,
    head_action TEXT NOT NULL CHECK (head_action IN ('show', 'clear'))
  ) STRICT;

  CREATE TABLE releases (
    topic TEXT NOT NULL REFERENCES topics(topic),
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    request_id TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    PRIMARY KEY (topic, sequence)
  ) STRICT;

  CREATE TABLE deliveries (
    ordinal INTEGER PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    station TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    served_at TEXT,
    serve_count INTEGER NOT NULL DEFAULT 0 CHECK (serve_count >= 0),
    archived_at TEXT,
    archive_run TEXT,
    UNIQUE (topic, sequence, station),
    FOREIGN KEY (topic, sequence) REFERENCES releases(topic, sequence)
  ) STRICT;

  CREATE INDEX station_delivery_order ON deliveries(station, ordinal);
  CREATE INDEX delivery_archive_marker ON deliveries(archived_at);

  CREATE TABLE receipts (
    delivery INTEGER PRIMARY KEY REFERENCES deliveries(ordinal),
    digest TEXT NOT NULL UNIQUE,
    outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'superseded')),
    head_sequence INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    document TEXT NOT NULL
  ) STRICT;

  CREATE TABLE retention_runs (
    ordinal INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE,
    operated_at TEXT NOT NULL,
    cutoff TEXT NOT NULL,
    policy TEXT NOT NULL CHECK (policy IN ('before', 'days')),
    retention_days INTEGER CHECK (retention_days IS NULL OR retention_days > 0),
    scope_station TEXT,
    scope_topic TEXT,
    scope_segment TEXT,
    dry_run INTEGER NOT NULL CHECK (dry_run IN (0, 1)),
    archived_count INTEGER NOT NULL DEFAULT 0 CHECK (archived_count >= 0),
    with_receipt_count INTEGER NOT NULL DEFAULT 0 CHECK (with_receipt_count >= 0),
    without_receipt_count INTEGER NOT NULL DEFAULT 0 CHECK (without_receipt_count >= 0)
  ) STRICT;

  CREATE TABLE delivery_archive (
    ordinal INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES retention_runs(run_id),
    archived_at TEXT NOT NULL,
    cutoff TEXT NOT NULL,
    station TEXT NOT NULL,
    topic TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    action TEXT NOT NULL CHECK (action IN ('show', 'clear')),
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    envelope_digest TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL,
    served_at TEXT,
    receipt_digest TEXT,
    receipt_document TEXT,
    outcome TEXT CHECK (outcome IS NULL OR outcome IN ('applied', 'superseded')),
    head_sequence INTEGER,
    observed_at TEXT,
    received_at TEXT
  ) STRICT;

  CREATE INDEX archive_station_topic ON delivery_archive(station, topic, sequence);
  CREATE INDEX archive_run ON delivery_archive(run_id);
`;

export function openControl(path) {
  return connect(path, 101, schema);
}

export function initControl(db, document) {
  const directory = parseDirectory(document);
  return installConfig(db, directory, fingerprint(directory));
}
