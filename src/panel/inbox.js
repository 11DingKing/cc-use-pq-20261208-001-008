import { write, installedConfig } from '../storage.js';
import { assertReceivingWindow, readEnvelope, WIRE_VERSION } from '../wire/messages.js';
import { fingerprint, signBody, signer, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';

export function checkRecipient(envelope, config) {
  const { body } = envelope;
  requireThat(body.station === config.station.id && body.segment === config.station.segment,
    'wrong_recipient', 'Envelope is addressed to a different station or segment');
  const issuer = config.issuers.find(item => item.id === body.issuer);
  requireThat(issuer, 'untrusted_issuer', 'The panel has no pinned key for the issuer');
  verifySigned('notice', envelope, issuer.publicKey);
}

function resolveHead(db, body, digest) {
  const head = db.prepare('SELECT * FROM heads WHERE topic = ?').get(body.topic);
  if (head) {
    requireThat(head.issuer === body.issuer && head.audience_kind === body.audience.kind
      && head.audience_id === body.audience.id,
    'topic_scope_conflict', 'Envelope changes the pinned topic issuer or audience');
    if (body.sequence === head.sequence) {
      requireThat(head.digest === digest, 'sequence_conflict',
        'This sequence is bound to a different envelope');
      // The same envelope is already the persisted frontier (for example it was
      // introduced by a retention alignment before its transport copy arrived).
      return { outcome: 'applied', headSequence: body.sequence, headDigest: digest };
    }
    requireThat(body.sequence > head.sequence ? body.issuedAt >= head.issued_at : body.issuedAt <= head.issued_at,
      'inconsistent_order', 'The envelope issue time conflicts with the known sequence order');
  }
  if (head && body.sequence < head.sequence) {
    return { outcome: 'superseded', headSequence: head.sequence, headDigest: head.digest };
  }
  return { outcome: 'applied', headSequence: body.sequence, headDigest: digest };
}

export function persistHead(db, body, digest) {
  db.prepare(`
    INSERT INTO heads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(topic) DO UPDATE SET digest = excluded.digest,
      sequence = excluded.sequence, issued_at = excluded.issued_at,
      expires_at = excluded.expires_at, action = excluded.action, notice = excluded.notice
  `).run(body.topic, digest, body.sequence, body.issuer, body.audience.kind, body.audience.id,
    body.issuedAt, body.expiresAt, body.action, body.notice && JSON.stringify(body.notice));
}

export function receiveEnvelope(db, input, privateKey, now) {
  utc(now, 'now');
  const envelope = readEnvelope(input);
  const { body } = envelope;
  const config = installedConfig(db);
  checkRecipient(envelope, config);
  const key = signer(privateKey, config.station.publicKey);
  const digest = fingerprint(envelope);
  return write(db, () => {
    const replay = db.prepare('SELECT receipt FROM observations WHERE envelope_digest = ?').get(digest);
    if (replay) {
      return { receipt: JSON.parse(replay.receipt), replayed: true };
    }
    const conflicting = db.prepare('SELECT envelope_digest FROM observations WHERE topic = ? AND sequence = ?')
      .get(body.topic, body.sequence);
    requireThat(!conflicting, 'sequence_conflict', 'This sequence is bound to different content');
    advanceClock(db, now);
    assertReceivingWindow(body, now);
    let decision = resolveHead(db, body, digest);
    const watermark = db.prepare('SELECT sequence, digest FROM topic_watermarks WHERE topic = ?')
      .get(body.topic);
    if (decision.outcome === 'applied' && watermark && body.sequence < watermark.sequence) {
      // A retention alignment already established a newer frontier. Material
      // still sitting at a transport point must never revive a withdrawn topic.
      decision = { outcome: 'superseded', headSequence: watermark.sequence, headDigest: watermark.digest };
    }
    const receipt = signBody('receipt', {
      version: WIRE_VERSION,
      station: body.station,
      topic: body.topic,
      sequence: body.sequence,
      envelopeDigest: digest,
      observedAt: now,
      ...decision
    }, key);
    db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?)').run(
      digest, body.topic, body.sequence, now, JSON.stringify(envelope), JSON.stringify(receipt)
    );
    if (decision.outcome === 'applied') {
      persistHead(db, body, digest);
    }
    return { receipt, replayed: false };
  });
}

