'use strict';

// Timezone helpers so each tenant schedules in their own wall-clock time.
// No deps — uses Intl.

function zones() {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC']; }
}

// Offset (ms) of `tz` relative to UTC at the given instant.
function offsetMs(tz, date) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUTC - date.getTime();
}

// Convert a naive "YYYY-MM-DDTHH:mm" wall-clock string in `tz` to a UTC epoch ms.
function zonedToUtcMs(localStr, tz) {
  if (!localStr) return null;
  const [d, t] = localStr.split('T');
  if (!d || !t) return null;
  const [y, mo, da] = d.split('-').map(Number);
  const [h, mi] = t.split(':').map(Number);
  if ([y, mo, da, h, mi].some((n) => !Number.isFinite(n))) return null;
  const guess = Date.UTC(y, mo - 1, da, h, mi);          // pretend the wall time is UTC
  const off = offsetMs(tz || 'UTC', new Date(guess));    // then correct by the zone's offset
  return guess - off;
}

// Format an epoch ms in `tz` for display.
function formatInTz(ms, tz) {
  if (!ms) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

module.exports = { zones, zonedToUtcMs, formatInTz };
