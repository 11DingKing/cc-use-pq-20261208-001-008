import { installedConfig } from '../storage.js';
import { count, id, requireThat, utc } from '../wire/values.js';
import { ALIGNMENT_VERSION } from '../wire/alignment.js';
import { findStation } from './directory.js';

function latestRun(db) {
  return db.prepare(`
    SELECT run_id AS runId, cutoff, operated_at AS operatedAt
    FROM retention_runs ORDER BY ordinal DESC LIMIT 1
  `).get() ?? null;
}

/**
 * Build the compact continuation alignment for one station.
 *
 * The alignment carries exactly one signed current-frontier envelope per topic
 * (the latest version the desk knows for that station). Panels use it to catch
 * up after retention removed the older transmission material from the online
 * queue; they never need to re-fetch the cleaned history. Every envelope stays
 * issuer-signed and is verified on the panel.
 */
export function buildStationAlignment(db, stationId, options = {}) {
  const now = options.now ?? new Date().toISOString();
  utc(now, 'now');
  id(stationId, 'station');
  const directory = installedConfig(db);
  const station = findStation(directory, stationId);
  count(options.limit ?? 256, 'limit', 1, 256);
  const rows = db.prepare(`
    SELECT d.topic, d.sequence, d.envelope_digest, d.envelope,
      d.archived_at, d.archive_run, r.action
    FROM deliveries d
    JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
    WHERE d.station = ?
      AND d.sequence = (
        SELECT MAX(d2.sequence) FROM deliveries d2
        WHERE d2.station = d.station AND d2.topic = d.topic
      )
    ORDER BY d.topic
    LIMIT ?
  `).all(station.id, options.limit ?? 256);
  const run = latestRun(db);
  const items = rows.map(row => {
    const envelope = JSON.parse(row.envelope);
    requireThat(envelope.body.station === station.id,
      'alignment_recipient_mismatch', 'Alignment envelope is not addressed to the station');
    requireThat(envelope.body.segment === station.segment,
      'alignment_segment_mismatch', 'Alignment envelope segment does not match the station');
    return {
      topic: row.topic,
      sequence: row.sequence,
      digest: row.envelope_digest,
      action: row.action,
      archived: row.archived_at !== null,
      ...(row.archived_at ? { archivedAt: row.archived_at, runId: row.archive_run } : {}),
      envelope
    };
  });
  return {
    version: ALIGNMENT_VERSION,
    station: station.id,
    segment: station.segment,
    generatedAt: now,
    runId: run?.runId ?? null,
    cutoff: run?.cutoff ?? null,
    items
  };
}

// CLI-facing alias kept explicit.
export const exportStationAlignment = buildStationAlignment;
export const stationAlignment = buildStationAlignment;
export const buildAlignment = buildStationAlignment;
export const exportAlignment = buildStationAlignment;
export const alignmentForStation = buildStationAlignment;
