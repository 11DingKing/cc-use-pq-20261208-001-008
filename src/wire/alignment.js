import { count, digestText, id, record, requireThat, utc } from './values.js';
import { readEnvelope } from './messages.js';

export const ALIGNMENT_VERSION = 1;

function readAlignmentItem(value) {
  record(value, ['topic', 'sequence', 'digest', 'envelope'], 'alignment item',
    ['action', 'archived', 'archivedAt', 'runId']);
  id(value.topic, 'alignment item.topic');
  count(value.sequence, 'alignment item.sequence', 1);
  digestText(value.digest, 'alignment item.digest');
  if (value.action !== undefined) {
    requireThat(['show', 'clear'].includes(value.action), 'invalid_input', 'alignment item.action');
  }
  if (value.archived !== undefined) {
    requireThat(typeof value.archived === 'boolean', 'invalid_input', 'alignment item.archived');
  }
  if (value.archivedAt !== undefined && value.archivedAt !== null) {
    utc(value.archivedAt, 'alignment item.archivedAt');
  }
  const envelope = readEnvelope(value.envelope);
  requireThat(envelope.body.topic === value.topic,
    'invalid_input', 'Alignment item topic does not match its envelope');
  requireThat(envelope.body.sequence === value.sequence,
    'invalid_input', 'Alignment item sequence does not match its envelope');
  return value;
}

export function readAlignment(value) {
  record(value, ['version', 'station', 'segment', 'generatedAt', 'items'], 'station alignment',
    ['runId', 'cutoff']);
  count(value.version, 'alignment.version', ALIGNMENT_VERSION, ALIGNMENT_VERSION);
  id(value.station, 'alignment.station');
  id(value.segment, 'alignment.segment');
  utc(value.generatedAt, 'alignment.generatedAt');
  if (value.runId !== undefined && value.runId !== null) {
    requireThat(typeof value.runId === 'string' && value.runId.length <= 64,
      'invalid_input', 'alignment.runId must be a short string');
  }
  if (value.cutoff !== undefined && value.cutoff !== null) {
    utc(value.cutoff, 'alignment.cutoff');
  }
  requireThat(Array.isArray(value.items) && value.items.length <= 256,
    'invalid_input', 'Alignment must contain at most 256 items');
  const topics = new Set();
  for (const item of value.items) {
    readAlignmentItem(item);
    requireThat(!topics.has(item.topic), 'invalid_input', `Alignment repeats topic ${item.topic}`);
    topics.add(item.topic);
  }
  return value;
}
