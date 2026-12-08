import { installedConfig, write } from '../storage.js';
import { count, id, requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

export const RETENTION_DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RETENTION_DAYS = 3650;

export function resolveRetentionCutoff(now, { before = null, retentionDays = null } = {}) {
  utc(now, 'now');
  if (before !== null && before !== undefined && before !== '') {
    utc(before, 'before');
    requireThat(Date.parse(before) <= Date.parse(now), 'cutoff_in_future',
      'Retention cutoff cannot be later than the operation time');
    return { cutoff: before, policy: 'before', retentionDays: null };
  }
  const days = retentionDays;
  requireThat(Number.isSafeInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS,
    'invalid_input', `retention-days must be an integer from 1 to ${MAX_RETENTION_DAYS}`);
  const cutoff = new Date(Date.parse(now) - days * RETENTION_DAY_MS).toISOString();
  return { cutoff, policy: 'days', retentionDays: days };
}

function scopeStationIds(directory, { station = null, segment = null, topic = null }) {
  if (station !== null && station !== undefined) {
    const entry = findStation(directory, station);
    return { stations: [entry.id], segment: entry.segment, topic };
  }
  if (segment !== null && segment !== undefined) {
    id(segment, 'segment');
    const partition = directory.segments.find(item => item.id === segment);
    requireThat(partition, 'unknown_segment', `No registered segment ${segment}`);
    return { stations: partition.stations.map(item => item.id), segment, topic };
  }
  return { stations: directory.segments.flatMap(partition => partition.stations.map(item => item.id)),
    segment: null, topic };
}

function candidateRows(db, { cutoff, stationIds, topic }) {
  const placeholders = stationIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT d.ordinal, d.topic, d.sequence, d.station, d.envelope_digest, d.envelope,
      d.served_at, r.issued_at, r.expires_at, r.action,
      a.digest AS receipt_digest, a.outcome, a.head_sequence,
      a.observed_at, a.received_at, a.document AS receipt_document
    FROM deliveries d
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE d.archived_at IS NULL AND r.issued_at <= ?
      AND d.station IN (${placeholders})
      AND (? IS NULL OR d.topic = ?)
    ORDER BY d.ordinal
  `).all(cutoff, ...stationIds, topic ?? null, topic ?? null);
}

function archiveSnapshot(db, run, row) {
  db.prepare(`
    INSERT INTO delivery_archive
      (ordinal, run_id, archived_at, cutoff, station, topic, sequence, action,
       issued_at, expires_at, envelope_digest, envelope, served_at,
       receipt_digest, receipt_document, outcome, head_sequence, observed_at, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.ordinal, run.runId, run.operatedAt, run.cutoff,
    row.station, row.topic, row.sequence, row.action,
    row.issued_at, row.expires_at, row.envelope_digest, row.envelope, row.served_at,
    row.receipt_digest ?? null, row.receipt_document ?? null,
    row.outcome ?? null, row.head_sequence ?? null,
    row.observed_at ?? null, row.received_at ?? null
  );
  db.prepare('UPDATE deliveries SET archived_at = ?, archive_run = ? WHERE ordinal = ?')
    .run(run.operatedAt, run.runId, row.ordinal);
}

function materialSummary(row) {
  return {
    station: row.station,
    topic: row.topic,
    sequence: row.sequence,
    action: row.action,
    digest: row.envelope_digest,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    servedAt: row.served_at ?? null,
    receipt: row.receipt_digest ? {
      digest: row.receipt_digest,
      outcome: row.outcome,
      headSequence: row.head_sequence,
      observedAt: row.observed_at,
      receivedAt: row.received_at
    } : null
  };
}

export function runRetention(db, value = {}) {
  const now = value.now ?? new Date().toISOString();
  utc(now, 'now');
  const directory = installedConfig(db);
  const { cutoff, policy, retentionDays } = resolveRetentionCutoff(now, {
    before: value.before ?? null,
    retentionDays: value.retentionDays ?? null
  });
  const scope = scopeStationIds(directory, {
    station: value.station ?? null,
    segment: value.segment ?? null,
    topic: value.topic ?? null
  });
  if (value.topic !== null && value.topic !== undefined) {
    id(value.topic, 'topic');
  }
  const dryRun = value.dryRun === true;
  if (dryRun) {
    const rows = candidateRows(db, { cutoff, stationIds: scope.stations, topic: scope.topic });
    return {
      dryRun: true,
      at: now,
      cutoff,
      policy,
      retentionDays,
      scope: { station: value.station ?? null, segment: scope.segment, topic: scope.topic },
      candidates: rows.length,
      withReceipt: rows.filter(row => row.receipt_digest !== null).length,
      withoutReceipt: rows.filter(row => row.receipt_digest === null).length,
      archived: rows.map(materialSummary)
    };
  }

  return write(db, () => {
    const rows = candidateRows(db, { cutoff, stationIds: scope.stations, topic: scope.topic });
    const items = rows.map(materialSummary);
    const withReceipt = rows.filter(row => row.receipt_digest !== null).length;
    const withoutReceipt = rows.length - withReceipt;
    const ordinalRow = db.prepare('SELECT COALESCE(MAX(ordinal), 0) + 1 AS ordinal FROM retention_runs').get();
    const ordinal = ordinalRow.ordinal;
    const runId = `retention-${String(ordinal).padStart(3, '0')}`;
    db.prepare(`
      INSERT INTO retention_runs
        (ordinal, run_id, operated_at, cutoff, policy, retention_days,
         scope_station, scope_topic, scope_segment, dry_run,
         archived_count, with_receipt_count, without_receipt_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(ordinal, runId, now, cutoff, policy, retentionDays,
      value.station ?? null, scope.topic, scope.segment,
      rows.length, withReceipt, withoutReceipt);
    for (const row of rows) {
      archiveSnapshot(db, { runId, operatedAt: now, cutoff }, row);
    }
    return {
      dryRun: false,
      runId,
      ordinal,
      at: now,
      cutoff,
      policy,
      retentionDays,
      scope: { station: value.station ?? null, segment: scope.segment, topic: scope.topic },
      archived: rows.length,
      withReceipt,
      withoutReceipt,
      items
    };
  });
}

function classifyActive(row, now) {
  if (row.receipt_digest !== null) {
    return 'confirmed';
  }
  if (row.served_at !== null) {
    return 'pending';
  }
  return 'never_sent';
}

function reviewMaterial(row, state, now) {
  const withinWindow = now === null ? null : row.expires_at > now && row.issued_at <= now;
  return {
    state,
    station: row.station,
    topic: row.topic,
    sequence: row.sequence,
    action: row.action,
    digest: row.envelope_digest,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    withinWindow,
    servedAt: row.served_at ?? null,
    archivedAt: row.archived_at ?? null,
    runId: row.archive_run ?? null,
    receipt: row.receipt_digest !== null && row.receipt_digest !== undefined ? {
      digest: row.receipt_digest,
      outcome: row.outcome,
      headSequence: row.head_sequence,
      observedAt: row.observed_at,
      receivedAt: row.received_at
    } : null
  };
}

export function retentionReview(db, options = {}) {
  const now = options.now ?? new Date().toISOString();
  utc(now, 'now');
  const stateFilter = options.state ?? null;
  if (stateFilter !== null) {
    requireThat(['archived', 'confirmed', 'pending', 'never_sent'].includes(stateFilter),
      'invalid_input', 'state must be one of archived, confirmed, pending, never_sent');
  }
  const limit = options.limit ?? 256;
  count(limit, 'limit', 1, 1024);
  const directory = installedConfig(db);
  const scope = scopeStationIds(directory, {
    station: options.station ?? null,
    segment: options.segment ?? null,
    topic: options.topic ?? null
  });
  if (options.topic !== null && options.topic !== undefined) {
    id(options.topic, 'topic');
  }
  const placeholders = scope.stations.map(() => '?').join(',');
  const active = db.prepare(`
    SELECT d.ordinal, d.station, d.topic, d.sequence, d.envelope_digest, d.served_at,
      d.archived_at, d.archive_run, r.issued_at, r.expires_at, r.action,
      a.digest AS receipt_digest, a.outcome, a.head_sequence, a.observed_at, a.received_at
    FROM deliveries d
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    LEFT JOIN receipts a ON a.delivery = d.ordinal
    WHERE d.archived_at IS NULL AND d.station IN (${placeholders})
      AND (? IS NULL OR d.topic = ?)
    ORDER BY d.ordinal
  `).all(...scope.stations, options.topic ?? null, options.topic ?? null);
  const archived = db.prepare(`
    SELECT ordinal, station, topic, sequence, action, issued_at, expires_at,
      envelope_digest, served_at, archived_at, run_id, cutoff,
      receipt_digest, outcome, head_sequence, observed_at, received_at
    FROM delivery_archive
    WHERE station IN (${placeholders}) AND (? IS NULL OR topic = ?)
    ORDER BY ordinal
  `).all(...scope.stations, options.topic ?? null, options.topic ?? null);
  const materials = [];
  const summary = { archived: 0, confirmed: 0, pending: 0, never_sent: 0 };
  for (const row of active) {
    const state = classifyActive(row, now);
    summary[state] += 1;
    if (stateFilter === null || stateFilter === state) {
      materials.push(reviewMaterial(row, state, now));
    }
  }
  for (const row of archived) {
    summary.archived += 1;
    if (stateFilter === null || stateFilter === 'archived') {
      materials.push({
        state: 'archived',
        station: row.station,
        topic: row.topic,
        sequence: row.sequence,
        action: row.action,
        digest: row.envelope_digest,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        withinWindow: row.issued_at <= now && row.expires_at > now,
        servedAt: row.served_at ?? null,
        archivedAt: row.archived_at,
        runId: row.run_id,
        cutoff: row.cutoff,
        receipt: row.receipt_digest ? {
          digest: row.receipt_digest,
          outcome: row.outcome,
          headSequence: row.head_sequence,
          observedAt: row.observed_at,
          receivedAt: row.received_at
        } : null
      });
    }
  }
  materials.sort((left, right) => {
    if (left.topic !== right.topic) {
      return left.topic < right.topic ? -1 : 1;
    }
    if (left.station !== right.station) {
      return left.station < right.station ? -1 : 1;
    }
    return left.sequence - right.sequence;
  });
  const page = materials.slice(0, limit);
  const runs = db.prepare(`
    SELECT run_id AS runId, ordinal, operated_at AS operatedAt, cutoff, policy,
      retention_days AS retentionDays, scope_station AS station, scope_topic AS topic,
      scope_segment AS segment, archived_count AS archived,
      with_receipt_count AS withReceipt, without_receipt_count AS withoutReceipt
    FROM retention_runs ORDER BY ordinal
  `).all();
  return {
    at: now,
    scope: { station: options.station ?? null, segment: scope.segment, topic: scope.topic },
    state: stateFilter,
    summary,
    total: materials.length,
    truncated: materials.length > page.length,
    materials: page,
    items: page,
    runs
  };
}

export function listRetentionRuns(db) {
  installedConfig(db);
  return db.prepare(`
    SELECT run_id AS runId, ordinal, operated_at AS operatedAt, cutoff, policy,
      retention_days AS retentionDays, scope_station AS station, scope_topic AS topic,
      scope_segment AS segment, archived_count AS archived,
      with_receipt_count AS withReceipt, without_receipt_count AS withoutReceipt
    FROM retention_runs ORDER BY ordinal
  `).all();
}

// 别名导出，便于按不同命名习惯的调用方使用。
export const retentionRun = runRetention;
export const retentionCleanup = runRetention;
export const cleanupRetention = runRetention;
export const applyRetention = runRetention;
export const executeRetention = runRetention;
export const runRetentionOperation = runRetention;
export const archiveDeliveries = runRetention;
export const retentionReviewView = retentionReview;
export const reviewRetention = retentionReview;
export const retentionStatus = retentionReview;
export const getRetentionReview = retentionReview;
export const listRetentionMaterials = retentionReview;
export const retentionReport = retentionReview;
