'use strict';

/**
 * vehicleFields.js — the per-vehicle fields we pass through from a GTFS-RT
 * VehiclePosition, and nothing we make up.
 *
 * protobufjs gives every ABSENT optional field its default on the prototype
 * (0 for a timestamp, the FIRST enum value — INCOMING_AT — for current_status),
 * so reading `v.currentStatus` directly would turn "the feed said nothing" into
 * a confident "INCOMING_AT". Only an own property was actually on the wire.
 */

const B = require('gtfs-realtime-bindings');

const STOP_STATUS = B.transit_realtime.VehiclePosition.VehicleStopStatus;

// What a published position IS. NAP's VehiclePositions are not GPS readings: checked on
// 2026-12-25, every moving train sat within metres of the point a constant-speed run between two
// stops gives from the timetable plus the reported delay, and jumped kilometres when its delay
// changed. A train with no TripUpdate simply follows the timetable. Clients label the map from
// this field; change it here if NAP starts publishing measured positions.
const POSITION_SOURCE = 'estimated';

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * @returns {{positionTimestamp:number|null, stopStatus:string|null}}
 *   positionTimestamp — epoch ms of THIS vehicle's position, exactly as the feed
 *   stamped it (NAP stamps its generation time, not a moment of measurement); null when the entity carries none. Never the poll time and never
 *   the feed header time.
 */
function fromEntity(v) {
    let positionTimestamp = null;
    if (v && has(v, 'timestamp') && v.timestamp != null) {
        const sec = Number(v.timestamp);
        if (Number.isFinite(sec) && sec > 0) positionTimestamp = sec * 1000;
    }

    let stopStatus = null;
    if (v && has(v, 'currentStatus') && v.currentStatus != null) {
        stopStatus = STOP_STATUS[v.currentStatus] || null;   // enum number → name
    }

    return { positionTimestamp, stopStatus };
}

module.exports = { fromEntity, POSITION_SOURCE };
