import { installedConfig, write } from '../storage.js';
import { readAlignment } from '../wire/alignment.js';
import { fingerprint, signer } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';
import { checkRecipient, persistHead } from './inbox.js';

function scopeMatches(head, body) {
  return head.issuer === body.issuer
    && head.audience_kind === body.audience.kind
    && head.audience_id === body.audience.id;
}

function upsertWatermark(db, topic, sequence, digest, alignmentDigest, now) {
  db.prepare(`
    INSERT INTO topic_watermarks(topic, sequence, digest, alignment_digest, aligned_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(topic) DO UPDATE SET sequence = excluded.sequence,
      digest = excluded.digest, alignment_digest = excluded.alignment_digest,
      aligned_at = excluded.aligned_at
  `).run(topic, sequence, digest, alignmentDigest, now);
}

function applyOne(db, config, item, now, alignmentDigest) {
  const envelope = item.envelope;
  const { body } = envelope;
  checkRecipient(envelope, config);
  const digest = fingerprint(envelope);
  requireThat(digest === item.digest, 'alignment_digest_mismatch',
    'Alignment item digest does not match its signed envelope');

  const head = db.prepare('SELECT * FROM heads WHERE topic = ?').get(body.topic);
  let action;
  let frontierSequence;
  let frontierDigest;
  if (head) {
    requireThat(scopeMatches(head, body), 'topic_scope_conflict',
      'Alignment envelope changes the pinned topic issuer or audience');
    if (body.sequence < head.sequence) {
      // The device already holds a newer frontier than this snapshot: never
      // downgrade the current display with older alignment material.
      action = 'kept_newer';
      frontierSequence = head.sequence;
      frontierDigest = head.digest;
    } else if (body.sequence === head.sequence) {
      requireThat(head.digest === digest, 'sequence_conflict',
        'Alignment sequence is bound to a different envelope');
      action = 'unchanged';
      frontierSequence = head.sequence;
      frontierDigest = head.digest;
    } else {
      requireThat(body.issuedAt >= head.issued_at, 'inconsistent_order',
        'Alignment issue time conflicts with the known sequence order');
      action = 'advanced';
      frontierSequence = body.sequence;
      frontierDigest = digest;
      persistHead(db, body, digest);
    }
  } else {
    action = 'restored';
    frontierSequence = body.sequence;
    frontierDigest = digest;
    persistHead(db, body, digest);
  }

  upsertWatermark(db, body.topic, frontierSequence, frontierDigest, alignmentDigest, now);
  return {
    topic: body.topic,
    alignmentSequence: body.sequence,
    sequence: frontierSequence,
    digest: frontierDigest,
    action,
    disposition: body.action === 'clear' ? 'cleared' : 'notice'
  };
}

export function applyAlignment(db, input, privateKey, now) {
  utc(now, 'now');
  const alignment = readAlignment(input);
  const config = installedConfig(db);
  requireThat(alignment.station === config.station.id
    && alignment.segment === config.station.segment,
  'wrong_recipient', 'Alignment is for a different station or segment');
  signer(privateKey, config.station.publicKey);
  const alignmentDigest = fingerprint(alignment);

  return write(db, () => {
    const previous = db.prepare('SELECT result FROM alignment_checkpoints WHERE digest = ?')
      .get(alignmentDigest);
    if (previous) {
      return { ...JSON.parse(previous.result), replayed: true };
    }
    advanceClock(db, now);
    const items = alignment.items.map(item => applyOne(db, config, item, now, alignmentDigest));
    const result = {
      station: config.station.id,
      alignmentDigest,
      appliedAt: now,
      runId: alignment.runId ?? null,
      cutoff: alignment.cutoff ?? null,
      items
    };
    db.prepare('INSERT INTO alignment_checkpoints VALUES (?, ?, ?, ?, ?)').run(
      alignmentDigest, config.station.id, now, JSON.stringify(alignment), JSON.stringify(result)
    );
    return { ...result, replayed: false };
  });
}

export const alignPanel = applyAlignment;
export const applyPanelAlignment = applyAlignment;

export function listPanelAlignments(db) {
  installedConfig(db);
  const rows = db.prepare(`
    SELECT digest, applied_at AS appliedAt, document, result
    FROM alignment_checkpoints ORDER BY rowid
  `).all();
  return {
    alignments: rows.map(row => {
      const result = JSON.parse(row.result);
      return {
        alignmentDigest: row.digest,
        appliedAt: row.appliedAt,
        runId: result.runId ?? null,
        cutoff: result.cutoff ?? null,
        topics: result.items.map(item => ({
          topic: item.topic,
          sequence: item.sequence,
          action: item.action,
          disposition: item.disposition
        }))
      };
    })
  };
}
