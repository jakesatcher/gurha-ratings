'use strict';

// Date/time helpers for the league's time zone (TIME_ZONE, e.g. America/New_York).
const config = require('../config');

// How far ahead of UTC the zone's wall clock is at a moment, in ms.
function zoneOffset(ts, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts));
  const m = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second) - ts;
}

// A <input type="datetime-local"> value ("2026-12-05T19:30") read as league time → Date, or null if
// it isn't a real date/time in that exact format.
function parseLocalDateTime(value, timeZone = config.timeZone) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  let utc = wall - zoneOffset(wall, timeZone);
  utc = wall - zoneOffset(utc, timeZone); // second pass settles daylight-saving changes
  return new Date(utc);
}

function formatDateTime(d, timeZone = config.timeZone) {
  if (!d) return '';
  return new Date(d).toLocaleString('en-US', {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short',
  });
}

module.exports = { parseLocalDateTime, formatDateTime };
