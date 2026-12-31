"use strict";

// When a scheduled job is due (haxtheweb/issues#3581): the five-field cron
// expressions plugins write in `schedules` (haxcms-plugins spec/06, Scheduled
// jobs), read in the server's own time zone.
// Mirrored in haxcms-php lib/HAXCMSCron.php; both are held to
// test/fixtures/scheduler/cron-vectors.json.
//
// Rules:
// - minute, hour, day of month, month, day of week; each a *, a number, a
//   range, a step (*/15, 8-18/2) or a list of those. Months and days may be
//   names (jan, mon), and Sunday is 0 or 7;
// - when both day fields are limited, a day that matches either one counts,
//   as in every cron;
// - clock changes: a time the clock skips runs right after the jump, and a
//   time it repeats runs once. A job for every hour keeps going through both.

const FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  {
    min: 1,
    max: 12,
    names: "jan feb mar apr may jun jul aug sep oct nov dec".split(" "),
  },
  { min: 0, max: 7, names: "sun mon tue wed thu fri sat".split(" ") },
];
const MINUTE_MS = 60000;
// Feb 29 comes back within 8 years, also across a century
const MAX_DAYS = 366 * 8 + 1;

function numberIn(text, field) {
  const name = (field.names || []).indexOf(text.toLowerCase());
  if (name !== -1) {
    return name + field.min;
  }
  if (!/^\d{1,2}$/.test(text)) {
    return null;
  }
  const n = parseInt(text, 10);
  return n >= field.min && n <= field.max ? n : null;
}

function valuesOf(text, field) {
  const out = new Set();
  for (const part of text.split(",")) {
    const [range, step, more] = part.split("/");
    if (
      more !== undefined ||
      (step !== undefined && !/^[1-9]\d?$/.test(step))
    ) {
      return null;
    }
    let from = field.min;
    let to = field.max;
    if (range !== "*") {
      const ends = range.split("-");
      from = numberIn(ends[0], field);
      to = ends.length > 1 ? numberIn(ends[1], field) : from;
      if (ends.length > 2 || from === null || to === null || from > to) {
        return null;
      }
      if (ends.length === 1 && step !== undefined) {
        to = field.max;
      }
    }
    for (let n = from; n <= to; n += step ? parseInt(step, 10) : 1) {
      out.add(n);
    }
  }
  return out;
}

/** The expression's fields as sets, or null when it is not one. */
function parseCron(expression) {
  const parts =
    typeof expression === "string" ? expression.trim().split(/\s+/) : [];
  if (parts.length !== 5) {
    return null;
  }
  const sets = parts.map((part, i) => valuesOf(part, FIELDS[i]));
  if (sets.some((set) => set === null)) {
    return null;
  }
  const [minutes, hours, days, months, weekdays] = sets;
  if (weekdays.delete(7)) {
    weekdays.add(0);
  }
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    anyDay: parts[2].startsWith("*") || parts[4].startsWith("*"),
  };
}

function dayMatches(cron, date) {
  if (!cron.months.has(date.getMonth() + 1)) {
    return false;
  }
  const day = cron.days.has(date.getDate());
  const weekday = cron.weekdays.has(date.getDay());
  return cron.anyDay ? day && weekday : day || weekday;
}

/**
 * The first time after `after` (ms) that the expression names, or null when
 * it is not an expression or never comes (Feb 30).
 */
function nextCron(expression, after) {
  const cron = parseCron(expression);
  if (!cron) {
    return null;
  }
  if (cron.hours.size === 24) {
    // every hour: walk real minutes, so a clock change never leaves a gap
    const first = (Math.floor(after / MINUTE_MS) + 1) * MINUTE_MS;
    for (let i = 0; i < 24 * 60; i++) {
      const at = new Date(first + i * MINUTE_MS);
      if (cron.minutes.has(at.getMinutes()) && dayMatches(cron, at)) {
        return at.getTime();
      }
    }
  }
  const start = new Date(after);
  for (let i = 0; i < MAX_DAYS; i++) {
    // noon is never skipped or repeated by a clock change
    const day = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + i,
      12,
    );
    if (!dayMatches(cron, day)) {
      continue;
    }
    let best = null;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const at = new Date(
          day.getFullYear(),
          day.getMonth(),
          day.getDate(),
          hour,
          minute,
        ).getTime();
        if (at > after && (best === null || at < best)) {
          best = at;
        }
      }
    }
    if (best !== null) {
      return best;
    }
  }
  return null;
}

module.exports = { parseCron, nextCron };
