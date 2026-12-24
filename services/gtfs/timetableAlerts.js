'use strict';

/**
 * timetableAlerts.js — emails when the saved timetable is in trouble.
 *
 * Two independent rules, checked on every tick of the self-check
 * (services/liveactivity/selfCheck.js) and sent through the same channel as its weekly report:
 *
 *   refresh   the last daily refresh failed, or none has succeeded for STALE_HOURS (the timer is
 *             off, the job was killed) — the second half is what notices a refresh that never ran
 *   coverage  the saved timetable ends in fewer than MIN_DAYS days, whether or not the refresh
 *             works: it can succeed every day on a feed nobody has extended
 *
 * One email when a rule goes bad, a reminder every REMIND_MS while it stays bad, one when it is
 * over. The state is on disk (see selfCheck.js), since a deploy restarts the process. An email
 * that could not be sent does not count as sent: the next tick tries again.
 *
 * Usage:  node services/gtfs/timetableAlerts.js     prints what it sees; sends nothing
 */

const path     = require('path');
const Database = require('better-sqlite3');

const refreshStatus = require('./refreshStatus');
const email         = require('../alerts/email');

const DB_PATH = process.env.BULTRAIN_DB || path.join(__dirname, '..', '..', 'bultrain.sqlite');

const DAY_MS = 24 * 60 * 60 * 1000;

const MIN_DAYS    = 20;
// The count drops by one at midnight and the refresh adds the day back in the afternoon. Without a
// margin, a feed that always reaches about MIN_DAYS ahead would send an alert and an "OK" every day.
const RECOVER_DAYS = 22;
const STALE_HOURS = 36;             // the refresh is daily: one missed run, noticed by the next morning
const REMIND_MS   = 7 * DAY_MS;

// A date counts as covered with at least this share of the busiest day's trips. The last date in
// the table alone says too little: a few long-running trips can reach months past the rest.
const COVERED_SHARE = 0.25;

let db = null;
const conn = () => (db || (db = new Database(DB_PATH, { readonly: true, fileMustExist: true })));

const sofiaDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Sofia' });
const addDays  = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * How far ahead the timetable reaches without a break.
 * @param {Array<{date:string, n:number}>} counts trips per date
 * @returns {{daysAhead:number, lastDay:?string}} days after today; lastDay null when today itself is missing
 */
function coverageFrom(counts, today) {
    const byDate = new Map(counts.map(r => [r.date, r.n]));
    const needed = Math.max(1, counts.reduce((max, r) => Math.max(max, r.n), 0) * COVERED_SHARE);
    let covered = 0;
    while ((byDate.get(addDays(today, covered)) || 0) >= needed) covered++;
    return covered === 0
        ? { daysAhead: 0, lastDay: null }
        : { daysAhead: covered - 1, lastDay: addDays(today, covered - 1) };
}

/** What the rules look at. Throws when the database cannot be read. */
function facts(now = Date.now()) {
    const counts = conn().prepare('SELECT date, COUNT(*) AS n FROM trip_date GROUP BY date').all();
    const last = refreshStatus.read();
    // Before the first refresh that reports its result, the last import is the best evidence there is.
    const imported = last ? null : conn().prepare('SELECT MAX(imported_at) AS at FROM gtfs_import').get().at;
    return {
        ...coverageFrom(counts, sofiaDay(now)),
        refresh: last,
        lastSuccessAt: last ? last.lastSuccessAt : imported,
    };
}

const fmtTime = (iso) => (iso
    ? new Date(iso).toLocaleString('bg-BG', { timeZone: 'Europe/Sofia', dateStyle: 'short', timeStyle: 'short' })
    : 'няма данни');
const fmtDay = (ymd) => (ymd ? ymd.split('-').reverse().join('.') : 'днес няма разписание');
const fmtDays = (n) => (n === 1 ? '1 ден' : `${n} дни`);

/** The timetable's rows, the same in the alerts and in the weekly report. */
function tableRows(f) {
    return [
        ['Разписание напред', fmtDays(f.daysAhead)],
        ['Последен ден с разписание', fmtDay(f.lastDay)],
        ['Последно успешно обновяване', fmtTime(f.lastSuccessAt)],
    ];
}

/**
 * Pure: each rule's verdict and the emails that go with it.
 * @param {(key:string)=>boolean} wasBad whether the rule is already bad (the coverage margin needs it)
 */
function evaluate(f, now, wasBad = () => false) {
    const failed = !!f.refresh && !f.refresh.ok;
    const stale  = !!f.lastSuccessAt && now - Date.parse(f.lastSuccessAt) > STALE_HOURS * 60 * 60 * 1000;

    const refreshLines = failed
        ? [
            `Обновяването на разписанието от ${fmtTime(f.refresh.finishedAt)} не завърши.`,
            `Стъпка: ${f.refresh.step || 'неизвестна'}.`,
            ...(f.refresh.error ? [`Грешка: ${f.refresh.error}`] : []),
        ]
        : [`Няма успешно обновяване от над ${STALE_HOURS} часа, а то трябва да минава всеки ден. Възможно е таймерът на сървъра да не работи.`];

    return [
        {
            key: 'refresh',
            bad: failed || stale,
            badSubject: 'обновяването на разписанието не успя',
            badLines: [...refreshLines, 'Подробности на сървъра: journalctl -u bultrain-gtfs-refresh.service -n 50'],
            okSubject: 'обновяването на разписанието отново работи',
            okLines: ['Последното обновяване завърши успешно.'],
        },
        {
            key: 'coverage',
            bad: f.daysAhead < (wasBad('coverage') ? RECOVER_DAYS : MIN_DAYS),
            badSubject: f.lastDay
                ? `разписание има само за още ${fmtDays(f.daysAhead)}`
                : 'няма разписание за днес',
            badLines: [
                `Запазеното разписание стига за по-малко от ${MIN_DAYS} дни напред.`,
                'Ако обновяването работи, причината е, че националният източник още не е публикувал следващите дни.',
            ],
            okSubject: 'разписанието отново стига достатъчно напред',
            okLines: [`Запазеното разписание вече покрива още ${fmtDays(f.daysAhead)}.`],
        },
    ];
}

/**
 * Check both rules and email what changed.
 * @param {object} state rule key -> {notifiedAt}, present only while the rule is bad; updated in place
 * @returns {Promise<boolean>} whether the state changed and has to be saved
 */
async function check(state, now = Date.now()) {
    const f = facts(now);
    let changed = false;

    for (const rule of evaluate(f, now, key => !!state[key])) {
        const open = state[rule.key];
        const due = rule.bad
            ? !open || now - Date.parse(open.notifiedAt) >= REMIND_MS
            : !!open;
        if (!due) continue;

        const title = rule.bad ? rule.badSubject : rule.okSubject;
        const res = await email.send({
            subject: `[BulTrain] ${rule.bad ? 'ALERT' : 'OK'}: ${title}`,
            kind: rule.bad ? 'alert' : 'ok',
            title,
            lines: rule.bad ? rule.badLines : rule.okLines,
            tableRows: tableRows(f),
        });
        console.log(`[timetable] ${rule.bad ? 'ALERT' : 'recovered'} ${rule.key} -> email ${res.sent ? 'sent' : `NOT sent (${res.reason})`}`);
        if (!res.sent) continue;

        if (rule.bad) state[rule.key] = { notifiedAt: new Date(now).toISOString() };
        else delete state[rule.key];
        changed = true;
    }
    return changed;
}

/** For the weekly report: the rows, and whether anything is wrong. Null when it cannot be read. */
function summary(now = Date.now()) {
    try {
        const f = facts(now);
        return { rows: tableRows(f), bad: evaluate(f, now).some(r => r.bad) };
    } catch (err) {
        console.error('[timetable] summary failed:', err.message);
        return null;
    }
}

if (require.main === module) {
    const now = Date.now();
    const f = facts(now);
    for (const [label, value] of tableRows(f)) console.log(`${label}: ${value}`);
    for (const r of evaluate(f, now)) console.log(`${r.key}: ${r.bad ? `ALERT — ${r.badSubject}` : 'ok'}`);
}

module.exports = { check, evaluate, coverageFrom, facts, summary, MIN_DAYS, RECOVER_DAYS, STALE_HOURS, REMIND_MS };
