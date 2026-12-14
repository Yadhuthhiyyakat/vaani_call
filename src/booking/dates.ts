export const DUBAI_TIMEZONE = 'Asia/Dubai';
export const BOOKING_WINDOW_DAYS = 15;

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

/** Returns today's calendar date (YYYY-MM-DD) and current time in Asia/Dubai. */
export function getDubaiNow(now = new Date()): {
  dateStr: string;
  timeStr: string;
  weekday: string;
  year: number;
  month: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DUBAI_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'long',
  }).formatToParts(now);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';

  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));

  return {
    dateStr: `${get('year')}-${get('month')}-${get('day')}`,
    timeStr: `${get('hour')}:${get('minute')}`,
    weekday: get('weekday'),
    year,
    month,
    day,
  };
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** Normalizes natural-language or formatted dates into YYYY-MM-DD in Asia/Dubai. */
export function normalizeDate(rawInput: string, now = new Date()): string {
  const cleaned = rawInput
    .trim()
    .toLowerCase()
    .replace(/\b(\d+)(st|nd|rd|th)\b/g, '$1');

  const { dateStr: todayStr, weekday: todayWeekday } = getDubaiNow(now);

  if (cleaned === 'today' || cleaned === 'for today' || cleaned === 'tonight') return todayStr;
  if (cleaned === 'tomorrow' || cleaned === 'for tomorrow' || cleaned === 'tommorow') {
    return addDaysYmd(todayStr, 1);
  }
  if (cleaned === 'day after tomorrow' || cleaned === 'day after') {
    return addDaysYmd(todayStr, 2);
  }

  const targetWeekdayIdx = WEEKDAYS.indexOf(cleaned as (typeof WEEKDAYS)[number]);
  if (targetWeekdayIdx !== -1) {
    const todayIdx = WEEKDAYS.indexOf(
      todayWeekday.toLowerCase() as (typeof WEEKDAYS)[number],
    );
    let delta = (targetWeekdayIdx - todayIdx + 7) % 7;
    if (delta === 0) delta = 7; // Same weekday means next week
    return addDaysYmd(todayStr, delta);
  }

  // YYYY-MM-DD or YYYY/MM/DD
  let match = cleaned.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) {
    const [, y, m, d] = match;
    return formatYmd(Number(y), Number(m), Number(d));
  }

  // DD-MM-YYYY or DD/MM/YYYY
  match = cleaned.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (match) {
    const [, d, m, y] = match;
    return formatYmd(Number(y), Number(m), Number(d));
  }

  const parsed = Date.parse(cleaned);
  if (!Number.isNaN(parsed)) {
    return getDubaiNow(new Date(parsed)).dateStr;
  }

  return rawInput.trim();
}

export function validateBookingWindow(
  rawDate: string,
  now = new Date(),
): { ok: true; date: string } | { ok: false; error: string } {
  const normalized = normalizeDate(rawDate, now);
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return {
      ok: false,
      error: `Could not understand the date "${rawDate}". Ask the member for a specific day or date within the next ${BOOKING_WINDOW_DAYS} days.`,
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) {
    return {
      ok: false,
      error: `The date "${normalized}" is not a valid calendar date. Ask the member to choose a valid day.`,
    };
  }

  const { dateStr: todayStr } = getDubaiNow(now);
  const maxStr = addDaysYmd(todayStr, BOOKING_WINDOW_DAYS);

  const targetUtc = Date.UTC(year, month - 1, day);
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  const diffDays = Math.round((targetUtc - todayUtc) / 86_400_000);

  if (diffDays < 0) {
    return {
      ok: false,
      error: `That date (${normalized}) is in the past. Bookings are only open from ${todayStr} through ${maxStr}. Ask the member to pick a day within that window.`,
    };
  }

  if (diffDays > BOOKING_WINDOW_DAYS) {
    return {
      ok: false,
      error: `Bookings can only be made up to ${BOOKING_WINDOW_DAYS} days ahead (through ${maxStr}). Ask the member to choose a day within that window.`,
    };
  }

  return { ok: true, date: normalized };
}

