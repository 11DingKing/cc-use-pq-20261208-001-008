import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditControl } from '../src/control/audit.js';
import { buildStationAlignment } from '../src/control/alignment.js';
import { panelProvisioning } from '../src/control/directory.js';
import { pendingDeliveries } from '../src/control/delivery.js';
import { exportEvidence, verifyEvidence } from '../src/control/evidence.js';
import { acceptReceipt } from '../src/control/receipts.js';
import { listRetentionRuns, retentionReview, runRetention } from '../src/control/retention.js';
import { applyAlignment } from '../src/panel/alignment.js';
import { currentDisplay } from '../src/panel/display.js';
import { initPanel, openPanel } from '../src/panel/database.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { receivePage } from '../src/panel/page.js';
import { code, emit, setup } from './support.js';

const D = day => `2026-12-${String(day).padStart(2, '0')}`;
const atDay = (day, hour, minute = 0) =>
  `${D(day)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

const longExpiry = (day, hour, minute = 0) => atDay(day + 7, hour, minute);

function publishTopic(ctx, overrides, now) {
  return emit(ctx, {
    requestId: `req-${overrides.topic}-${overrides.sequence ?? 'x'}-${Math.random().toString(36).slice(2, 8)}`,
    issuer: 'desk',
    audience: { kind: 'segment', id: 'hill' },
    ...overrides
  }, now);
}

function byTopicSequence(page, topic, sequence) {
  return page.items.find(item => item.envelope.body.topic === topic
    && item.envelope.body.sequence === sequence);
}

test('留存操作按截止时刻归档在线材料，保留原收据快照，重复执行不重复归档', t => {
  const ctx = setup(t);
  const ridge1 = {
    topic: 'ridge-detour', requestId: 'ridge-1',
    issuedAt: atDay(8, 9, 0), expiresAt: longExpiry(8, 9, 0),
    action: 'show', notice: { heading: '北门施工', message: '请经村口步道绕行。', severity: 'caution' }
  };
  const river1 = {
    topic: 'riverside-walk', requestId: 'river-1',
    issuedAt: atDay(8, 9, 2), expiresAt: longExpiry(8, 9, 2),
    action: 'show', notice: { heading: '滨河步道', message: '步道正常开放。', severity: 'information' }
  };
  const ridge2 = {
    topic: 'ridge-detour', requestId: 'ridge-2',
    issuedAt: atDay(8, 9, 5), expiresAt: longExpiry(8, 9, 5),
    action: 'show', notice: { heading: '北门关闭', message: '请按村口指引绕行。', severity: 'closure' }
  };
  const ridgeClear = {
    topic: 'ridge-detour', requestId: 'ridge-clear',
    issuedAt: atDay(8, 9, 10), expiresAt: longExpiry(8, 9, 10),
    action: 'clear', notice: null
  };
  publishTopic(ctx, ridge1, ridge1.issuedAt);
  publishTopic(ctx, river1, river1.issuedAt);
  publishTopic(ctx, ridge2, ridge2.issuedAt);
  publishTopic(ctx, ridgeClear, ridgeClear.issuedAt);
  emit(ctx, {
    requestId: 'town-gate', issuer: 'other', audience: { kind: 'station', id: 'gamma' },
    topic: 'town-notice', issuedAt: atDay(8, 9, 15), expiresAt: longExpiry(8, 9, 15),
    action: 'show', notice: { heading: '镇上公告', message: '镇口检查。', severity: 'information' }
  }, atDay(8, 9, 15));

  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;
  const early = pendingDeliveries(ctx.control, 'alpha', atDay(8, 9, 8));
  const first = byTopicSequence(early, 'ridge-detour', 1).envelope;
  const river = byTopicSequence(early, 'riverside-walk', 1).envelope;
  const firstReceipt = receiveEnvelope(panel, first, key, atDay(8, 9, 9)).receipt;
  const riverReceipt = receiveEnvelope(panel, river, key, atDay(8, 9, 9)).receipt;
  acceptReceipt(ctx.control, firstReceipt, atDay(8, 9, 11));
  acceptReceipt(ctx.control, riverReceipt, atDay(8, 9, 11));
  pendingDeliveries(ctx.control, 'beta', atDay(8, 9, 12));

  const run1 = runRetention(ctx.control, {
    now: atDay(10, 12), before: atDay(8, 9, 20), segment: 'hill'
  });
  assert.equal(run1.runId, 'retention-001');
  assert.equal(run1.archived, 8);
  assert.equal(run1.withReceipt, 2);
  assert.equal(run1.withoutReceipt, 6);
  assert.equal(ctx.control.prepare('SELECT count(*) AS c FROM delivery_archive').get().c, 8);
  assert.equal(ctx.control.prepare('SELECT count(*) AS c FROM retention_runs').get().c, 1);

  // 已归档材料不再进入在线领取队列。
  assert.deepEqual(pendingDeliveries(ctx.control, 'alpha', atDay(10, 12)).items, []);
  assert.deepEqual(pendingDeliveries(ctx.control, 'beta', atDay(10, 12)).items, []);

  // 同一截止时刻再跑一次：没有新的可归档材料，运行记录仍留存。
  const runAgain = runRetention(ctx.control, {
    now: atDay(10, 13), before: atDay(8, 9, 20), segment: 'hill'
  });
  assert.equal(runAgain.archived, 0);
  assert.deepEqual(listRetentionRuns(ctx.control).map(run => run.runId), ['retention-001', 'retention-002']);

  const review = retentionReview(ctx.control, { now: atDay(10, 12, 30) });
  assert.deepEqual(review.summary, { archived: 8, confirmed: 0, pending: 0, never_sent: 1 });
  const archivedAlphaFirst = review.materials
    .filter(item => item.state === 'archived' && item.station === 'alpha'
      && item.topic === 'ridge-detour' && item.sequence === 1)[0];
  assert.equal(archivedAlphaFirst.receipt.outcome, 'applied');
  assert.equal(archivedAlphaFirst.runId, 'retention-001');
  const neverSent = review.materials.filter(item => item.state === 'never_sent');
  assert.deepEqual(neverSent.map(item => item.station + ':' + item.topic), ['gamma:town-notice']);

  // 原始应用收据仍可离线核验，历史举证不随清理丢失。
  const evidence = exportEvidence(ctx.control, 'ridge-detour', 1, 'alpha');
  assert.equal(verifyEvidence(ctx.directory, evidence).state, 'applied');
  const audit = auditControl(ctx.control);
  assert.equal(audit.ok, true, JSON.stringify(audit.issues));
  assert.equal(audit.issues.length, 0);
  assert.equal(audit.deliveries, 9);
});

test('核查视图区分已归档、仍待确认、从未发出，dry-run 不写留存记录', t => {
  const ctx = setup(t);
  emit(ctx, {
    requestId: 'seg-notice', topic: 'crossing', issuedAt: atDay(8, 9),
    expiresAt: longExpiry(8, 9), action: 'show',
    notice: { heading: '路口', message: '注意。', severity: 'information' }
  }, atDay(8, 9));

  // alpha 从未领取：从未发出；beta 领取过搬运页但无收据：仍待确认。
  pendingDeliveries(ctx.control, 'beta', atDay(8, 9, 5));
  const before = retentionReview(ctx.control, { now: atDay(8, 9, 6) });
  assert.deepEqual(before.summary, { archived: 0, confirmed: 0, pending: 1, never_sent: 1 });
  assert.deepEqual(before.materials.map(item => [item.station, item.state]).sort(),
    [['alpha', 'never_sent'], ['beta', 'pending']]);

  const planned = runRetention(ctx.control, {
    now: atDay(8, 10), before: atDay(8, 9, 30), dryRun: true
  });
  assert.equal(planned.dryRun, true);
  assert.equal(planned.candidates, 2);
  assert.equal(ctx.control.prepare('SELECT count(*) AS c FROM retention_runs').get().c, 0);
  assert.equal(retentionReview(ctx.control, { now: atDay(8, 10) }).summary.archived, 0);

  const applied = runRetention(ctx.control, { now: atDay(8, 10), before: atDay(8, 9, 30) });
  assert.equal(applied.archived, 2);
  const after = retentionReview(ctx.control, { now: atDay(8, 10) });
  assert.deepEqual(after.summary, { archived: 2, confirmed: 0, pending: 0, never_sent: 0 });
  assert.equal(retentionReview(ctx.control, { state: 'archived' }).materials.length, 2);
  assert.throws(() => retentionReview(ctx.control, { state: 'unknown' }), code('invalid_input'));
  assert.throws(() => runRetention(ctx.control, { now: atDay(8, 10), retentionDays: 0 }),
    code('invalid_input'));
  assert.throws(() => runRetention(ctx.control, { now: atDay(8, 10), before: atDay(9, 9) }),
    code('cutoff_in_future'));
});

test('连续两次留存之间屏恢复并再次断开，重连对齐接续，晚到旧包不影响当前显示', t => {
  const ctx = setup(t, { durable: true });
  const key = ctx.keys.alpha.privateKey;
  const ridge1 = {
    topic: 'ridge-detour', requestId: 'ridge-1',
    issuedAt: atDay(8, 9, 0), expiresAt: longExpiry(8, 9, 0),
    action: 'show', notice: { heading: '北门施工', message: '请经村口步道绕行。', severity: 'caution' }
  };
  const river1 = {
    topic: 'riverside-walk', requestId: 'river-1',
    issuedAt: atDay(8, 9, 2), expiresAt: longExpiry(8, 9, 2),
    action: 'show', notice: { heading: '滨河步道', message: '步道持续开放。', severity: 'information' }
  };
  const ridge2 = {
    topic: 'ridge-detour', requestId: 'ridge-2',
    issuedAt: atDay(8, 9, 5), expiresAt: longExpiry(8, 9, 5),
    action: 'show', notice: { heading: '北门关闭', message: '请按村口指引绕行。', severity: 'closure' }
  };
  const ridgeClear = {
    topic: 'ridge-detour', requestId: 'ridge-clear',
    issuedAt: atDay(8, 9, 10), expiresAt: longExpiry(8, 9, 10),
    action: 'clear', notice: null
  };
  publishTopic(ctx, ridge1, ridge1.issuedAt);
  publishTopic(ctx, river1, river1.issuedAt);
  publishTopic(ctx, ridge2, ridge2.issuedAt);

  // 屏在清屏前领到并应用了旧改道与仍在有效期的滨河公告，原始收据回传值守台。
  let alpha = ctx.panel('alpha');
  const earlyPage = pendingDeliveries(ctx.control, 'alpha', atDay(8, 9, 8));
  assert.deepEqual(earlyPage.items.map(item => [item.envelope.body.topic, item.envelope.body.sequence]),
    [['ridge-detour', 1], ['riverside-walk', 1], ['ridge-detour', 2]]);
  const staleTransportPage = structuredClone(earlyPage); // 搬运点留存的旧整页
  const ridge1Envelope = byTopicSequence(earlyPage, 'ridge-detour', 1).envelope;
  const riverEnvelope = byTopicSequence(earlyPage, 'riverside-walk', 1).envelope;
  const ridge2Envelope = byTopicSequence(earlyPage, 'ridge-detour', 2).envelope;
  const oldRidgeReceipt = receiveEnvelope(alpha, ridge1Envelope, key, atDay(8, 9, 9)).receipt;
  const riverReceipt = receiveEnvelope(alpha, riverEnvelope, key, atDay(8, 9, 9)).receipt;
  acceptReceipt(ctx.control, oldRidgeReceipt, atDay(8, 9, 11));
  acceptReceipt(ctx.control, riverReceipt, atDay(8, 9, 11));

  // 随后发布清屏；长期离线的 beta 领取整页后再无回音；gamma 有一份从未发出的材料。
  publishTopic(ctx, ridgeClear, ridgeClear.issuedAt);
  const betaBridge = pendingDeliveries(ctx.control, 'beta', atDay(8, 9, 12));
  assert.equal(betaBridge.items.length, 4);
  emit(ctx, {
    requestId: 'town-gate', issuer: 'other', audience: { kind: 'station', id: 'gamma' },
    topic: 'town-notice', issuedAt: atDay(8, 9, 15), expiresAt: longExpiry(8, 9, 15),
    action: 'show', notice: { heading: '镇上公告', message: '镇口检查。', severity: 'information' }
  }, atDay(8, 9, 15));

  // 第一次留存：清理 09:20 之前的片区传输材料。
  const run1 = runRetention(ctx.control, {
    now: atDay(10, 12), before: atDay(8, 9, 20), segment: 'hill'
  });
  assert.equal(run1.archived, 8);

  // 屏第一次清理后重新接入：只取对齐包，不重领历史。
  const alignment1 = buildStationAlignment(ctx.control, 'alpha', { now: atDay(10, 12, 5) });
  assert.equal(alignment1.items.length, 2);
  const alignRidge1 = alignment1.items.find(item => item.topic === 'ridge-detour');
  const alignRiver1 = alignment1.items.find(item => item.topic === 'riverside-walk');
  assert.deepEqual([alignRidge1.sequence, alignRidge1.action, alignRidge1.archived, alignRidge1.runId],
    [3, 'clear', true, 'retention-001']);
  assert.deepEqual([alignRiver1.sequence, alignRiver1.action, alignRiver1.archived], [1, 'show', true]);

  const applied1 = applyAlignment(alpha, alignment1, key, atDay(10, 12, 6));
  assert.equal(applied1.replayed, false);
  const result1 = Object.fromEntries(applied1.items.map(item => [item.topic, item]));
  assert.equal(result1['ridge-detour'].action, 'advanced');
  assert.equal(result1['ridge-detour'].sequence, 3);
  assert.equal(result1['ridge-detour'].disposition, 'cleared');
  assert.equal(result1['riverside-walk'].action, 'unchanged');

  let display1 = currentDisplay(alpha, atDay(10, 12, 7));
  const view1 = Object.fromEntries(display1.topics.map(item => [item.topic, item]));
  assert.equal(view1['ridge-detour'].state, 'cleared');
  assert.equal(view1['ridge-detour'].notice, null);
  assert.equal(view1['riverside-walk'].state, 'visible');
  assert.equal(view1['riverside-walk'].notice.heading, '滨河步道');

  // 同一对齐包重复办理幂等。
  assert.equal(applyAlignment(alpha, alignment1, key, atDay(10, 12, 8)).replayed, true);

  // 搬运点的旧整页晚到：旧 v1 是原收据重放，未应用的 v2 签发 superseded，显示不变。
  const latePage = receivePage(alpha, staleTransportPage, key, atDay(10, 12, 9));
  assert.deepEqual(latePage.rejected, []);
  assert.equal(latePage.receipts.items.length, 3);
  const lateRidge2 = latePage.receipts.items.find(item => item.body.sequence === 2);
  assert.equal(lateRidge2.body.outcome, 'superseded');
  assert.equal(lateRidge2.body.headSequence, 3);
  const lateRidge1 = latePage.receipts.items.find(item => item.body.sequence === 1);
  assert.deepEqual(lateRidge1, oldRidgeReceipt);
  acceptReceipt(ctx.control, lateRidge2, atDay(10, 12, 11));
  const ridge2Evidence = exportEvidence(ctx.control, 'ridge-detour', 2, 'alpha');
  assert.deepEqual([verifyEvidence(ctx.directory, ridge2Evidence).state,
    verifyEvidence(ctx.directory, ridge2Evidence).headSequence], ['superseded', 3]);

  display1 = currentDisplay(alpha, atDay(10, 12, 10));
  assert.deepEqual(display1.topics.map(item => [item.topic, item.state, item.sequence]),
    [['ridge-detour', 'cleared', 3], ['riverside-walk', 'visible', 1]]);

  // 屏再次断开。期间发布新主题，且 beta 产生一份已搬运待确认材料。
  ctx.close(alpha);
  publishTopic(ctx, {
    topic: 'winter-service', requestId: 'winter-1',
    issuedAt: atDay(11, 9), expiresAt: longExpiry(11, 9),
    action: 'show', notice: { heading: '冬季服务调整', message: '客运站延时服务。', severity: 'information' }
  }, atDay(11, 9));
  emit(ctx, {
    requestId: 'latest-bulletin', issuer: 'desk', audience: { kind: 'station', id: 'beta' },
    topic: 'latest-bulletin', issuedAt: atDay(11, 18), expiresAt: longExpiry(11, 18),
    action: 'show', notice: { heading: '晚间通告', message: 'beta 站专属。', severity: 'information' }
  }, atDay(11, 18));
  pendingDeliveries(ctx.control, 'beta', atDay(11, 18, 5));

  // 第二次留存：把第一次之后、C2 之前的新材料也归档。
  const run2 = runRetention(ctx.control, {
    now: atDay(12, 0), before: atDay(11, 12), segment: 'hill'
  });
  assert.equal(run2.runId, 'retention-002');
  assert.equal(run2.archived, 2);
  assert.equal(run2.withoutReceipt, 2);

  const reviewAfterRun2 = retentionReview(ctx.control, { now: atDay(12, 0, 30) });
  assert.deepEqual(reviewAfterRun2.summary,
    { archived: 10, confirmed: 0, pending: 1, never_sent: 1 });
  assert.deepEqual(
    retentionReview(ctx.control, { state: 'pending' }).materials
      .map(item => [item.station, item.topic]),
    [['beta', 'latest-bulletin']]
  );
  assert.deepEqual(
    retentionReview(ctx.control, { state: 'never_sent' }).materials
      .map(item => [item.station, item.topic]),
    [['gamma', 'town-notice']]
  );

  // 屏重连：持久化前沿仍在，第二次对齐补上被清理的冬季公告，已清屏主题保持停显。
  const alpha2 = ctx.panel('alpha');
  const alignment2 = buildStationAlignment(ctx.control, 'alpha', { now: atDay(12, 10, 2) });
  assert.equal(alignment2.items.length, 3);
  const alignWinter = alignment2.items.find(item => item.topic === 'winter-service');
  assert.deepEqual([alignWinter.sequence, alignWinter.archived, alignWinter.runId],
    [1, true, 'retention-002']);
  const applied2 = applyAlignment(alpha2, alignment2, key, atDay(12, 10, 3));
  assert.equal(applied2.replayed, false);
  const result2 = Object.fromEntries(applied2.items.map(item => [item.topic, item]));
  assert.equal(result2['ridge-detour'].action, 'unchanged');
  assert.equal(result2['riverside-walk'].action, 'unchanged');
  assert.equal(result2['winter-service'].action, 'restored');

  const display2 = currentDisplay(alpha2, atDay(12, 10, 4));
  const view2 = Object.fromEntries(display2.topics.map(item => [item.topic, item]));
  assert.equal(view2['ridge-detour'].state, 'cleared');
  assert.equal(view2['ridge-detour'].notice, null);
  assert.equal(view2['riverside-walk'].state, 'visible');
  assert.equal(view2['riverside-walk'].notice.heading, '滨河步道');
  assert.equal(view2['winter-service'].state, 'visible');
  assert.equal(view2['winter-service'].notice.heading, '冬季服务调整');

  // 旧资料再次晚到仍无影响：全部命中已有观察或被水位线判为被取代。
  const again = receivePage(alpha2, staleTransportPage, key, atDay(12, 10, 5));
  assert.deepEqual(again.rejected, []);
  const displayAfterLate = currentDisplay(alpha2, atDay(12, 10, 6));
  assert.deepEqual(displayAfterLate.topics.map(item => [item.topic, item.state, item.sequence]),
    [['ridge-detour', 'cleared', 3], ['riverside-walk', 'visible', 1], ['winter-service', 'visible', 1]]);

  // 清理之后的新发布照常领取、应用、归账。
  publishTopic(ctx, {
    topic: 'spring-check', requestId: 'spring-1',
    issuedAt: atDay(12, 11), expiresAt: longExpiry(12, 11),
    action: 'show', notice: { heading: '春季巡检', message: '廊道例行检查。', severity: 'information' }
  }, atDay(12, 11));
  const springPage = pendingDeliveries(ctx.control, 'alpha', atDay(12, 11, 5));
  assert.deepEqual(springPage.items.map(item => item.envelope.body.topic), ['spring-check']);
  const spring = receivePage(alpha2, springPage, key, atDay(12, 11, 6));
  assert.equal(spring.receipts.items[0].body.outcome, 'applied');
  const imported = acceptReceipt(ctx.control, spring.receipts.items[0], atDay(12, 11, 8));
  assert.equal(imported.state, 'applied');

  const finalReview = retentionReview(ctx.control, { now: atDay(12, 11, 10) });
  assert.deepEqual(finalReview.summary,
    { archived: 10, confirmed: 1, pending: 1, never_sent: 2 });
  const audit = auditControl(ctx.control);
  assert.equal(audit.ok, true, JSON.stringify(audit.issues));
  assert.equal(audit.issues.length, 0);
  assert.equal(audit.deliveries, 14);
  const originalProof = exportEvidence(ctx.control, 'ridge-detour', 1, 'alpha');
  assert.equal(verifyEvidence(ctx.directory, originalProof).state, 'applied');
});

test('公开 CLI 串联留存清理、核查、对齐与屏端接续', t => {
  const script = new URL('../scripts/retention-acceptance.js', import.meta.url);
  const result = spawnSync(process.execPath, [script.pathname], { encoding: 'utf8' });
  assert.equal(result.status, 0, `retention acceptance failed:\n${result.stderr}\n${result.stdout}`);
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(report.run1.archived, 8);
  assert.equal(report.run2.archived, 2);
  assert.equal(report.finalDisplay.ridge, 'cleared');
  assert.equal(report.finalDisplay.river, 'visible');
  assert.equal(report.finalDisplay.winter, 'visible');
  assert.deepEqual(report.reviewSummary, { archived: 10, confirmed: 1, pending: 1, never_sent: 2 });
});

test('现场换屏或本地库丢失后，新屏仅凭对齐包恢复可见公告并保持清屏停显', t => {
  const ctx = setup(t, { durable: true });
  const key = ctx.keys.alpha.privateKey;
  emit(ctx, {
    requestId: 'old-show', topic: 'detour', issuedAt: atDay(8, 9),
    expiresAt: longExpiry(8, 9), action: 'show',
    notice: { heading: '旧改道', message: '应已撤下。', severity: 'caution' }
  }, atDay(8, 9));
  emit(ctx, {
    requestId: 'clear-it', topic: 'detour', issuedAt: atDay(8, 10),
    expiresAt: longExpiry(8, 10), action: 'clear', notice: null
  }, atDay(8, 10));
  emit(ctx, {
    requestId: 'live-notice', topic: 'riverside', issuedAt: atDay(8, 9, 30),
    expiresAt: longExpiry(8, 9, 30), action: 'show',
    notice: { heading: '滨河步道', message: '仍在开放。', severity: 'information' }
  }, atDay(8, 9, 30));
  runRetention(ctx.control, { now: atDay(10, 12), before: atDay(8, 11), segment: 'hill' });

  const alignment = buildStationAlignment(ctx.control, 'alpha', { now: atDay(10, 12, 5) });
  assert.equal(alignment.items.length, 2);

  // 一台全新的屏（替换设备/本地库损坏），只安装同一身份配置，没有任何历史观察。
  const replacement = ctx.track(openPanel(join(ctx.root, 'alpha-replacement.sqlite')));
  initPanel(replacement, panelProvisioning(ctx.directory, 'alpha'));
  const applied = applyAlignment(replacement, alignment, key, atDay(10, 12, 6));
  assert.equal(applied.replayed, false);
  const view = currentDisplay(replacement, atDay(10, 12, 7));
  const byTopic = Object.fromEntries(view.topics.map(item => [item.topic, item]));
  assert.equal(byTopic.detour.state, 'cleared');
  assert.equal(byTopic.detour.notice, null);
  assert.equal(byTopic.detour.sequence, 2);
  assert.equal(byTopic.riverside.state, 'visible');
  assert.equal(byTopic.riverside.notice.heading, '滨河步道');

  // 对齐水位建立后，搬运点残留的旧 show 包不能把已清屏主题拉回显示。
  const oldPage = pendingDeliveries(ctx.control, 'alpha', atDay(10, 12, 8));
  // 旧包已归档，在线队列不再返回；直接构造旧信封晚到场景：从归档取原包。
  const archivedOld = ctx.control.prepare(`
    SELECT envelope FROM delivery_archive WHERE station = 'alpha' AND topic = 'detour' AND sequence = 1
  `).get();
  const oldEnvelope = JSON.parse(archivedOld.envelope);
  const late = receiveEnvelope(replacement, oldEnvelope, key, atDay(10, 12, 9));
  assert.equal(late.receipt.body.outcome, 'superseded');
  assert.equal(late.receipt.body.headSequence, 2);
  const after = currentDisplay(replacement, atDay(10, 12, 10));
  const detourAfter = after.topics.find(item => item.topic === 'detour');
  assert.equal(detourAfter.state, 'cleared');
  assert.equal(detourAfter.notice, null);
  assert.equal(oldPage.items.length, 0);
});
