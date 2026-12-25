'use strict';

/**
 * Regression tests for the realtime train endpoint.
 *
 * The one that matters here: a train running exactly on time (feed delay 0)
 * must NOT be treated like a train with no data. `0` is falsy in JS, so any
 * truthiness guard on a delay silently drops on-time trains — this pins that
 * they survive ingestion's shape all the way to a 200 with delayMinutes: 0.
 */

const test   = require('node:test');
const assert = require('node:assert');

const cache      = require('../services/realtime/cache');
const controller = require('../controllers/realtimeController');

// Minimal Express res double: records the status and the JSON body.
function mockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(obj)   { this.body = obj; return this; },
    };
}

// Inject a trip into the cache with a feed timestamp of "now" so it reads fresh.
// Clears the vehicle cache too, so a test that seeds only trips has no stale
// position bleeding in from an earlier test.
function seed(num, stops) {
    const map = new Map([[num, [{ tripId: `${num}-BV-20260730`, stops }]]]);
    cache.setTrips(map, Date.now());
    cache.setVehicles(new Map(), Date.now());
}

// Inject a vehicle position with no TripUpdate — the "running but no delay
// data" case that NAP's two-feed split produces.
function seedVehicleOnly(num, position) {
    cache.setTrips(new Map(), Date.now());
    cache.setVehicles(new Map([[num, { tripId: `${num}-BV-20260730`, ...position }]]), Date.now());
}

test('an on-time train (delay 0) returns 200 with delayMinutes: 0 and stops', () => {
    const soon = Math.floor(Date.now() / 1000) + 600; // 10 min ahead → "upcoming"
    seed('2612', [
        {
            stationId: 42, station: 'Пловдив',
            arrivalDelay: 0, arrivalTime: soon,
            departureDelay: 0, departureTime: soon + 60,
        },
    ]);

    const res = mockRes();
    controller.getTrain({ params: { trainNo: '2612' } }, res);

    assert.strictEqual(res.statusCode, 200, 'on-time train must not 404');
    assert.strictEqual(res.body.delayMinutes, 0, 'headline delay must be 0, not null');
    assert.strictEqual(res.body.hasLiveDelay, true, 'a TripUpdate means live delay data');
    assert.ok(Array.isArray(res.body.stops) && res.body.stops.length === 1, 'stops must be populated');
    assert.strictEqual(res.body.stops[0].arrivalDelayMin, 0, 'per-stop delay must be 0, not null');
});

test('a train with only a position (no TripUpdate) is 200, running, delay unknown', () => {
    seedVehicleOnly('28202', { lat: 42.5, lon: 25.6, bearing: 90 });
    const res = mockRes();
    controller.getTrain({ params: { trainNo: '28202' } }, res);

    assert.strictEqual(res.statusCode, 200, 'a train we can see moving must not 404');
    assert.strictEqual(res.body.hasLiveDelay, false, 'no TripUpdate ⇒ no live delay');
    assert.strictEqual(res.body.delayMinutes, null, 'delay is unknown, reported as null');
    assert.deepStrictEqual(res.body.stops, [], 'no stops without a TripUpdate');
    // Additive: the old three fields are untouched, the new ones are null (the
    // feed said nothing) — never a made-up time or status.
    assert.deepStrictEqual(res.body.position, {
        lat: 42.5, lon: 25.6, bearing: 90, positionTimestamp: null, stopStatus: null, stoppedAtStationId: null,
        positionSource: 'estimated',
    });
});

test('a train absent from BOTH feeds still 404s', () => {
    seed('2612', []);                              // trips fresh but empty for 9999
    cache.setVehicles(new Map(), Date.now());      // vehicles empty too
    const res = mockRes();
    controller.getTrain({ params: { trainNo: '9999' } }, res);
    assert.strictEqual(res.statusCode, 404);
});

test('the origin stop has no arrival, only departure — the response must still carry a predicted time', () => {
    // A trip's first stop is never "arrived at" by the feed's own model — it's
    // departure-only. Reported by the mobile side: predictedArrival came back
    // null there even though the underlying departureTime was already computed
    // and departureDelayMin was populated (0) — the endpoint just never surfaced it.
    const soon = Math.floor(Date.now() / 1000) + 300;
    seed('10221', [
        { stationId: 3, station: 'София', arrivalDelay: null, arrivalTime: null, departureDelay: 0, departureTime: soon },
    ]);
    const res = mockRes();
    controller.getTrain({ params: { trainNo: '10221' } }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.stops[0].predictedArrival, null, 'still null — there genuinely is no arrival at the origin');
    assert.ok(res.body.stops[0].predictedDeparture, 'but departure must not be null — it is the only time this stop ever has');
    assert.strictEqual(res.body.stops[0].departureDelayMin, 0);
});

test('an origin stop reads as "passed" once departed, even with no arrivalTime to compare', () => {
    const past = Math.floor(Date.now() / 1000) - 300;
    seed('10221', [
        { stationId: 3, station: 'София', arrivalDelay: null, arrivalTime: null, departureDelay: 0, departureTime: past },
    ]);
    const res = mockRes();
    controller.getTrain({ params: { trainNo: '10221' } }, res);
    assert.strictEqual(res.body.stops[0].passed, true, 'departure already happened, so the origin has been left behind');
});

test('a delayed train reports its delay (control case)', () => {
    const soon = Math.floor(Date.now() / 1000) + 600;
    seed('8611', [
        { stationId: 7, station: 'Мездра', arrivalDelay: 360, arrivalTime: soon, departureDelay: 360, departureTime: soon + 60 },
    ]);
    const res = mockRes();
    controller.getTrain({ params: { trainNo: '8611' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.delayMinutes, 6);
});

test('position-only train: progress + next stop derived from geometry, no delay', () => {
    const geo = {
        stops: [
            { seq: 1, stationId: 1, name: 'A', lat: 42.0, lon: 25.00, arrive: null,    depart: '10:00' },
            { seq: 2, stationId: 2, name: 'B', lat: 42.0, lon: 25.20, arrive: '10:30', depart: '10:32' },
            { seq: 3, stationId: 3, name: 'C', lat: 42.0, lon: 25.40, arrive: '11:00', depart: null },
        ],
        shape: [
            { lat: 42.0, lon: 25.00 }, { lat: 42.0, lon: 25.10 }, { lat: 42.0, lon: 25.20 },
            { lat: 42.0, lon: 25.30 }, { lat: 42.0, lon: 25.40 },
        ],
    };
    const v = { lat: 42.0, lon: 25.30, bearing: 90, tripId: '28202-PV-20260730' };

    const { status, body } = controller._buildTrainStatus({ num: '28202', rt: null, v, geo });

    assert.strictEqual(status, 200);
    assert.strictEqual(body.progressSource, 'position');
    assert.strictEqual(body.hasLiveDelay, false, 'no TripUpdate ⇒ no live delay');
    assert.strictEqual(body.delayMinutes, null, 'we must never invent a delay');
    assert.ok(body.progressPercentage > 0.5 && body.progressPercentage < 1, `progress ${body.progressPercentage}`);
    assert.strictEqual(body.nextStation, 'C');
    assert.strictEqual(body.stops[1].passed, true, 'B is behind the train');
    assert.strictEqual(body.stops[2].isNext, true, 'C is the next stop');
    assert.strictEqual(body.stops[2].scheduledArrival, '11:00', 'scheduled time shown, labelled as such');
});

test('position far off the trip route: no fabricated stops, just the dot', () => {
    const geo = {
        stops: [
            { seq: 1, stationId: 1, name: 'A', lat: 42.0, lon: 25.00 },
            { seq: 2, stationId: 2, name: 'B', lat: 42.0, lon: 25.40 },
        ],
        shape: [],
    };
    // 100+ km north of the line — a gross mismatch (wrong trip / bad fix).
    const v = { lat: 43.0, lon: 25.20, bearing: 0, tripId: 'x' };
    const { body } = controller._buildTrainStatus({ num: '28202', rt: null, v, geo });
    assert.strictEqual(body.progressSource, null, 'do not derive progress from a position off the route');
    assert.deepStrictEqual(body.stops, []);
    assert.ok(body.position, 'the position is still returned');
});

test('feed train keeps progressSource feed and its own delay', () => {
    const soon = Math.floor(Date.now() / 1000) + 600;
    const rt = { tripId: '8651-PV-20260730', stops: [
        { stationId: 5, station: 'Мездра', arrivalDelay: 120, arrivalTime: soon, departureDelay: 120, departureTime: soon + 60 },
    ] };
    const { body } = controller._buildTrainStatus({ num: '8651', rt, v: null, geo: null });
    assert.strictEqual(body.progressSource, 'feed');
    assert.strictEqual(body.hasLiveDelay, true);
    assert.strictEqual(body.delayMinutes, 2);
});

test('two trips sharing a number: both kept, the in-progress one is returned', () => {
    const now  = Math.floor(Date.now() / 1000);
    const past = now - 3600;
    const soon = now + 600;

    // Overnight run: one stop already passed, one still ahead → in progress.
    const overnight = { tripId: '16102-PV-20260729', stops: [
        { stationId: 1, station: 'Русе',   arrivalDelay: 120, arrivalTime: past, departureDelay: 120, departureTime: past + 60 },
        { stationId: 2, station: 'Горна',  arrivalDelay: 120, arrivalTime: soon, departureDelay: 120, departureTime: soon + 60 },
    ] };
    // Today's run of the same number: departs this evening → not yet started.
    const daytime = { tripId: '16102-PV-20260730', stops: [
        { stationId: 3, station: 'София',   arrivalDelay: 0, arrivalTime: now + 36000, departureDelay: 0, departureTime: now + 36060 },
    ] };

    cache.setTrips(new Map([['16102', [daytime, overnight]]]), Date.now());
    cache.setVehicles(new Map(), Date.now());

    // getTrain must return the in-progress overnight run, not silently drop one.
    const picked = cache.getTrain('16102');
    assert.strictEqual(picked.tripId, '16102-PV-20260729', 'the mid-route run must win');
    assert.strictEqual(cache.getTrips('16102').length, 2, 'both runs must be retained');
});
