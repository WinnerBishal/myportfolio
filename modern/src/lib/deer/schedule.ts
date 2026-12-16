export type WindowPlan = {
  id: string; revision: number; timing: 'once' | 'daily'; duration_seconds: number; timezone?: 'UTC' | 'America/Chicago'; reserve_mb?:number;
  active_windows: { start_seconds: number; end_seconds: number; recording?:{mode:'deer'|'all'|'highlights';pre_seconds:number;post_seconds:number} }[];
};
export type WindowUTC = { start_utc?: string; end_utc?: string; start?: string; end?: string };
export type Schedule = {
  schema_version?: number;
  schedule?: WindowPlan;
  pending?: WindowPlan | null;
  control_mode?: string;
  reason?: string;
  supervisor_state?: string;
  expected_state?: string;
  time_trusted?: boolean;
  storage_ok?: boolean;
  execution?: { id: string; start_epoch_utc: number };
  next_transition_epoch_utc?: number;
  node_id?: string;
  version?: string | null;
  schedule_version?: string | null;
  timezone?: string;
  mode?: string;
  daily_schedule_enabled?: boolean;
  esp_boot_epoch_utc?: number;
  shutdown_at_ms?: number;
  wake_at_ms?: number;
  end_at_ms?: number;
  bootstrap_deadline_ms?: number;
  enabled?: boolean;
  effective_from_utc?: string;
  boot_grace_s?: number;
  windows?: WindowUTC[];
  daily_windows?: WindowUTC[];
  exceptions?: { date_utc: string; enabled?: boolean; windows?: WindowUTC[] }[];
  source?: string;
  verified_at_utc?: string | null;
  esp_session_id?: string | null;
  current_esp_session_verified?: boolean;
  stale?: boolean;
};
export type Prediction = {
  state: 'SCHEDULED_ACTIVE' | 'SCHEDULED_SLEEP' | 'BOOT_GRACE' | 'BENCH_COMPLETE' | 'UNKNOWN_SCHEDULE' | 'HOLD' | 'MAINTENANCE' | 'RECOVERY_HOLD' | 'COMPLETE';
  nextAt: number | null;
  nextAction: 'wake' | 'shutdown' | 'complete' | null;
  activeStart: number | null;
  graceUntil: number | null;
};
const DAY = 86400000;
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
function minute(value: string | undefined) {
  if (!value || !HHMM.test(value)) return null;
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}
function dayStart(ms: number) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function occurrences(schedule: Schedule, now: number) {
  const intervals: { start: number; end: number }[] = [];
  const base = dayStart(now);
  for (let offset = -2; offset <= 4; offset++) {
    const date = base + offset * DAY;
    const key = new Date(date).toISOString().slice(0, 10);
    const exception = schedule.exceptions?.find((e) => e.date_utc === key);
    if (exception?.enabled === false) continue;
    const windows = exception?.windows ?? schedule.windows ?? schedule.daily_windows ?? [];
    for (const window of windows) {
      const start = minute(window.start_utc ?? window.start);
      const end = minute(window.end_utc ?? window.end);
      if (start === null || end === null || start === end) continue;
      const from = date + start * 60000;
      const to = date + end * 60000 + (end < start ? DAY : 0);
      intervals.push({ start: from, end: to });
    }
  }
  intervals.sort((a, b) => a.start - b.start);
  const merged: typeof intervals = [];
  for (const item of intervals) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else merged.push({ ...item });
  }
  return merged;
}

function validPlan(value: unknown): value is WindowPlan {
  if (!value || typeof value !== 'object') return false;
  const p = value as WindowPlan;
  if(['id','revision','timing','duration_seconds','active_windows'].some(k=>!(k in p))||Object.keys(p).some(k=>!['id','revision','timing','duration_seconds','active_windows','timezone','reserve_mb'].includes(k)))return false;
  const extended=p.reserve_mb!==undefined;
  if(extended&&(!Number.isInteger(p.reserve_mb)||Number(p.reserve_mb)<1024||Number(p.reserve_mb)>1000000))return false;
  if (p.timezone !== undefined && p.timezone !== 'UTC' && p.timezone !== 'America/Chicago') return false;
  if (p.timezone === 'America/Chicago' && p.timing !== 'daily') return false;
  if (typeof p.id !== 'string' || !/^[A-Za-z0-9_-]{1,24}$/.test(p.id)
      || !Number.isSafeInteger(p.revision) || p.revision < 1 || p.revision > 2147483647
      || !['once', 'daily'].includes(p.timing) || !Number.isSafeInteger(p.duration_seconds)
      || p.duration_seconds < 1 || p.duration_seconds > 86400
      || (p.timing === 'daily' && p.duration_seconds !== 86400)
      || !Array.isArray(p.active_windows) || p.active_windows.length < 1 || p.active_windows.length > 8) return false;
  let end = -1, previousPolicy:unknown=undefined;
  for (const w of p.active_windows) {
    if(!w||typeof w!=='object')return false;
    const policy=w.recording;
    if(extended && (!policy||Object.keys(policy).sort().join(',')!=='mode,post_seconds,pre_seconds'||!['deer','all','highlights'].includes(policy.mode)||![policy.pre_seconds,policy.post_seconds].every(n=>Number.isInteger(n)&&n>=0&&n<=60)))return false;
    if (!w || Object.keys(w).sort().join(',') !== (extended?'end_seconds,recording,start_seconds':'end_seconds,start_seconds')
        || !Number.isSafeInteger(w.start_seconds) || !Number.isSafeInteger(w.end_seconds)
        || w.start_seconds < 0 || (w.start_seconds < end || (w.start_seconds===end&&(!extended||JSON.stringify(policy)===JSON.stringify(previousPolicy)))) || w.start_seconds >= w.end_seconds
        || w.end_seconds > p.duration_seconds) return false;
    end = w.end_seconds; previousPolicy=policy;
  }
  return p.timing === 'daily' || (p.active_windows[0].start_seconds === 0 && end === p.duration_seconds);
}

const centralParts = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function centralWall(ms: number) {
  const p=Object.fromEntries(centralParts.formatToParts(new Date(ms)).map(x=>[x.type,x.value]));
  return Date.UTC(Number(p.year),Number(p.month)-1,Number(p.day),Number(p.hour),Number(p.minute),Number(p.second));
}
export function centralBoundary(wall: number) {
  for(const offset of [5,6]) {const value=wall+offset*3600000;if(centralWall(value)===wall)return value;}
  return wall+6*3600000;
}
function centralIntervals(p: WindowPlan, now: number) {
  const day=dayStart(centralWall(now));const windows:{start:number;end:number}[]=[];
  for(let d=-2;d<=3;d++)for(const w of p.active_windows){
    const start=centralBoundary(day+d*DAY+w.start_seconds*1000),end=centralBoundary(day+d*DAY+w.end_seconds*1000);
    if(start<end)windows.push({start,end});
  }
  windows.sort((a,b)=>a.start-b.start);
  const merged:typeof windows=[];
  for(const w of windows){const last=merged.at(-1);if(last&&w.start<=last.end)last.end=Math.max(last.end,w.end);else merged.push({...w});}
  return {day,windows:merged};
}
function centralTimeline(p: WindowPlan, now: number) {
  const {day,windows}=centralIntervals(p,now);
  const start=centralBoundary(day),end=centralBoundary(day+DAY);
  const segments:{start:number;end:number;active:boolean}[]=[];let cursor=start;
  for(const w of windows){const a=Math.max(start,w.start),b=Math.min(end,w.end);if(a>=b)continue;
    if(a>cursor)segments.push({start:cursor,end:a,active:false});
    segments.push({start:a,end:b,active:true});cursor=b;
  }
  if(cursor<end)segments.push({start:cursor,end,active:false});
  return {start,end,bench:false,relative:false,segments};
}

function windowTimeline(s: Schedule, now: number) {
  const p = s.schedule!;
  if(p.timezone==='America/Chicago')return centralTimeline(p,now);
  const bench = p.timing === 'once';
  const start = bench ? (s.execution?.start_epoch_utc ?? 0) * 1000 : dayStart(now);
  const end = start + p.duration_seconds * 1000;
  const segments: { start: number; end: number; active: boolean }[] = [];
  let cursor = start;
  for (const w of p.active_windows) {
    const a = start + w.start_seconds * 1000, b = start + w.end_seconds * 1000;
    if (a > cursor) segments.push({ start: cursor, end: a, active: false });
    segments.push({ start: a, end: b, active: true });
    cursor = b;
  }
  if (cursor < end) segments.push({ start: cursor, end, active: false });
  return { start, end, bench, relative: bench && start === 0, segments };
}
function predictWindows(s: Schedule, now: number): Prediction {
  const empty = { nextAt: null, nextAction: null, activeStart: null, graceUntil: null };
  if (s.control_mode !== 'RUNNING') {
    const state = ['HOLD', 'MAINTENANCE', 'RECOVERY_HOLD', 'COMPLETE'].includes(s.control_mode!)
      ? s.control_mode as Prediction['state'] : 'UNKNOWN_SCHEDULE';
    return { ...empty, state };
  }
  if (!s.time_trusted || !s.storage_ok || !s.execution?.start_epoch_utc
      || now < s.execution.start_epoch_utc * 1000) return { ...empty, state: 'UNKNOWN_SCHEDULE' };
  if(s.schedule!.timezone==='America/Chicago') {
    const p=s.schedule!;
    if(p.active_windows.length===1 && p.active_windows[0].start_seconds===0 && p.active_windows[0].end_seconds===86400)
      return {...empty,state:'SCHEDULED_ACTIVE',activeStart:s.execution.start_epoch_utc*1000};
    const {windows}=centralIntervals(p,now);
    const current=windows.find(w=>w.start<=now&&now<w.end);
    if(current)return {...empty,state:'SCHEDULED_ACTIVE',nextAt:current.end,nextAction:'shutdown',activeStart:current.start};
    return {...empty,state:'SCHEDULED_SLEEP',nextAt:windows.find(w=>w.start>now)?.start??null,nextAction:'wake'};
  }
  const t = windowTimeline(s, now);
  if (t.bench && now >= t.end) return { ...empty, state: 'COMPLETE' };
  if (!t.bench && s.schedule!.active_windows.length === 1
      && s.schedule!.active_windows[0].start_seconds === 0
      && s.schedule!.active_windows[0].end_seconds === 86400)
    return { ...empty, state: 'SCHEDULED_ACTIVE', activeStart: s.execution.start_epoch_utc * 1000 };
  const segment = t.segments.find(w => w.start <= now && now < w.end);
  if (!segment) return { ...empty, state: 'UNKNOWN_SCHEDULE' };
  const complete = t.bench && segment.end === t.end;
  let nextAt = segment.end;
  let nextAction: Prediction['nextAction'] = segment.active ? 'shutdown' : 'wake';
  if (complete) nextAction = 'complete';
  // Merge the active span across midnight; no wake/shutdown occurs at that boundary.
  if (!t.bench && segment.end === t.end) {
    const first = s.schedule!.active_windows[0];
    const nextActive = first.start_seconds === 0;
    if (segment.active && nextActive) nextAt = t.end + first.end_seconds * 1000;
    else if (!segment.active) nextAt = t.end + first.start_seconds * 1000;
  }
  return { state: segment.active ? 'SCHEDULED_ACTIVE' : 'SCHEDULED_SLEEP', nextAt,
    nextAction, activeStart: segment.active ? segment.start : null, graceUntil: null };
}

export function scheduleVersion(schedule: Schedule | null | undefined) {
  return schedule?.version ?? schedule?.schedule_version ?? null;
}
export function isValidSchedule(value: unknown): value is Schedule {
  if (!value || typeof value !== 'object') return false;
  const s = value as Schedule;
  if (s.schema_version === 2) {
    return validPlan(s.schedule) && (s.pending == null || validPlan(s.pending))
      && ['HOLD', 'MAINTENANCE', 'RUNNING', 'RECOVERY_HOLD', 'COMPLETE'].includes(s.control_mode!)
      && typeof s.time_trusted === 'boolean' && typeof s.storage_ok === 'boolean'
      && typeof s.execution?.id === 'string' && /^[a-f0-9]{0,16}$/.test(s.execution.id)
      && Number.isSafeInteger(s.execution.start_epoch_utc) && s.execution.start_epoch_utc >= 0
      && s.execution.start_epoch_utc <= 4102444799
      && (s.control_mode !== 'RUNNING' || (!!s.execution.id && s.execution.start_epoch_utc >= 1735689600));
  }
  if (s.timezone !== 'UTC' || typeof s.enabled !== 'boolean' || !scheduleVersion(s)) return false;
  const windows = s.windows ?? s.daily_windows;
  if (!Array.isArray(windows)) return false;
  if (s.mode === 'BENCH_ONE_SHOT') {
    return Number.isSafeInteger(s.esp_boot_epoch_utc) && s.esp_boot_epoch_utc! > 0
      && Number.isSafeInteger(s.shutdown_at_ms) && Number.isSafeInteger(s.wake_at_ms)
      && Number.isSafeInteger(s.end_at_ms)
      && s.shutdown_at_ms! > 0 && s.shutdown_at_ms! < s.wake_at_ms!
      && s.wake_at_ms! < s.end_at_ms!;
  }
  if (s.enabled && windows.length === 0) return false;
  if (s.boot_grace_s !== undefined && (!Number.isFinite(s.boot_grace_s) || s.boot_grace_s < 0)) return false;
  if (s.effective_from_utc && !Number.isFinite(Date.parse(s.effective_from_utc))) return false;
  return windows.every((w) => minute(w.start_utc ?? w.start) !== null && minute(w.end_utc ?? w.end) !== null && (w.start_utc ?? w.start) !== (w.end_utc ?? w.end));
}
export function predict(schedule: Schedule | null, now = Date.now()): Prediction {
  const unknown: Prediction = { state: 'UNKNOWN_SCHEDULE', nextAt: null, nextAction: null, activeStart: null, graceUntil: null };
  if (!schedule || !isValidSchedule(schedule)) return unknown;
  if (schedule.schema_version === 2) return predictWindows(schedule, now);
  if (!schedule.enabled) return unknown;
  if (schedule.mode === 'BENCH_ONE_SHOT') {
    const boot = schedule.esp_boot_epoch_utc! * 1000;
    const shutdown = boot + schedule.shutdown_at_ms!;
    const wake = boot + schedule.wake_at_ms!;
    const end = boot + schedule.end_at_ms!;
    if (now < boot) return unknown;
    if (now < shutdown) return { state: 'SCHEDULED_ACTIVE', nextAt: shutdown, nextAction: 'shutdown', activeStart: boot, graceUntil: null };
    if (now < wake) return { state: 'SCHEDULED_SLEEP', nextAt: wake, nextAction: 'wake', activeStart: null, graceUntil: null };
    if (now < end) return { state: 'SCHEDULED_ACTIVE', nextAt: end, nextAction: 'shutdown', activeStart: wake, graceUntil: null };
    return { state: 'BENCH_COMPLETE', nextAt: null, nextAction: null, activeStart: null, graceUntil: null };
  }
  const effective = schedule.effective_from_utc ? Date.parse(schedule.effective_from_utc) : -Infinity;
  if (now < effective) return unknown;
  const intervals = occurrences(schedule, now).filter((w) => w.end > effective);
  const current = intervals.find((w) => w.start <= now && now < w.end);
  if (current) {
    const graceUntil = current.start + (schedule.boot_grace_s ?? 180) * 1000;
    return {
      state: now < graceUntil ? 'BOOT_GRACE' : 'SCHEDULED_ACTIVE',
      nextAt: current.end,
      nextAction: 'shutdown',
      activeStart: current.start,
      graceUntil
    };
  }
  const next = intervals.find((w) => w.start > now);
  return { state: 'SCHEDULED_SLEEP', nextAt: next?.start ?? null, nextAction: next ? 'wake' : null, activeStart: null, graceUntil: null };
}
export function duration(seconds: number) {
  if (!Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60), sec = s % 60;
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`;
}
export function utc(value: string | number | null | undefined) {
  if (value === null || value === undefined) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '—';
}

export function scheduleTimeline(schedule: Schedule | null, now = Date.now()) {
  if (!schedule || !isValidSchedule(schedule)) return null;
  if (schedule.schema_version === 2) return windowTimeline(schedule, now);
  if (!schedule.enabled) return null;
  const bench = schedule.mode === 'BENCH_ONE_SHOT';
  const start = bench ? schedule.esp_boot_epoch_utc! * 1000 : dayStart(now);
  const end = bench ? start + schedule.end_at_ms! : start + DAY;
  const effective = !bench && schedule.effective_from_utc ? Date.parse(schedule.effective_from_utc) : start;
  const windows = bench
    ? [{ start, end: start + schedule.shutdown_at_ms! }, { start: start + schedule.wake_at_ms!, end }]
    : occurrences(schedule, now);
  const active = windows.map((window) => ({
    start: Math.max(start, effective, window.start),
    end: Math.min(end, window.end)
  })).filter((window) => window.end > window.start);
  const segments: { start: number; end: number; active: boolean }[] = [];
  let cursor = start;
  for (const window of active) {
    if (window.start > cursor) segments.push({ start: cursor, end: window.start, active: false });
    segments.push({ ...window, active: true });
    cursor = window.end;
  }
  if (cursor < end) segments.push({ start: cursor, end, active: false });
  return { start, end, bench, relative: false, segments };
}
