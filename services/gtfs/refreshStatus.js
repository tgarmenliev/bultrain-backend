'use strict';

/**
 * refreshStatus.js — how the last daily GTFS refresh ended, kept in a small file.
 *
 * The refresh runs from a systemd timer, outside the server process, and nobody reads its
 * journal. scripts/gtfs-refresh.sh records the result here on its way out; the server's
 * self-check reads it and does the emailing (services/gtfs/timetableAlerts.js).
 *
 * Usage:  node services/gtfs/refreshStatus.js ok
 *         node services/gtfs/refreshStatus.js failed "<step>" [file with the step's stderr]
 */

const fs   = require('fs');
const path = require('path');

const STATUS_FILE = process.env.GTFS_REFRESH_STATUS_FILE
    || path.join(__dirname, '..', '..', 'data', 'gtfs-refresh-status.json');

const MAX_ERROR_CHARS = 300;

/** @returns {{ok:boolean, finishedAt:string, step:?string, error:?string, lastSuccessAt:?string}|null} */
function read() {
    try {
        return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    } catch {
        return null;   // no refresh has reported yet
    }
}

function record({ ok, step = null, error = null }, now = new Date()) {
    const finishedAt = now.toISOString();
    const status = {
        ok,
        finishedAt,
        step: ok ? null : step,
        error: ok ? null : error,
        lastSuccessAt: ok ? finishedAt : (read()?.lastSuccessAt || null),
    };
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    // Temp + rename: the server may read it at any moment.
    const tmp = `${STATUS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(status));
    fs.renameSync(tmp, STATUS_FILE);
    return status;
}

/** The one line of a step's stderr worth emailing: the error itself, not the stack around it. */
function errorLine(stderr) {
    const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean);
    const line = lines.find(l => /^\w*Error\b.*:|\bfailed\b/i.test(l)) || lines[lines.length - 1];
    return line ? line.slice(0, MAX_ERROR_CHARS) : null;
}

if (require.main === module) {
    const [result, step, stderrFile] = process.argv.slice(2);
    if (result !== 'ok' && result !== 'failed') {
        console.error('usage: node services/gtfs/refreshStatus.js ok | failed "<step>" [stderr-file]');
        process.exit(1);
    }
    let stderr = '';
    try { if (stderrFile) stderr = fs.readFileSync(stderrFile, 'utf8'); } catch { /* the step wrote nothing */ }
    record({ ok: result === 'ok', step: step || null, error: errorLine(stderr) });
}

module.exports = { read, record, errorLine };
