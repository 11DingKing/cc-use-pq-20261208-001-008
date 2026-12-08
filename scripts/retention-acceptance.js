import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 第008题留存清理与接续办理的公开 CLI 演练：
// 连续两次留存操作，屏在第一次清理后经对齐恢复、第二次清理前后再次断开，
// 重连后用对齐包接续；搬运点晚到的旧包不改变当前显示。
const root = mkdtempSync(join(tmpdir(), 'corridor-retention-'));
const cliPath = new URL('../src/cli.js', import.meta.url);

const ts = (day, hour, minute = 0) =>
  `2026-12-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const expiry = (day, hour, minute = 0) => ts(day + 7, hour, minute);

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cliPath.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status}):\n${result.stderr}\n${result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

let fileSequence = 0;
function file(name, content) {
  const path = join(root, `${String(++fileSequence).padStart(2, '0')}-${name}.json`);
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

function dispatch(name, value) {
  return file(name, value);
}

try {
  const alpha = identity('alpha');
  const beta = identity('beta');
  const gamma = identity('gamma');
  const desk = identity('road-desk');
  const other = identity('other-desk');

  const controlDb = join(root, 'control.sqlite');
  const alphaDb = join(root, 'alpha.sqlite');
  const directoryPath = file('directory', {
    segments: [
      { id: 'hill', stations: [{ id: 'alpha', publicKey: alpha.publicKey }, { id: 'beta', publicKey: beta.publicKey }] },
      { id: 'town', stations: [{ id: 'gamma', publicKey: gamma.publicKey }] }
    ],
    issuers: [
      { id: 'road-desk', publicKey: desk.publicKey, segments: ['hill'] },
      { id: 'other-desk', publicKey: other.publicKey, segments: ['hill', 'town'] }
    ]
  });
  run('control-init', '--db', controlDb, '--input', directoryPath);
  const profile = run('panel-profile', '--db', controlDb, '--station', 'alpha');
  run('panel-init', '--db', alphaDb, '--input', file('alpha-profile', profile));

  function publish(name, value, key = desk.secret, now = value.issuedAt) {
    return run('notice-publish', '--db', controlDb, '--key', key, '--now', now,
      '--input', dispatch(name, value));
  }
  function pending(station, now) {
    return run('station-pending', '--db', controlDb, '--station', station, '--now', now);
  }
  function panelPage(page, now) {
    return run('panel-page', '--db', alphaDb, '--key', alpha.secret, '--now', now,
      '--input', file('page', page));
  }
  function panelReceive(envelope, now) {
    return run('panel-receive', '--db', alphaDb, '--key', alpha.secret, '--now', now,
      '--input', file('envelope', envelope));
  }
  function importReceipt(receipt, now) {
    return run('receipt-import', '--db', controlDb, '--now', now, '--input', file('receipt', receipt));
  }
  function importBatch(batch, now) {
    return run('receipts-import', '--db', controlDb, '--now', now, '--input', file('batch', batch));
  }
  function align(now) {
    const alignment = run('station-alignment', '--db', controlDb, '--station', 'alpha', '--now', now);
    const applied = run('panel-align', '--db', alphaDb, '--key', alpha.secret, '--now', now,
      '--input', file('alignment', alignment));
    return { alignment, applied };
  }
  function display(now) {
    return run('panel-display', '--db', alphaDb, '--now', now);
  }

  // --- 早期：alpha 在清屏前应用旧改道与滨河公告，原始收据回传。 ---
  publish('ridge-1', {
    requestId: 'ridge-1', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'ridge-detour',
    issuedAt: ts(8, 9, 0), expiresAt: expiry(8, 9, 0), action: 'show',
    notice: { heading: '北门施工', message: '请经村口步道绕行。', severity: 'caution' }
  });
  publish('river-1', {
    requestId: 'river-1', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'riverside-walk',
    issuedAt: ts(8, 9, 2), expiresAt: expiry(8, 9, 2), action: 'show',
    notice: { heading: '滨河步道', message: '步道持续开放。', severity: 'information' }
  });
  publish('ridge-2', {
    requestId: 'ridge-2', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'ridge-detour',
    issuedAt: ts(8, 9, 5), expiresAt: expiry(8, 9, 5), action: 'show',
    notice: { heading: '北门关闭', message: '请按村口指引绕行。', severity: 'closure' }
  });
  const earlyPage = pending('alpha', ts(8, 9, 8));
  const earlyPagePath = file('alpha-early-page', earlyPage);
  const envelopeOf = (page, topic, sequence) =>
    page.items.find(item => item.envelope.body.topic === topic
      && item.envelope.body.sequence === sequence).envelope;
  const ridge1Receipt = panelReceive(envelopeOf(earlyPage, 'ridge-detour', 1), ts(8, 9, 9)).receipt;
  const riverReceipt = panelReceive(envelopeOf(earlyPage, 'riverside-walk', 1), ts(8, 9, 9)).receipt;
  importReceipt(ridge1Receipt, ts(8, 9, 11));
  importReceipt(riverReceipt, ts(8, 9, 11));

  publish('ridge-clear', {
    requestId: 'ridge-clear', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'ridge-detour',
    issuedAt: ts(8, 9, 10), expiresAt: expiry(8, 9, 10), action: 'clear', notice: null
  });
  pending('beta', ts(8, 9, 12)); // 长期离线屏的整页停在搬运点
  publish('town-gate', {
    requestId: 'town-gate', issuer: 'other-desk',
    audience: { kind: 'station', id: 'gamma' }, topic: 'town-notice',
    issuedAt: ts(8, 9, 15), expiresAt: expiry(8, 9, 15), action: 'show',
    notice: { heading: '镇上公告', message: '镇口检查。', severity: 'information' }
  }, other.secret, ts(8, 9, 15));

  // --- 第一次留存。 ---
  const run1 = run('retention-run', '--db', controlDb, '--now', ts(10, 12),
    '--before', ts(8, 9, 20), '--segment', 'hill');
  if (run1.archived !== 8) {
    throw new Error(`run1 expected 8 archived, got ${run1.archived}`);
  }

  // --- 屏第一次清理后恢复：对齐接续，不重领历史。 ---
  align(ts(10, 12, 6));
  const firstLate = panelPage(readJsonFile(earlyPagePath), ts(10, 12, 9));
  if (firstLate.rejected.length !== 0) {
    throw new Error(`late page rejected items: ${JSON.stringify(firstLate.rejected)}`);
  }
  importBatch(firstLate.receipts, ts(10, 12, 11));
  const displayAfterFirst = display(ts(10, 12, 10));
  const stateOf = (view, topic) => view.topics.find(item => item.topic === topic)?.state;
  if (stateOf(displayAfterFirst, 'ridge-detour') !== 'cleared') {
    throw new Error('ridge topic must stay cleared after first alignment');
  }

  // --- 屏再次断开期间的新发布与待确认材料。 ---
  publish('winter-1', {
    requestId: 'winter-1', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'winter-service',
    issuedAt: ts(11, 9), expiresAt: expiry(11, 9), action: 'show',
    notice: { heading: '冬季服务调整', message: '客运站延时服务。', severity: 'information' }
  }, desk.secret, ts(11, 9));
  publish('latest-bulletin', {
    requestId: 'latest-bulletin', issuer: 'road-desk',
    audience: { kind: 'station', id: 'beta' }, topic: 'latest-bulletin',
    issuedAt: ts(11, 18), expiresAt: expiry(11, 18), action: 'show',
    notice: { heading: '晚间通告', message: 'beta 站专属。', severity: 'information' }
  }, desk.secret, ts(11, 18));
  pending('beta', ts(11, 18, 5));

  // --- 第二次留存。 ---
  const run2 = run('retention-run', '--db', controlDb, '--now', ts(12, 0),
    '--before', ts(11, 12), '--segment', 'hill');
  if (run2.archived !== 2) {
    throw new Error(`run2 expected 2 archived, got ${run2.archived}`);
  }

  // --- 屏重连：第二次对齐补上冬季公告，清屏主题继续停显。 ---
  align(ts(12, 10, 3));
  const secondLate = panelPage(readJsonFile(earlyPagePath), ts(12, 10, 5));
  if (secondLate.rejected.length !== 0) {
    throw new Error(`second late page rejected items: ${JSON.stringify(secondLate.rejected)}`);
  }
  const displayAfterSecond = display(ts(12, 10, 4));

  // --- 清理后的新发布照常办理。 ---
  publish('spring-1', {
    requestId: 'spring-1', issuer: 'road-desk',
    audience: { kind: 'segment', id: 'hill' }, topic: 'spring-check',
    issuedAt: ts(12, 11), expiresAt: expiry(12, 11), action: 'show',
    notice: { heading: '春季巡检', message: '廊道例行检查。', severity: 'information' }
  }, desk.secret, ts(12, 11));
  const springPage = pending('alpha', ts(12, 11, 5));
  if (springPage.items.length !== 1 || springPage.items[0].envelope.body.topic !== 'spring-check') {
    throw new Error('post-retention publish must be pending for alpha');
  }
  const spring = panelPage(springPage, ts(12, 11, 6));
  importBatch(spring.receipts, ts(12, 11, 8));

  const review = run('retention-review', '--db', controlDb, '--now', ts(12, 11, 10));
  const finalDisplay = display(ts(12, 11, 10));
  const report = {
    run1: { archived: run1.archived, withReceipt: run1.withReceipt },
    run2: { archived: run2.archived },
    lateRejected: [firstLate.rejected.length, secondLate.rejected.length],
    finalDisplay: {
      ridge: stateOf(finalDisplay, 'ridge-detour'),
      river: stateOf(finalDisplay, 'riverside-walk'),
      winter: stateOf(finalDisplay, 'winter-service'),
      spring: stateOf(finalDisplay, 'spring-check')
    },
    reviewSummary: review.summary
  };
  process.stdout.write(JSON.stringify(report) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.code ?? 'acceptance_failed', message: error.message }) + '\n');
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
