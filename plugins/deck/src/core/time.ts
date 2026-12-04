// Time-zone aware helpers. Day boundaries follow the configured zone, not the host.

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(tz, f);
  }
  return f;
}

interface Parts { year: number; month: number; day: number; hour: number; minute: number; second: number }

function parts(ms: number, tz: string): Parts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute, second: out.second };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Offset of `tz` from UTC at instant `ms`, in milliseconds (Asia/Shanghai = +8h). */
export function tzOffsetMs(ms: number, tz: string): number {
  const p = parts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** `YYYY-MM-DD` of `ms` in `tz`. */
export function dayKey(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** `HH:MM` of `ms` in `tz`. */
export function clock(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** `MM-DD HH:MM` of `ms` in `tz`. */
export function shortStamp(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Epoch ms of local midnight for a `YYYY-MM-DD` key in `tz`. */
export function dayStartFromKey(key: string, tz: string): number {
  const [y, m, d] = key.split('-').map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  let start = utcMidnight - tzOffsetMs(utcMidnight, tz);
  const corrected = utcMidnight - tzOffsetMs(start, tz);
  if (corrected !== start) start = corrected;
  return start;
}

/** Epoch ms of local midnight of the day that contains `ms`. */
export function startOfDay(ms: number, tz: string): number {
  return dayStartFromKey(dayKey(ms, tz), tz);
}

/** Shift a `YYYY-MM-DD` key by whole days. */
export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Minutes since local midnight. */
export function localMinutes(ms: number, tz: string): number {
  const p = parts(ms, tz);
  return p.hour * 60 + p.minute;
}

/** True when `minutes` falls in any `HH:MM-HH:MM` range; ranges may wrap midnight. */
export function inRanges(minutes: number, ranges: string[]): boolean {
  for (const range of ranges) {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(range.trim());
    if (!m) continue;
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    if (from === to) continue;
    if (from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to) return true;
  }
  return false;
}

/** `刚刚` / `12 分钟前` / `3 小时前` / `2 天前`. */
export function ago(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** `45 秒` / `12 分钟` / `2 小时 5 分` / `3 天`. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} 小时 ${min % 60} 分` : `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}
