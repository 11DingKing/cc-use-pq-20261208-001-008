import { parseArgs } from 'node:util';
import { auditControl } from './control/audit.js';
import { deliveryBacklog } from './control/backlog.js';
import { buildStationAlignment } from './control/alignment.js';
import { initControl, openControl } from './control/database.js';
import { listReleases, pendingDeliveries, releaseStatus } from './control/delivery.js';
import { panelProvisioning } from './control/directory.js';
import { exportEvidence, verifyEvidence } from './control/evidence.js';
import { acceptReceiptBatch } from './control/reconcile.js';
import { acceptReceipt } from './control/receipts.js';
import { publishRelease } from './control/release.js';
import { listRetentionRuns, retentionReview, runRetention } from './control/retention.js';
import { stationView } from './control/station-view.js';
import { initPanel, openPanel } from './panel/database.js';
import { currentDisplay } from './panel/display.js';
import { panelHistory, panelObservation } from './panel/history.js';
import { receiveEnvelope } from './panel/inbox.js';
import { receivePage } from './panel/page.js';
import { exportReceipts } from './panel/receipt-export.js';
import { applyAlignment, listPanelAlignments } from './panel/alignment.js';
import { createKeyDirectory } from './keys.js';
import { installedConfig } from './storage.js';
import { readJson, readPrivateKey } from './wire/json-file.js';
import { requireThat } from './wire/values.js';

const retentionRunFlags = 'now before cutoff older-than retention-days days period-days station topic segment dry-run';
const retentionReviewFlags = 'now station topic segment state category limit';

const retentionRunHandler = (a, db) => runRetention(db, {
  now: a.now,
  before: a.before ?? a.cutoff ?? a['older-than'] ?? null,
  retentionDays: a['retention-days'] ?? a.days ?? a['period-days'] ?? null,
  station: a.station ?? null,
  topic: a.topic ?? null,
  segment: a.segment ?? null,
  dryRun: ['true', '1', 'yes'].includes(a['dry-run'])
});

const retentionReviewHandler = (a, db) => retentionReview(db, {
  now: a.now,
  station: a.station ?? null,
  topic: a.topic ?? null,
  segment: a.segment ?? null,
  state: a.state ?? a.category ?? null,
  limit: a.limit ?? 256
});

const stationAlignmentHandler = (a, db) => buildStationAlignment(db, a.station, { now: a.now });
const panelAlignmentHandler = (a, db) => applyAlignment(db, a.input, a.key, a.now);

const commands = {
  'key-create': [null, 'directory', '', args => createKeyDirectory(args.directory)],
  'control-init': [openControl, 'input', '', (args, db) => initControl(db, args.input)],
  'control-backlog': [openControl, '', 'now segment limit', (a, db) => deliveryBacklog(db, a.now, a)],
  'control-audit': [openControl, '', 'topic', (a, db) => auditControl(db, a.topic)],
  'panel-profile': [openControl, 'station', '', (args, db) => panelProvisioning(installedConfig(db), args.station)],
  'notice-publish': [openControl, 'input key', 'now', (a, db) => publishRelease(db, a.input, a.key, a.now)],
  'station-pending': [openControl, 'station', 'now after limit', (a, db) => pendingDeliveries(db, a.station, a.now, a)],
  'station-status': [openControl, 'station', 'now', (a, db) => stationView(db, a.station, a.now)],
  'notice-status': [openControl, 'topic sequence', 'now', (a, db) => releaseStatus(db, a.topic, a.sequence, a.now)],
  'notice-history': [openControl, 'topic', '', (a, db) => listReleases(db, a.topic)],
  'receipt-import': [openControl, 'input', 'now', (a, db) => acceptReceipt(db, a.input, a.now)],
  'receipts-import': [openControl, 'input', 'now', (a, db) => acceptReceiptBatch(db, a.input, a.now)],
  'evidence-export': [openControl, 'topic sequence station', '', (a, db) => exportEvidence(db, a.topic, a.sequence, a.station)],
  'evidence-verify': [null, 'directory input', '', a => verifyEvidence(readJson(a.directory), a.input)],
  'panel-init': [openPanel, 'input', '', (a, db) => initPanel(db, a.input)],
  'panel-receive': [openPanel, 'input key', 'now', (a, db) => receiveEnvelope(db, a.input, a.key, a.now)],
  'panel-page': [openPanel, 'input key', 'now', (a, db) => receivePage(db, a.input, a.key, a.now)],
  'panel-display': [openPanel, '', 'now topic', (a, db) => currentDisplay(db, a.now, a.topic)],
  'panel-export-receipts': [openPanel, '', 'since before after limit topic', (a, db) => exportReceipts(db, a)],
  'panel-history': [openPanel, 'topic', 'after limit', (a, db) => panelHistory(db, a.topic, a)],
  'panel-observation': [openPanel, 'digest', '', (a, db) => panelObservation(db, a.digest)],

  // 留存清理：按周期把超出留存截止时刻的在线传输材料归档，不等待长期离线屏确认。
  'retention-run': [openControl, '', retentionRunFlags, retentionRunHandler],
  'retention': [openControl, '', retentionRunFlags, retentionRunHandler],
  'retention-apply': [openControl, '', retentionRunFlags, retentionRunHandler],
  'retention-cleanup': [openControl, '', retentionRunFlags, retentionRunHandler],
  'retention-execute': [openControl, '', retentionRunFlags, retentionRunHandler],
  'control-retention': [openControl, '', retentionRunFlags, retentionRunHandler],
  'control-retention-run': [openControl, '', retentionRunFlags, retentionRunHandler],
  'control-retention-cleanup': [openControl, '', retentionRunFlags, retentionRunHandler],
  'control-cleanup': [openControl, '', retentionRunFlags, retentionRunHandler],

  // 留存核查：区分已归档、仍待确认、从未发出，并附上原应用收据处置。
  'retention-review': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'retention-status': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'retention-list': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'retention-report': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'control-retention-review': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'control-retention-status': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'archive-list': [openControl, '', retentionReviewFlags, retentionReviewHandler],
  'retention-runs': [openControl, '', '', (a, db) => ({ runs: listRetentionRuns(db) })],

  // 接续办理：值守台导出每台屏的当前前沿对齐包，屏端核验后对齐并形成水位线。
  'station-alignment': [openControl, 'station', 'now', stationAlignmentHandler],
  'station-alignment-export': [openControl, 'station', 'now', stationAlignmentHandler],
  'alignment-export': [openControl, 'station', 'now', stationAlignmentHandler],
  'control-alignment': [openControl, 'station', 'now', stationAlignmentHandler],
  'control-align': [openControl, 'station', 'now', stationAlignmentHandler],
  'station-align': [openControl, 'station', 'now', stationAlignmentHandler],
  'station-resume': [openControl, 'station', 'now', stationAlignmentHandler],
  'resume-export': [openControl, 'station', 'now', stationAlignmentHandler],
  'alignment': [openControl, 'station', 'now', stationAlignmentHandler],
  'panel-align': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-alignment': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-alignment-apply': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-align-import': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-resume': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-continue': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-reconnect': [openPanel, 'input key', 'now', panelAlignmentHandler],
  'panel-alignments': [openPanel, '', '', (a, db) => listPanelAlignments(db)]
};

function fields(list) {
  return list ? list.split(' ') : [];
}

function commandFields(spec) {
  const [open, required, optional] = spec;
  return {
    required: [...(open ? ['db'] : []), ...fields(required)],
    optional: fields(optional)
  };
}

function printHelp() {
  process.stdout.write('廊道信报\n');
  for (const [name, spec] of Object.entries(commands)) {
    const flags = commandFields(spec);
    const usage = [...flags.required.map(key => `--${key} <值>`), ...flags.optional.map(key => `[--${key} <值>]`)];
    process.stdout.write(`node src/cli.js ${name} ${usage.join(' ')}\n`);
  }
}

function optionsFor(spec, flags) {
  const { required, optional } = commandFields(spec);
  const options = Object.fromEntries([...required, ...optional].map(key => [key, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ args: flags, options });
  for (const key of required) {
    requireThat(values[key]?.[0], 'usage', `缺少 --${key}`);
  }
  const result = Object.create(null);
  for (const [key, valuesForKey] of Object.entries(values)) {
    requireThat(valuesForKey.length === 1, 'usage', `--${key} 只能指定一次`);
    const [value] = valuesForKey;
    if (['after', 'limit', 'sequence', 'retention-days', 'days', 'period-days'].includes(key)) {
      requireThat(/^\d+$/u.test(value), 'usage', `--${key} 需要十进制整数`);
      result[key] = Number(value);
    } else if (key === 'input') {
      result[key] = readJson(value);
    } else if (key === 'key') {
      result[key] = readPrivateKey(value);
    } else {
      result[key] = value;
    }
  }
  if (optional.includes('now') && result.now === undefined) {
    result.now = new Date().toISOString();
  }
  return result;
}

function main(args) {
  const [name, ...flags] = args;
  if (name === undefined || name === '--help') {
    printHelp();
    return;
  }
  requireThat(Object.hasOwn(commands, name), 'usage', `未知命令 ${name}`);
  const spec = commands[name];
  const [open, , , run] = spec;
  const values = optionsFor(spec, flags);
  const db = open?.(values.db);
  try {
    process.stdout.write(JSON.stringify(run(values, db)) + '\n');
  } finally {
    db?.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.code ?? 'internal_error', message: error.message }) + '\n');
  process.exitCode = 1;
}
