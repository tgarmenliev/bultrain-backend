'use strict';

/**
 * The daily refresh used to fail into a journal nobody reads, and /health only complained once
 * today already had no trains. These pin when an email goes out about the timetable, and — as
 * important for an inbox — when it does not.
 */

const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const os     = require('node:os');
const path   = require('node:path');
const { spawnSync } = require('node:child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bultrain-timetable-'));
process.env.BULTRAIN_DB              = path.join(DIR, 'test.sqlite');
process.env.GTFS_REFRESH_STATUS_FILE = path.join(DIR, 'refresh.json');
process.env.SELF_CHECK_STATE_FILE    = path.join(DIR, 'state.json');
require('../database/migrate')(process.env.BULTRAIN_DB);

const Database  = require('better-sqlite3');
const email     = require('../services/alerts/email');
const alerts    = require('../services/gtfs/timetableAlerts');
const status    = require('../services/gtfs/refreshStatus');
const selfCheck = require('../services/liveactivity/selfCheck');
const metrics   = require('../services/liveactivity/metrics');

const HOUR = 3600000;
const DAY  = 24 * HOUR;
const NOW  = Date.parse('2026-12-24T12:00:00Z');
const dayOf = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Sofia' });
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

const db = new Database(process.env.BULTRAIN_DB);

/** Trains today and on the next `ahead` days. */
function setCoverage(ahead, now = NOW) {
    db.exec('DELETE FROM trip_date; DELETE FROM trip;');
    db.prepare("INSERT INTO trip (trip_id, train_number, category) VALUES ('T', '1', 'ПВ')").run();
    const ins = db.prepare("INSERT INTO trip_date (trip_id, date) VALUES ('T', ?)");
    for (let i = 0; i <= ahead; i++) ins.run(addDays(dayOf(now), i));
}

let sent = [];
let deliver = true;
const realSend = email.send;

test.beforeEach(() => {
    sent = [];
    deliver = true;
    email.send = async (msg) => { sent.push(msg); return deliver ? { sent: true } : { sent: false, reason: 'smtp down' }; };
    for (const f of [process.env.GTFS_REFRESH_STATUS_FILE, process.env.SELF_CHECK_STATE_FILE]) fs.rmSync(f, { force: true });
    db.exec('DELETE FROM gtfs_import');
    selfCheck.stop();
});
test.after(() => { email.send = realSend; });

const subjects = () => sent.map(m => m.subject);

// ── coverage ────────────────────────────────────────────────────────────────

test('coverage: counts the days after today, up to the first day without trains', () => {
    const rows = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-28'].map(date => ({ date, n: 100 }));
    assert.deepStrictEqual(alerts.coverageFrom(rows, '2026-12-24'), { daysAhead: 2, lastDay: '2026-12-26' });
    assert.deepStrictEqual(alerts.coverageFrom(rows, '2026-12-27'), { daysAhead: 0, lastDay: null });
    assert.deepStrictEqual(alerts.coverageFrom([], '2026-12-24'), { daysAhead: 0, lastDay: null });
});

test('coverage: a handful of long-running trips does not hide that the rest have ended', () => {
    const rows = [];
    for (let i = 0; i < 100; i++) rows.push({ date: addDays('2026-12-24', i), n: i <= 5 ? 600 : 3 });
    assert.strictEqual(alerts.coverageFrom(rows, '2026-12-24').daysAhead, 5);
});

test('coverage: a quieter holiday still counts as covered', () => {
    const rows = [600, 240, 600].map((n, i) => ({ date: addDays('2026-12-24', i), n }));
    assert.strictEqual(alerts.coverageFrom(rows, '2026-12-24').daysAhead, 2);
});

test('exactly 20 more days is fine, 19 is not', async () => {
    status.record({ ok: true }, new Date(NOW));
    setCoverage(20);
    await alerts.check({}, NOW);
    assert.deepStrictEqual(subjects(), []);
    setCoverage(19);
    await alerts.check({}, NOW);
    assert.deepStrictEqual(subjects(), ['[BulTrain] ALERT: разписание има само за още 19 дни']);
});

test('coverage hovering around the limit does not alternate ALERT and OK', async () => {
    const state = {};
    for (const ahead of [19, 20, 19, 21, 20]) {
        status.record({ ok: true }, new Date(NOW));
        setCoverage(ahead);
        await alerts.check(state, NOW);
    }
    assert.strictEqual(sent.length, 1);
    setCoverage(22);
    await alerts.check(state, NOW);
    assert.strictEqual(sent.length, 2);
    assert.match(sent[1].subject, /OK: разписанието отново/);
});

// ── refresh ─────────────────────────────────────────────────────────────────

test('a failed refresh: one email naming the step and the error, then one when it works again', async () => {
    setCoverage(60);
    const state = {};
    status.record({ ok: true }, new Date(NOW - DAY));
    status.record({ ok: false, step: '2/5 download + import feed', error: 'raw import failed: timeout' }, new Date(NOW));
    await alerts.check(state, NOW);
    await alerts.check(state, NOW + HOUR);
    assert.strictEqual(sent.length, 1, 'the same failure is not repeated');
    assert.match(sent[0].subject, /ALERT: обновяването/);
    assert.match(sent[0].lines.join('\n'), /2\/5 download[\s\S]*raw import failed: timeout/);

    status.record({ ok: true }, new Date(NOW + DAY));
    await alerts.check(state, NOW + DAY);
    await alerts.check(state, NOW + DAY + HOUR);
    assert.strictEqual(sent.length, 2);
    assert.match(sent[1].subject, /OK: обновяването/);
});

test('failing again the next day is the same problem; a week later comes a reminder', async () => {
    setCoverage(60);
    const state = {};
    for (let d = 0; d <= 7; d++) {
        status.record({ ok: false, step: 'x' }, new Date(NOW + d * DAY));
        await alerts.check(state, NOW + d * DAY);
        assert.strictEqual(sent.length, d < 7 ? 1 : 2, `day ${d}`);
    }
});

test('a refresh that never runs is noticed too', async () => {
    setCoverage(60);
    status.record({ ok: true }, new Date(NOW));
    await alerts.check({}, NOW + 25 * HOUR);
    assert.strictEqual(sent.length, 0, 'the next run is only just due');
    await alerts.check({}, NOW + 37 * HOUR);
    assert.match(sent[0].lines[0], /над 36 часа/);
});

test('right after the first deploy, before any refresh has reported, the last import speaks for it', async () => {
    setCoverage(60);
    const ins = db.prepare("INSERT INTO gtfs_import (file_id, filename, imported_at, status) VALUES ('f', 'f.zip', ?, 'ok')");
    ins.run(new Date(NOW - 5 * DAY).toISOString());
    await alerts.check({}, NOW);
    assert.strictEqual(sent.length, 1);
    ins.run(new Date(NOW - 2 * HOUR).toISOString());
    await alerts.check({}, NOW);
    assert.strictEqual(sent.length, 1);
});

test('an email that could not be sent is tried again on the next check', async () => {
    setCoverage(60);
    status.record({ ok: false, step: 'x' }, new Date(NOW));
    const state = {};
    deliver = false;
    assert.strictEqual(await alerts.check(state, NOW), false);
    deliver = true;
    assert.strictEqual(await alerts.check(state, NOW), true);
    await alerts.check(state, NOW);
    assert.strictEqual(sent.length, 2);
});

// ── inside the self-check ───────────────────────────────────────────────────

test('self-check: a restart does not repeat the email, and the weekly clock is kept', async () => {
    const lastReportAt = new Date().toISOString();
    fs.writeFileSync(process.env.SELF_CHECK_STATE_FILE, JSON.stringify({ lastReportAt }));
    setCoverage(5, Date.now());
    status.record({ ok: true });
    await selfCheck.checkTimetable();
    selfCheck.stop();                       // forgets everything held in memory
    await selfCheck.checkTimetable();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(process.env.SELF_CHECK_STATE_FILE, 'utf8')).lastReportAt, lastReportAt);
});

test('weekly report: shows the timetable, does not call it fine when it is not, keeps the alert state', async () => {
    setCoverage(5, Date.now());
    status.record({ ok: true });
    await selfCheck.checkTimetable();
    await selfCheck.maybeSendReport(metrics.snapshot());
    const report = sent[1];
    assert.strictEqual(report.kind, 'report_warn');
    assert.ok(report.tableRows.some(([label, value]) => label === 'Разписание напред' && value === '5 дни'));
    assert.ok(!report.lines.includes('Всичко изглежда наред.'));
    assert.ok(JSON.parse(fs.readFileSync(process.env.SELF_CHECK_STATE_FILE, 'utf8')).timetable.coverage);
});

// ── the refresh script itself ───────────────────────────────────────────────

test('errorLine: the message, not the stack around it', () => {
    assert.strictEqual(
        status.errorLine('/x/y.js:3\n    throw new Error("a")\n    ^\n\nSqliteError: database is locked\n    at y.js:3\n\nNode.js v24'),
        'SqliteError: database is locked');
    assert.strictEqual(status.errorLine('just this'), 'just this');
    assert.strictEqual(status.errorLine(''), null);
});

/** Runs the real script with a stand-in `node` that fails (or not) at one step. */
function refresh(failAt) {
    const bin = fs.mkdtempSync(path.join(DIR, 'bin-'));
    fs.writeFileSync(path.join(bin, 'node'), `#!/usr/bin/env bash
case "$1" in
  services/gtfs/refreshStatus.js) exec "${process.execPath}" "$@" ;;
  ${failAt || 'nothing'}) echo "raw import failed: boom" >&2; exit 3 ;;
esac
`, { mode: 0o755 });
    return spawnSync('bash', [path.join(__dirname, '..', 'scripts', 'gtfs-refresh.sh')], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8',
    });
}

test('gtfs-refresh.sh: records success, then a failure with its step, error and exit code', () => {
    const good = refresh(null);
    assert.strictEqual(good.status, 0, good.stderr);
    assert.match(good.stdout, /3\/5 crosswalk/, 'steps with a silenced stdout are still logged');
    const ok = status.read();
    assert.strictEqual(ok.ok, true);

    const bad = refresh('services/gtfs/import-raw.js');
    assert.strictEqual(bad.status, 3, 'systemd must still see the failure');
    assert.match(bad.stderr, /boom/, 'the journal keeps the error');
    assert.doesNotMatch(bad.stdout, /3\/5/, 'the steps after it do not run');
    const s = status.read();
    assert.strictEqual(s.ok, false);
    assert.strictEqual(s.step, '2/5 download + import feed');
    assert.strictEqual(s.error, 'raw import failed: boom');
    assert.strictEqual(s.lastSuccessAt, ok.finishedAt);
});
