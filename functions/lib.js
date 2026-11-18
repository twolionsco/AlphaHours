// Pure helpers: report validation, overlap checks and scoring. No Firebase here, so it can be unit-tested.

export const TZ_OFFSET_MS = 3600e3; // WAT = UTC+1, no daylight saving
export const todayWAT = (now = Date.now()) => new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10);
export const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
export const dow = d => new Date(d + 'T00:00:00Z').getUTCDay();
export const weekStart = d => addDays(d, -((dow(d) + 6) % 7));
export const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); if (!m) return null; const h = +m[1], mi = +m[2]; return h < 24 && mi < 60 ? h * 60 + mi : null; };
export const pad = t => { const m = toMin(t); return m == null ? t : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
export const spanH = (s, e) => { const a = toMin(s), b = toMin(e); return a == null || b == null || b <= a ? 0 : Math.round((b - a) / 60 * 100) / 100; };
export const isUrl = u => typeof u === 'string' && /^https:\/\/\S+\.\S+/i.test(u.trim());
const str = (v, max) => (typeof v === 'string' ? v.trim() : '').slice(0, max);

/**
 * Validate a daily report sent by ChatGPT or parsed from Slack.
 * body: { date, tasks: [{ start, end, project, task, outputs, outputType?, proofLinks?, fileNames? }] }
 * fileNames: names of files that came with the report (attached as proof to tasks that list them).
 * Returns { date, tasks, problems } — problems is a list of plain-English messages; empty means valid.
 */
export function validateReport(body, { fileNames = [], now = Date.now() } = {}) {
  const problems = [];
  const today = todayWAT(now);
  const date = str(body?.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) problems.push('date must be YYYY-MM-DD.');
  else if (date > today) problems.push(`date ${date} is in the future (today is ${today} WAT).`);
  else if (date < addDays(today, -35)) problems.push(`date ${date} is more than 35 days ago; ask a manager to add it.`);
  const raw = Array.isArray(body?.tasks) ? body.tasks : [];
  if (!raw.length) problems.push('add at least one task.');
  if (raw.length > 30) problems.push('a day can have at most 30 tasks.');
  const files = new Set(fileNames);
  const tasks = raw.slice(0, 30).map((t, i) => {
    const n = `Task ${i + 1}`;
    const start = pad(str(t?.start, 5)), end = pad(str(t?.end, 5));
    if (toMin(start) == null || toMin(end) == null) problems.push(`${n}: start and end must be times like 09:00.`);
    else if (toMin(end) <= toMin(start)) problems.push(`${n}: end time must be after start time.`);
    const project = str(t?.project, 120), task = str(t?.task, 500);
    if (!project) problems.push(`${n}: add the project or client.`);
    if (task.length < 10) problems.push(`${n}: describe what was done (at least 10 characters).`);
    const outputs = Number(t?.outputs);
    if (!Number.isInteger(outputs) || outputs < 0 || outputs > 500) problems.push(`${n}: outputs must be a whole number from 0 to 500.`);
    const links = (Array.isArray(t?.proofLinks) ? t.proofLinks : []).map(u => str(u, 2000)).filter(Boolean).slice(0, 5);
    links.filter(u => !isUrl(u)).forEach(u => problems.push(`${n}: proof link "${u.slice(0, 60)}" must start with https://`));
    const fileRefs = (Array.isArray(t?.fileNames) ? t.fileNames : []).map(f => str(f, 200)).filter(f => files.has(f));
    if (!links.filter(isUrl).length && !fileRefs.length) problems.push(`${n}: add proof of work (a link, or a screenshot for calls, WhatsApp and meetings).`);
    return { start, end, hours: spanH(start, end), project, task, outputs: Number.isInteger(outputs) ? outputs : 0, outputType: str(t?.outputType, 60), proofLinks: links.filter(isUrl), fileNames: fileRefs };
  });
  const sorted = tasks.filter(t => toMin(t.start) != null && toMin(t.end) > toMin(t.start)).slice().sort((a, b) => toMin(a.start) - toMin(b.start));
  for (let i = 1; i < sorted.length; i++) if (toMin(sorted[i].start) < toMin(sorted[i - 1].end)) problems.push(`times overlap: ${sorted[i - 1].start}–${sorted[i - 1].end} and ${sorted[i].start}–${sorted[i].end}.`);
  return { date, tasks, problems };
}

/** Problems for new tasks that overlap tasks already saved that day. */
export function overlapProblems(newTasks, existing) {
  const out = [];
  for (const t of newTasks) for (const e of existing) {
    if (!e.start || !e.end) continue;
    if (toMin(t.start) < toMin(e.end) && toMin(e.start) < toMin(t.end)) out.push(`${t.start}–${t.end} overlaps ${e.start}–${e.end} ("${(e.task || '').slice(0, 40)}"), already in the tracker.`);
  }
  return out;
}

export const median = xs => { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const band = ratio => ratio == null ? null : ratio >= 1.5 ? 5 : ratio >= 1.1 ? 4 : ratio >= 0.8 ? 3 : ratio >= 0.5 ? 2 : 1;

/** Roll entries up to one row per contractor per day (rejected entries left out). */
export function dayTotals(entries) {
  const days = new Map();
  for (const e of entries) {
    if (e.status === 'rejected') continue;
    const k = `${e.contractorId}|${e.date}`;
    const d = days.get(k) || { contractorId: e.contractorId, date: e.date, hours: 0, outputs: 0, provedHours: 0, tasks: [] };
    const h = Number(e.hours) || 0;
    d.hours += h; d.outputs += Number(e.outputs) || 0;
    if (isUrl(e.proofLink) || (e.proofFiles || []).length) d.provedHours += h;
    d.tasks.push(e); days.set(k, d);
  }
  return [...days.values()];
}

/**
 * Score each contractor-day on output volume and output per hour, compared with the team's
 * median over the baseline window. Needs at least 3 contractor-days in the baseline.
 */
export function scoreDays(targetDays, baselineDays) {
  const usable = baselineDays.filter(d => d.hours > 0);
  const enough = usable.length >= 3;
  const medPerDay = enough ? median(usable.map(d => d.outputs)) : null;
  const medPerHour = enough ? median(usable.map(d => d.outputs / d.hours)) : null;
  return targetDays.map(d => {
    const perHour = d.hours > 0 ? Math.round(d.outputs / d.hours * 100) / 100 : 0;
    const coverage = d.hours > 0 ? d.provedHours / d.hours : 0;
    const volumeScore = enough && medPerDay > 0 ? band(d.outputs / medPerDay) : null;
    const efficiencyScore = enough && medPerHour > 0 ? band(perHour / medPerHour) : null;
    const score = volumeScore && efficiencyScore ? Math.round((volumeScore + efficiencyScore) / 2) : null;
    const issues = [];
    if (coverage < 0.8) issues.push(`only ${Math.round(coverage * 100)}% of hours have proof`);
    if (d.hours > 10) issues.push(`${Math.round(d.hours * 10) / 10} h in one day`);
    if (d.outputs === 0 && d.hours >= 2) issues.push('no outputs recorded');
    const recommendation = score == null ? 'review' : score >= 3 && !issues.length ? 'approve' : 'review';
    return {
      contractorId: d.contractorId, date: d.date, month: d.date.slice(0, 7),
      hours: Math.round(d.hours * 100) / 100, outputs: d.outputs, outputsPerHour: perHour,
      proofCoverage: Math.round(coverage * 100) / 100,
      teamOutputsPerDay: medPerDay, teamOutputsPerHour: medPerHour == null ? null : Math.round(medPerHour * 100) / 100,
      volumeScore, efficiencyScore, score, issues, recommendation,
      baselineNote: enough ? null : 'Not enough team history yet (needs 3 logged days) to score.',
    };
  });
}

export function templateFeedback(s) {
  if (s.score == null) return `Logged ${s.hours} h and ${s.outputs} outputs. Scoring starts once the team has a few days of history.`;
  const vs = s.teamOutputsPerHour ? ` (team typical: ${s.teamOutputsPerHour}/h)` : '';
  let line = `${s.outputs} outputs in ${s.hours} h = ${s.outputsPerHour} per hour${vs}. Score ${s.score}/5.`;
  if (s.issues.length) line += ` To check: ${s.issues.join('; ')}.`;
  return line;
}

/**
 * Turn raw activity timestamps into time blocks, so ChatGPT never does time-zone maths or padding itself.
 * events: [{ at, source, what, link }] where `at` is an ISO time with zone, epoch seconds/ms, or a Slack ts ("1730912160.1234").
 * Meetings also carry `end` and `response`; they count for their scheduled time only when accepted or organised.
 * Activity less than `gap` minutes apart is one block; each block is padded by `padMin` either side, rounded to 5 minutes,
 * at least `minLen` minutes, kept inside the day, and blocks never overlap (touching ones are merged).
 */
export function epochMs(at) {
  if (typeof at === 'number') return at < 1e12 ? at * 1000 : at;
  const s = String(at || '').trim();
  if (/^\d{9,11}(\.\d+)?$/.test(s)) return Number(s) * 1000;
  if (/^\d{12,14}$/.test(s)) return Number(s);
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) return NaN; // no zone given: refuse rather than guess
  return Date.parse(s);
}
/**
 * Is this Zoom participant row the contractor? who: { emails: [], names: [] }.
 * Email wins. Without an email (guests, people not signed in), the row's name must contain every word of a
 * known name of two or more words. A first name alone never counts (two people can share it).
 */
const words = s => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) || [];
export function zoomRowMatches(row, who) {
  const email = String(row?.user_email || '').trim().toLowerCase();
  const emails = (who?.emails || []).map(e => String(e).trim().toLowerCase());
  if (email) return emails.includes(email);
  const have = new Set(words(row?.name));
  return (who?.names || []).some(n => { const w = words(n); return w.length >= 2 && w.every(x => have.has(x)); });
}

export function blocksFromEvents(date, events, { gap = 45, padMin = 15, minLen = 30 } = {}) {
  const fmt = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const skipped = [];
  const items = [];
  const spans = []; // [startMin, endMin, activity[]]
  const dayMin = ms => { const l = new Date(ms + TZ_OFFSET_MS); return { day: l.toISOString().slice(0, 10), min: l.getUTCHours() * 60 + l.getUTCMinutes(), time: l.toISOString().slice(11, 16) }; };
  for (const e of Array.isArray(events) ? events : []) {
    const ms = epochMs(e?.at);
    if (Number.isNaN(ms)) { skipped.push({ ...e, why: 'timestamp missing or has no time zone' }); continue; }
    const t = dayMin(ms);
    if (t.day !== date) { skipped.push({ ...e, why: `not on ${date} in Lagos time` }); continue; }
    const item = { min: t.min, time: t.time, source: e.source || '', what: String(e.what || '').slice(0, 200), link: isUrl(e.link) ? e.link.trim() : '' };
    if (e.end != null && e.end !== '') {
      // A meeting: counted for its scheduled time, only if the user accepted it or organised it.
      const resp = String(e.response || '').toLowerCase();
      if (!['accepted', 'organizer', 'organiser', 'attended', 'screenshot'].includes(resp)) { skipped.push({ ...e, why: resp ? `meeting ${resp}, not accepted` : 'meeting without a response (pass accepted or organizer)' }); continue; }
      const endMs = epochMs(e.end);
      if (Number.isNaN(endMs) || endMs <= ms) { skipped.push({ ...e, why: 'meeting end missing, has no time zone, or is before the start' }); continue; }
      const te = dayMin(endMs);
      const endMin = te.day === date ? te.min : 1439;
      spans.push([Math.floor(t.min / 5) * 5, Math.min(1439, Math.ceil(endMin / 5) * 5), [{ ...item, end: te.day === date ? te.time : '23:59', response: resp }]]);
      continue;
    }
    items.push(item);
  }
  items.sort((a, b) => a.min - b.min);
  const groups = [];
  for (const it of items) { const g = groups.at(-1); if (g && it.min - g.at(-1).min <= gap) g.push(it); else groups.push([it]); }
  for (const g of groups) {
    const start = Math.max(0, Math.floor((g[0].min - padMin) / 5) * 5);
    let end = Math.min(1439, Math.ceil((g.at(-1).min + padMin) / 5) * 5);
    if (end - start < minLen) end = Math.min(1439, start + minLen);
    spans.push([start, end, g]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const blocks = [];
  for (const [start, end, act] of spans) {
    const prev = blocks.at(-1);
    if (prev && start <= prev.endMin) { prev.endMin = Math.max(prev.endMin, end); prev.activity.push(...act); continue; }
    blocks.push({ startMin: start, endMin: end, activity: act.slice() });
  }
  for (const b of blocks) b.activity.sort((x, y) => x.min - y.min);
  return {
    date, timezone: 'Africa/Lagos (WAT, UTC+1)',
    blocks: blocks.map(b => ({ start: fmt(b.startMin), end: fmt(b.endMin), hours: Math.round((b.endMin - b.startMin) / 60 * 100) / 100,
      activity: b.activity.map(({ min, ...a }) => a), proofLinks: [...new Set(b.activity.map(a => a.link).filter(Boolean))] })),
    skipped,
  };
}

// File types accepted as proof: images, PDF, video, text/CSV and Office documents.
const OFFICE = { doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const BY_EXT = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', txt: 'text/plain', csv: 'text/csv', ...OFFICE };
const OK_MIME = new RegExp(`^(image/|video/|application/pdf$|text/plain$|text/csv$|${Object.values(OFFICE).map(m => m.replace(/\./g, '\.')).join('$|')}$)`);

/** The proof file's type: the given type if allowed, else worked out from the bytes or the file name. null if not allowed. */
export function proofMime(name, given, bytes) {
  const g = String(given || '').split(';')[0].trim().toLowerCase();
  if (OK_MIME.test(g)) return g;
  const b = bytes || Buffer.alloc(0), s = (i, n) => b.subarray(i, i + n).toString('latin1');
  if (s(0, 5) === '%PDF-') return 'application/pdf';
  if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (s(0, 4) === 'GIF8') return 'image/gif';
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'image/webp';
  if (s(4, 4) === 'ftyp') return /^(heic|heix|mif1)/.test(s(8, 4)) ? 'image/heic' : s(8, 2) === 'qt' ? 'video/quicktime' : 'video/mp4';
  const ext = (String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1];
  return BY_EXT[ext] || null;
}

/** The fixed confirmation table shown before saving: every task with its time slot, hours and proof. */
export function dayTable(report) {
  const cell = v => String(v ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  const tasks = (report.tasks || []).slice().sort((a, b) => (toMin(a.start) ?? 0) - (toMin(b.start) ?? 0));
  const total = Math.round(tasks.reduce((s, t) => s + (t.hours || 0), 0) * 100) / 100;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(report.date || '') ? new Date(report.date + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : report.date;
  const rows = tasks.map((t, i) => {
    const proof = [...(t.proofLinks || []).map((u, j) => `[link ${j + 1}](${u})`), ...(t.fileNames || []).map(() => 'screenshot')].join(', ') || 'none';
    return `| ${i + 1} | ${t.start || '?'}–${t.end || '?'} | ${t.hours || 0} | ${cell(t.project)} | ${cell(t.task)} | ${t.outputs ?? 0}${t.outputType ? ' ' + cell(t.outputType) : ''} | ${proof} |`;
  });
  return [`**${day}: ${tasks.length} task${tasks.length === 1 ? '' : 's'}, ${total} h**`, '',
    '| # | Time (WAT) | Hours | Project | What was done | Outputs | Proof |', '|---|---|---|---|---|---|---|', ...rows].join('\n');
}
