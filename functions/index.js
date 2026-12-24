// Alpha City Hours — server side (Cloud Functions for Firebase, 2nd gen).
//  /api/mcp                 MCP server for the ChatGPT plugin (tools: get_me, submit_daily_report)
//  /.well-known/*           OAuth discovery, so the plugin finds the sign-in by itself
//  /api/openapi.json        Action schema for a custom GPT (older route, still works)
//  /api/oauth/*             Sign-in for ChatGPT (each contractor signs in once with Google)
//  /api/reports             ChatGPT sends a day's tasks here
//  /api/me                  Who am I + hours this week (for the GPT)
//  /api/admin/*             Managers: run scoring or Slack import now
// Scheduled: nightly scoring, Slack report import, Slack reminders.
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { defineSecret, defineString } from 'firebase-functions/params';
import { logger } from 'firebase-functions/v2';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import express from 'express';
import crypto from 'node:crypto';
import { validateReport, overlapProblems, dayTotals, scoreDays, templateFeedback, todayWAT, addDays, weekStart, dow, isUrl, blocksFromEvents, epochMs, zoomRowMatches, proofMime, dayTable } from './lib.js';
import { monthOK } from './audit-core.js';
import { AUDIT_TOOLS, callAuditTool, AuditError, loadMonth, weekSummary, lastMonday } from './audit-service.js';
import { TOOLS as WORK_TOOLS, dayWindow, lagosDate, personIndex, matchPerson, actorKey, parseAccounts, teamsOf, toolsOf, summarise, slackText, collectDrive, collectGithub, collectAsana, collectFigma, collectAirtable } from './work.js';

initializeApp();
const db = getFirestore();
const REGION = 'europe-west1';

// ---- configuration (set at deploy; see README) ----
const OAUTH_CLIENT_ID = defineString('OAUTH_CLIENT_ID', { default: 'alpha-city-gpt' });
const OAUTH_CLIENT_SECRET = defineSecret('OAUTH_CLIENT_SECRET');
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');   // "none" to switch off AI parsing/feedback
const OPENAI_MODEL = defineString('OPENAI_MODEL', { default: 'gpt-4o-mini' });
const SLACK_BOT_TOKEN = defineSecret('SLACK_BOT_TOKEN'); // "none" to switch off Slack
const SLACK_CHANNEL_ID = defineString('SLACK_CHANNEL_ID', { default: '' });
const SLACK_REMINDER_CHANNEL = defineString('SLACK_REMINDER_CHANNEL', { default: 'hours_tracking' });
const SLACK_CLIENT_ID = defineString('SLACK_CLIENT_ID', { default: '' }); // the Slack app's Client ID; empty = "Connect Slack" (DM huddles) off
const SLACK_CLIENT_SECRET = defineSecret('SLACK_CLIENT_SECRET');
const APP_URL = defineString('APP_URL', { default: '' }); // e.g. https://hours.yourcompany.com
const MEET_ADMIN_EMAIL = defineString('MEET_ADMIN_EMAIL', { default: '' }); // a twolions Workspace admin; empty = Meet attendance check off
const ZOOM_ACCOUNT_ID = defineString('ZOOM_ACCOUNT_ID', { default: '' }); // empty = Zoom attendance check off
const ZOOM_CLIENT_ID = defineString('ZOOM_CLIENT_ID', { default: '' });
const ZOOM_CLIENT_SECRET = defineSecret('ZOOM_CLIENT_SECRET'); // "none" to switch off
// Team work from the company's tools (see work.js). Each tool is off until its settings are filled in;
// a secret set to "none" also means off.
const WORK_DRIVE = defineString('WORK_DRIVE', { default: '' }); // "on" = read Drive create/edit/upload from the Workspace audit log (uses MEET_ADMIN_EMAIL's delegation)
const GITHUB_ORG = defineString('GITHUB_ORG', { default: 'twolionsco' });
const GITHUB_APP_ID = defineString('GITHUB_APP_ID', { default: '' }); // with GITHUB_INSTALLATION_ID: GITHUB_KEY is the app's private key; without: a token
const GITHUB_INSTALLATION_ID = defineString('GITHUB_INSTALLATION_ID', { default: '' });
const GITHUB_KEY = defineSecret('GITHUB_KEY');
const ASANA_TOKEN = defineSecret('ASANA_TOKEN');
const ASANA_WORKSPACE_ID = defineString('ASANA_WORKSPACE_ID', { default: '' }); // empty = the token's first workspace
const FIGMA_TOKEN = defineSecret('FIGMA_TOKEN');
const FIGMA_TEAM_IDS = defineString('FIGMA_TEAM_IDS', { default: '' }); // comma-separated team IDs (figma.com/files/<org>/team/<id>), or folder:<id> for one folder
const AIRTABLE_TOKEN = defineSecret('AIRTABLE_TOKEN');
const AIRTABLE_BASE_IDS = defineString('AIRTABLE_BASE_IDS', { default: '' }); // comma-separated; empty = every base the token can see
const WORK_SUMMARY_CHANNEL = defineString('WORK_SUMMARY_CHANNEL', { default: '' }); // channel ID or name for the Monday post; empty = off
const AUDIT_SHEET_ID = defineString('AUDIT_SHEET_ID', { default: '' }); // Google Sheet for Bradford's weekly audit and monthly payroll reports, shared (Editor) with the functions' service account; empty = reports stay in the dashboard only
const DAILY_UPDATES = defineString('DAILY_UPDATES', { default: 'on' }); // "off" stops the 21:00 daily update posts in SLACK_REMINDER_CHANNEL
const on = v => { const x = (v || '').trim(); return x && x !== 'none' ? x : ''; };

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rand = () => crypto.randomBytes(32).toString('base64url');
const lower = e => (e || '').trim().toLowerCase();

async function contractorFor(email) {
  const m = await db.doc(`members/${lower(email)}`).get();
  if (!m.exists) return null;
  const id = m.data().contractorId;
  const r = await db.doc(`roster/${id}`).get();
  if (!r.exists || r.data().active === false) return null;
  return { id, ...r.data() };
}
const isManager = async email => (await db.doc(`managers/${lower(email)}`).get()).exists;

// ---- entries ----
async function entriesFor({ contractorId, date, month, from, to }) {
  let q = db.collection('entries');
  if (contractorId) q = q.where('contractorId', '==', contractorId);
  if (date) q = q.where('date', '==', date);
  if (month) q = q.where('month', '==', month);
  const snap = await q.get();
  let rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  if (from) rows = rows.filter(e => e.date >= from);
  if (to) rows = rows.filter(e => e.date <= to);
  return rows;
}

async function storeProofFile({ contractorId, name, mime, bytes }) {
  const type = proofMime(name, mime, bytes);
  if (!type) throw new Error(`${name}: file type ${mime || 'unknown'} not allowed (use images, PDF, Word, Excel, PowerPoint, video or text)`);
  mime = type;
  if (bytes.length > 20 * 1024 * 1024) throw new Error(`${name}: over 20 MB`);
  const bucket = getStorage().bucket();
  const safe = (name || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
  const path = `proofs/imported/${contractorId}/${Date.now()}-${safe}`;
  const token = crypto.randomUUID();
  await bucket.file(path).save(bytes, { contentType: mime, metadata: { metadata: { firebaseStorageDownloadTokens: token } } });
  const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  return { id: path, url, name: safe, type: mime };
}

async function fetchBytes(url, headers = {}) {
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > 20 * 1024 * 1024) throw new Error('over 20 MB');
  return { bytes: Buffer.from(await res.arrayBuffer()), mime: (res.headers.get('content-type') || '').split(';')[0] };
}

/**
 * Save a validated day for a contractor. Earlier drafts from the same source for that day are replaced,
 * so re-sending a corrected report doesn't duplicate tasks. Returns { saved, hours } or throws { problems }.
 */
async function saveDay({ contractor, report, files, source }) {
  const existing = (await entriesFor({ contractorId: contractor.id, date: report.date })).filter(e => e.status !== 'rejected');
  const replaceable = existing.filter(e => e.source === source && e.status === 'draft');
  const keep = existing.filter(e => !replaceable.includes(e));
  const problems = overlapProblems(report.tasks, keep);
  if (problems.length) throw { problems };
  const batch = db.batch();
  replaceable.forEach(e => batch.delete(db.doc(`entries/${e.id}`)));
  const now = new Date().toISOString();
  for (const t of report.tasks) {
    const ref = db.collection('entries').doc();
    batch.set(ref, {
      contractorId: contractor.id, date: report.date, month: report.date.slice(0, 7),
      start: t.start, end: t.end, hours: t.hours, project: t.project, task: t.task,
      outputs: t.outputs, outputType: t.outputType || '',
      proofLink: t.proofLinks[0] || '', proofLinks: t.proofLinks,
      proofFiles: t.fileNames.map(n => files[n]).filter(Boolean),
      status: 'draft', reason: '', submittedAt: null, source, createdAt: now,
    });
  }
  await batch.commit();
  return { saved: report.tasks.length, hours: Math.round(report.tasks.reduce((s, t) => s + t.hours, 0) * 100) / 100, replaced: replaceable.length };
}

// ---- OpenAI (optional) ----
async function openai(messages, { json = false } = {}) {
  const key = on(OPENAI_API_KEY.value()); if (!key) return null;
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: OPENAI_MODEL.value(), messages, temperature: 0.2, ...(json ? { response_format: { type: 'json_object' } } : {}) }),
  });
  if (!res.ok) { logger.warn('OpenAI error', res.status, await res.text()); return null; }
  const out = (await res.json()).choices?.[0]?.message?.content || '';
  if (!json) return out.trim();
  try { return JSON.parse(out); } catch { return null; }
}

// ---- Slack (optional) ----
async function slack(method, body = {}, token = on(SLACK_BOT_TOKEN.value()), { deadline = Infinity } = {}) {
  if (!token) return null;
  // Form-encoded: every Slack method accepts it (several read methods reject JSON bodies).
  const form = new URLSearchParams(Object.entries(body).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]));
  let res;
  for (let tries = 0; ; tries++) { // Slack rate limits: wait as told, a few times
    res = await fetch(`https://slack.com/api/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    const wait = Math.min(20, Number(res.headers.get('retry-after')) || 2) * 1000;
    if (res.status !== 429 || tries >= 3 || Date.now() + wait > deadline) break;
    await new Promise(r => setTimeout(r, wait));
  }
  const data = await res.json();
  if (!data.ok) logger.warn('Slack error', method, data.error);
  return data;
}
async function slackMention(email) {
  const r = await slack('users.lookupByEmail', { email }).catch(() => null);
  return r?.ok ? `<@${r.user.id}>` : null;
}

/**
 * One person's Slack messages on a Lagos date, from every channel the tracker's bot has been added to
 * (thread replies included). Returns { messages: [{ time, channel, text, link }] } or { note }.
 */
async function slackActivity(email, date) {
  if (!on(SLACK_BOT_TOKEN.value())) return { note: "Slack isn't connected to the tracker yet. Use the user's Slack plugin if it works, otherwise ask the user." };
  const who = await slack('users.lookupByEmail', { email });
  if (!who?.ok) return { note: `No Slack account found for ${email}.` };
  const uid = who.user.id;
  const team = await slack('auth.test');
  const host = (team?.url || '').replace(/\/$/, '');
  const startUtc = Date.parse(`${date}T00:00:00+01:00`) / 1000, endUtc = startUtc + 86400;
  const chans = []; let cursor;
  do {
    const r = await slack('users.conversations', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor });
    if (!r?.ok) break;
    chans.push(...r.channels); cursor = r.response_metadata?.next_cursor;
  } while (cursor && chans.length < 200);
  const out = []; let threads = 0;
  const add = (c, m) => out.push({
    ts: Number(m.ts), time: new Date(Number(m.ts) * 1000).toLocaleTimeString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit' }),
    channel: `#${c.name}`, text: (m.text || '').replace(/\s+/g, ' ').slice(0, 240) + (m.files?.length ? ` [${m.files.length} file(s)]` : ''),
    link: host ? `${host}/archives/${c.id}/p${m.ts.replace('.', '')}${m.thread_ts && m.thread_ts !== m.ts ? `?thread_ts=${m.thread_ts}&cid=${c.id}` : ''}` : '',
  });
  for (const c of chans.slice(0, 80)) {
    const h = await slack('conversations.history', { channel: c.id, oldest: startUtc, latest: endUtc, limit: 200, inclusive: true });
    if (!h?.ok) continue;
    for (const m of h.messages || []) {
      if (m.user === uid && !m.subtype) add(c, m);
      if (m.reply_count && threads < 40) {
        threads++;
        const t = await slack('conversations.replies', { channel: c.id, ts: m.ts, oldest: startUtc, latest: endUtc, limit: 200 });
        (t?.messages || []).filter(x => x.ts !== m.ts && x.user === uid && Number(x.ts) >= startUtc && Number(x.ts) < endUtc).forEach(x => add(c, x));
      }
    }
  }
  out.sort((a, b) => a.ts - b.ts);
  return { date, slackUser: who.user.real_name || who.user.name, channelsChecked: Math.min(chans.length, 80), count: out.length,
    messages: out.slice(0, 150).map(({ ts, ...m }) => m),
    ...(out.length ? {} : { note: 'No messages from this user on that date in the channels the Alpha City Hours bot is in. Direct messages are not included.' }) };
}

/**
 * Slack huddles the person joined on a Lagos date, in channels the bot is in.
 * Slack keeps each huddle's start, end and who joined, but not when each person joined or left,
 * so a huddle counts for its full length. Huddles still running are left out.
 */
async function slackHuddles(contractor, date) {
  const who = await slack('users.lookupByEmail', { email: contractor.email });
  if (!who?.ok) return [];
  const uid = who.user.id;
  const host = ((await slack('auth.test'))?.url || '').replace(/\/$/, '');
  const startUtc = Date.parse(`${date}T00:00:00+01:00`) / 1000, endUtc = startUtc + 86400;
  const list = async (types, token) => {
    const chans = []; let cursor;
    do {
      const r = await slack('users.conversations', { types, exclude_archived: true, limit: 200, cursor }, token);
      if (!r?.ok) break;
      chans.push(...r.channels); cursor = r.response_metadata?.next_cursor;
    } while (cursor && chans.length < 1000);
    return chans;
  };
  const found = new Map(); // by huddle id, so a huddle seen twice counts once
  let roomsSeen = 0, skipped = 0;
  // Slack slows down when many conversations are read at once. Stop after 40 s and log with what was found,
  // so the day still saves (the whole call must finish within the 2-minute limit).
  const deadline = Date.now() + 40e3;
  const active = new Set(); // DMs with any message that day: checked first next time
  const scan = async (c, token, label) => {
    if (Date.now() > deadline) { skipped++; return; }
    const h = await slack('conversations.history', { channel: c.id, oldest: startUtc, latest: endUtc, limit: 200, inclusive: true }, token, { deadline });
    if (h?.ok === false && h.error === 'ratelimited') { skipped++; return; }
    if (h?.messages?.length) active.add(c.id);
    for (const m of h?.messages || []) {
      const room = m.room; if (!room) continue;
      roomsSeen++;
      const people = [...(room.participant_history || []), ...(room.participants || [])];
      const s = Number(room.date_start), e = Number(room.date_end);
      if (!people.includes(uid) || !s || !e || e <= s) continue;
      found.set(room.id || `${c.id}:${m.ts}`, { join: new Date(s * 1000).toISOString(), leave: new Date(e * 1000).toISOString(), minutes: Math.round((e - s) / 60),
        title: `Slack huddle ${label}`, link: host ? `${host}/archives/${c.id}/p${m.ts.replace('.', '')}` : '' });
    }
  };
  const channels = (await list('public_channel,private_channel')).slice(0, 80);
  for (const c of channels) await scan(c, undefined, `in #${c.name}`);
  // Direct-message huddles: only for people who pressed "Connect Slack" (their own token, DM read access).
  const own = await db.doc(`slackUsers/${contractor.id}`).get();
  const stats = { channels: channels.length, dmConnected: own.exists, dmsListed: 0, dmsScanned: 0 };
  const known = new Set(own.exists ? own.data().activeDms || [] : []);
  if (own.exists && own.data().userId === uid) {
    const tok = own.data().token;
    // Check every DM: team DMs (roster and managers) first, then group DMs, then the rest, most recently updated first.
    // Capped at 600 so a very large Slack account can't time out the call.
    const team = new Set();
    const emails = [...(await db.collection('roster').get()).docs.map(d => d.data().email), ...(await db.collection('managers').get()).docs.map(d => d.id)];
    for (const e of [...new Set(emails.filter(Boolean).map(lower))]) { const r = await slack('users.lookupByEmail', { email: e }); if (r?.ok) team.add(r.user.id); }
    const all = (await list('im,mpim', tok)).filter(c => !c.is_user_deleted);
    const rank = c => (known.has(c.id) ? 0 : team.has(c.user) ? 1 : c.is_mpim ? 2 : 3);
    const dms = all.sort((a, b) => rank(a) - rank(b) || (Number(b.updated) || 0) - (Number(a.updated) || 0)).slice(0, 600);
    stats.dmsListed = all.length; stats.dmsScanned = dms.length; stats.teamDms = all.filter(c => team.has(c.user)).length;
    for (let i = 0; i < dms.length && Date.now() < deadline; i += 8) await Promise.all(dms.slice(i, i + 8).map(c => scan(c, tok, c.is_mpim ? 'in a group DM' : 'in a DM')));
    const keep = [...new Set([...active].filter(id => dms.some(c => c.id === id)).concat([...known]))].slice(0, 150);
    if (active.size) await own.ref.set({ activeDms: keep }, { merge: true }).catch(e => logger.warn('activeDms save failed', e.message));
  }
  stats.skippedForTime = skipped;
  logger.info('slack huddles', { contractorId: contractor.id, date, ...stats, huddleRecordsSeen: roomsSeen, counted: found.size });
  return [...found.values()].sort((a, b) => a.join.localeCompare(b.join));
}

// "Connect Slack": each person lets the tracker read huddle records in their own DMs. Slack's DM permission covers
// messages too, but the tracker only reads huddle start, end and who joined; it never stores message text.
const SLACK_USER_SCOPES = 'im:read,im:history,mpim:read,mpim:history';
const slackRedirect = req => `${base(req)}/api/slack/callback`;
async function slackConnectUrl(contractor, trackerUrl) {
  if (!SLACK_CLIENT_ID.value()) return null;
  const state = rand();
  await db.doc(`slackStates/${sha(state)}`).set({ contractorId: contractor.id, email: contractor.email, expiresAt: Date.now() + 3600e3 });
  return `https://slack.com/oauth/v2/authorize?${new URLSearchParams({ client_id: SLACK_CLIENT_ID.value(), user_scope: SLACK_USER_SCOPES, redirect_uri: `${trackerUrl}/api/slack/callback`, state })}`;
}
const page = (title, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;line-height:1.5"><h1 style="font-size:1.4rem">${title}</h1><p>${text}</p></body>`;

// ---- scoring ----
async function runScoring(dates) {
  const results = [];
  for (const date of dates) {
    const baseline = dayTotals(await entriesFor({ from: addDays(date, -14), to: addDays(date, -1) }).then(rows => rows.filter(e => e.status === 'approved' || e.status === 'submitted')));
    const target = dayTotals((await entriesFor({ date })).filter(e => e.status !== 'rejected'));
    const scored = scoreDays(target, baseline);
    for (const s of scored) {
      const tasks = target.find(d => d.contractorId === s.contractorId).tasks;
      let feedback = null;
      if (s.score != null) {
        feedback = await openai([
          { role: 'system', content: 'You give short, fair, specific feedback to an hourly contractor at Alpha City about one day of work. Two sentences max. Focus on output volume and output per hour versus the team typical rate, and proof gaps. Never mention pay, salary or rates. Plain English, no emoji.' },
          { role: 'user', content: JSON.stringify({ metrics: s, tasks: tasks.map(t => ({ time: `${t.start}-${t.end}`, project: t.project, task: t.task, outputs: t.outputs, outputType: t.outputType })) }) },
        ]).catch(() => null);
      }
      const doc = { ...s, feedback: feedback || templateFeedback(s), scoredAt: new Date().toISOString() };
      await db.doc(`scores/${s.contractorId}_${s.date}`).set(doc);
      results.push(doc);
    }
  }
  return results;
}

// ---- Slack report import ----
const REPORT_PROMPT = (today) => `You turn a contractor's Slack daily work report into JSON for a timesheet.
Today is ${today} (Africa/Lagos). Return {"isReport": boolean, "date": "YYYY-MM-DD", "tasks": [{"start":"HH:MM","end":"HH:MM","project":"","task":"","outputs":0,"outputType":"","proofLinks":[]}]}.
Only set isReport true if the message describes work done with times. Use 24-hour times. "outputs" is how many concrete things were produced (emails sent, candidates screened, calls made, documents written). Copy any https links mentioned for a task into its proofLinks. Never invent tasks, times or links.`;

async function runSlackImport() {
  const channel = SLACK_CHANNEL_ID.value();
  if (!on(SLACK_BOT_TOKEN.value()) || !channel || !on(OPENAI_API_KEY.value())) return { skipped: 'Slack import needs SLACK_BOT_TOKEN, SLACK_CHANNEL_ID and OPENAI_API_KEY' };
  const stateRef = db.doc('slackState/main');
  const state = (await stateRef.get()).data() || {};
  const oldest = state.lastTs || String(Math.floor(Date.now() / 1000) - 86400);
  const hist = await slack('conversations.history', { channel, oldest, limit: 100 });
  if (!hist?.ok) return { error: hist?.error || 'history failed' };
  const msgs = (hist.messages || []).filter(m => !m.subtype && !m.bot_id && (m.text || '').length > 20).sort((a, b) => Number(a.ts) - Number(b.ts));
  let last = oldest, handled = 0;
  for (const m of msgs) {
    last = m.ts;
    const info = await slack('users.info', { user: m.user });
    const email = info?.user?.profile?.email;
    const contractor = email && await contractorFor(email);
    if (!contractor) continue;
    const today = todayWAT();
    const parsed = await openai([{ role: 'system', content: REPORT_PROMPT(today) }, { role: 'user', content: m.text }], { json: true });
    if (!parsed?.isReport) continue;
    // Files attached to the Slack message become proof for every task that has no link.
    const files = {}; const names = [];
    for (const f of m.files || []) {
      try {
        const { bytes, mime } = await fetchBytes(f.url_private_download || f.url_private, { Authorization: `Bearer ${on(SLACK_BOT_TOKEN.value())}` });
        const stored = await storeProofFile({ contractorId: contractor.id, name: f.name, mime: f.mimetype || mime, bytes });
        files[stored.name] = stored; names.push(stored.name);
      } catch (e) { logger.warn('Slack file skipped', e.message); }
    }
    (parsed.tasks || []).forEach(t => { if (!(t.proofLinks || []).some(isUrl)) t.fileNames = names; });
    const report = validateReport(parsed, { fileNames: names });
    let reply;
    if (report.problems.length) reply = `I couldn't log this yet:\n• ${report.problems.join('\n• ')}\nPlease post a corrected report, or log it in the tracker.`;
    else {
      try { const r = await saveDay({ contractor, report, files, source: 'slack' }); reply = `Logged ${r.saved} task${r.saved > 1 ? 's' : ''} (${r.hours} h) for ${report.date} as drafts. Check them and press Submit week in the tracker by Monday 12:00 WAT.`; }
      catch (e) { reply = `I couldn't log this yet:\n• ${(e.problems || [e.message]).join('\n• ')}`; }
    }
    await slack('chat.postMessage', { channel, thread_ts: m.ts, text: reply });
    handled++;
  }
  await stateRef.set({ lastTs: last, ranAt: new Date().toISOString() }, { merge: true });
  return { handled };
}

// ---- reminders (hours only, never pay) ----
async function activeRoster() {
  const snap = await db.collection('roster').get();
  return snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(r => r.active !== false);
}
/**
 * Weekday nudge at 17:00 and 18:00 WAT: a private Slack DM to each active person with nothing logged today.
 * Skipped: anyone with remind: false on their roster record, and test accounts (roster id "test-...") unless they have remind: true.
 * only: send to that one roster id now, whatever they have logged (for testing). dryRun: list who would get it, send nothing.
 */
async function runDailyNudge(kind, { dryRun = false, only = null } = {}) {
  if (!on(SLACK_BOT_TOKEN.value())) return { skipped: 'Slack not configured' };
  const today = todayWAT();
  if (!only && (dow(today) === 0 || dow(today) === 6)) return { skipped: 'weekend' };
  const roster = (await activeRoster()).filter(r => r.email && (only ? r.id === only : (r.remind === true || (!r.id.startsWith('test-') && r.remind !== false))));
  if (only && !roster.length) return { skipped: `${only} is not an active roster id with an email` };
  const logged = new Set((await entriesFor({ date: today })).filter(e => e.status !== 'rejected').map(e => e.contractorId));
  const missing = only ? roster : roster.filter(r => !logged.has(r.id));
  const appUrl = APP_URL.value();
  const how = `In ChatGPT, open Alpha City Hours and say "log my day"${appUrl ? `, or add it in the tracker: ${appUrl}` : '.'}`;
  const sent = [], failed = [];
  for (const r of missing) {
    const first = String(r.name || '').split(/\s+/)[0] || 'there';
    const text = kind === 'final'
      ? `Hi ${first}, last reminder for today: you haven't logged your hours for ${today} yet. ${how}`
      : `Hi ${first}, quick reminder to log your day before you sign off (nothing logged for ${today} yet). ${how}`;
    if (dryRun) { sent.push(r.id); continue; }
    try {
      const u = await slack('users.lookupByEmail', { email: r.email });
      if (!u?.ok) throw new Error(u?.error || 'not found in Slack');
      const m = await slack('chat.postMessage', { channel: u.user.id, text });
      if (!m?.ok) throw new Error(m?.error || 'post failed');
      sent.push(r.id);
    } catch (e) { failed.push(`${r.id}: ${e.message}`); }
  }
  const out = { kind, date: today, people: roster.length, logged: roster.length - missing.length, reminded: sent, failed, dryRun };
  logger.info('daily nudge', out);
  return out;
}

// Channel for the weekly reminders: a channel ID, or a name the bot is in (default #hours_tracking).
async function reminderChannel() {
  const want = String(SLACK_REMINDER_CHANNEL.value() || '').replace(/^#/, '').trim();
  if (!want || /^[CG][A-Z0-9]{8,}$/.test(want)) return want;
  let cursor = '';
  do {
    const r = await slack('users.conversations', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: 200, cursor });
    const c = (r?.channels || []).find(x => x.name === want);
    if (c) return c.id;
    cursor = r?.response_metadata?.next_cursor || '';
  } while (cursor);
  return '';
}

/**
 * Weekly posts in #hours_tracking (Mary Jane's rules). Contractors only: managers and test accounts are left out.
 *   friday  16:00  fewer than 3 different days logged this week -> tag each one
 *   monday  09:00  nothing submitted for last week (drafts don't count) -> tag each one
 *   summary Mon 08:00  last week's hours logged / submitted / approved, by person and by project. Never pay or rates.
 * dryRun returns the text without posting.
 */
async function runReminder(kind, { dryRun = false } = {}) {
  if (!on(SLACK_BOT_TOKEN.value())) return { skipped: 'Slack not configured' };
  const channel = await reminderChannel();
  if (!channel) return { skipped: `bot is not in #${SLACK_REMINDER_CHANNEL.value()}` };
  const today = todayWAT();
  const mgrs = new Set((await db.collection('managers').get()).docs.map(d => lower(d.id)));
  // logsHours: false = on the roster only for team work tracking (salaried staff): no hours reminders or hours summary line.
  const roster = (await activeRoster()).filter(r => !r.id.startsWith('test-') && !r.id.startsWith('mgr-') && !mgrs.has(lower(r.email || '')) && r.logsHours !== false);
  const tag = async r => (r.email && await slackMention(r.email)) || r.name;
  const appUrl = APP_URL.value();
  const h = n => Math.round(n * 10) / 10;
  const sum = es => h(es.reduce((s, e) => s + (Number(e.hours) || 0), 0));
  let text = null;
  if (kind === 'friday') {
    const ws = weekStart(today); const rows = await entriesFor({ from: ws, to: addDays(ws, 6) });
    const behind = roster.filter(r => new Set(rows.filter(e => e.contractorId === r.id && e.status !== 'rejected').map(e => e.date)).size < 3);
    if (behind.length) text = `Reminder: fewer than 3 days logged this week (Mon ${ws} to Sun ${addDays(ws, 6)}). Please log your hours; the week is due Monday 12:00 WAT. ${(await Promise.all(behind.map(tag))).join(', ')}${appUrl ? `\n${appUrl}` : ''}`;
  }
  if (kind === 'monday') {
    const ws = weekStart(addDays(today, -7)); const rows = await entriesFor({ from: ws, to: addDays(ws, 6) });
    const behind = roster.filter(r => !rows.some(e => e.contractorId === r.id && (e.status === 'submitted' || e.status === 'approved')));
    if (behind.length) text = `Final reminder: nothing submitted yet for last week (Mon ${ws} to Sun ${addDays(ws, 6)}). It's due today at 12:00 WAT: check your entries and press Submit week. ${(await Promise.all(behind.map(tag))).join(', ')}${appUrl ? `\n${appUrl}` : ''}`;
  }
  if (kind === 'tuesday') { // not scheduled (Mary Jane asked for no manager tags); kept so it can be switched back on
    const rows = await entriesFor({ from: addDays(today, -35), to: today });
    const pending = rows.filter(e => e.status === 'submitted');
    if (pending.length) {
      const people = new Set(pending.map(e => e.contractorId)).size;
      const tags = (await Promise.all([...mgrs].map(slackMention))).filter(Boolean).join(' ');
      text = `${tags} ${pending.length} entries (${sum(pending)} h) from ${people} ${people > 1 ? 'people' : 'person'} are waiting for approval. Deadline Wed 17:00 WAT.`.trim();
    }
  }
  if (kind === 'summary') {
    const ws = weekStart(addDays(today, -7));
    const ids = new Set(roster.map(r => r.id));
    const rows = (await entriesFor({ from: ws, to: addDays(ws, 6) })).filter(e => e.status !== 'rejected' && ids.has(e.contractorId));
    const sent = es => es.filter(e => e.status === 'submitted' || e.status === 'approved');
    const people = roster.map(r => { const mine = rows.filter(e => e.contractorId === r.id);
      return `• ${r.name}: ${sum(mine)} h logged, ${sum(sent(mine))} h submitted, ${sum(mine.filter(e => e.status === 'approved'))} h approved`; });
    const byProject = {}; rows.forEach(e => { const k = String(e.project || 'No project').trim() || 'No project'; (byProject[k] = byProject[k] || []).push(e); });
    const projects = Object.entries(byProject).sort((a, b) => sum(b[1]) - sum(a[1])).map(([k, es]) => `• ${k}: ${sum(es)} h`);
    text = `Week of ${ws} to ${addDays(ws, 6)}: ${sum(rows)} h logged, ${sum(sent(rows))} h submitted, ${sum(rows.filter(e => e.status === 'approved'))} h approved\n\nBy person\n${people.join('\n')}\n\nBy project\n${projects.join('\n') || '• Nothing logged'}`;
  }
  if (text && !dryRun) await slack('chat.postMessage', { channel, text });
  return { kind, posted: !!text && !dryRun, text };
}

/**
 * Daily updates in #hours_tracking (SLACK_REMINDER_CHANNEL): one message per person with what they logged that day,
 * from the tracker (ChatGPT, manual or Slack entries). Re-running a day edits the same messages instead of posting again.
 * Hours and tasks only, never pay or rates. dryRun returns the texts without posting.
 */
async function runDailyUpdates(date, { dryRun = false } = {}) {
  if (lower(DAILY_UPDATES.value()) === 'off') return { skipped: 'DAILY_UPDATES is off' };
  if (!dryRun && !on(SLACK_BOT_TOKEN.value())) return { skipped: 'Slack not configured' };
  const channel = dryRun ? '' : await reminderChannel();
  if (!dryRun && !channel) return { skipped: `bot is not in #${SLACK_REMINDER_CHANNEL.value()}` };
  const roster = (await activeRoster()).filter(r => !r.id.startsWith('test-'));
  const rows = (await entriesFor({ date })).filter(e => e.status !== 'rejected');
  const label = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const out = [];
  for (const r of roster) {
    const mine = rows.filter(e => e.contractorId === r.id).sort((a, b) => String(a.start).localeCompare(String(b.start)));
    if (!mine.length) continue;
    const hours = Math.round(mine.reduce((s, e) => s + (Number(e.hours) || 0), 0) * 10) / 10;
    const who = (r.email && !dryRun && await slackMention(r.email)) || r.name;
    const proof = e => (e.proofLinks || [e.proofLink]).find(isUrl);
    const lines = mine.map(e => `• ${e.start}–${e.end} ${e.project ? `${e.project}: ` : ''}${e.task}${e.outputs ? ` (${e.outputs}${e.outputType ? ` ${e.outputType}` : ''})` : ''}${proof(e) ? ` <${proof(e)}|proof>` : ''}`);
    const text = `Daily update: ${who}, ${label} (${hours} h${r.team ? `, ${r.team}` : ''})\n${lines.join('\n')}`;
    if (dryRun) { out.push({ id: r.id, text }); continue; }
    const ref = db.doc(`dailyPosts/${date}_${r.id}`); const prev = await ref.get();
    const m = prev.exists ? await slack('chat.update', { channel: prev.data().channel, ts: prev.data().ts, text }) : await slack('chat.postMessage', { channel, text, unfurl_links: false });
    if (m?.ok && !prev.exists) await ref.set({ channel: m.channel, ts: m.ts, postedAt: new Date().toISOString() });
    out.push({ id: r.id, ok: !!m?.ok, error: m?.ok ? undefined : m?.error });
  }
  logger.info('daily updates', { date, people: out.length, dryRun });
  return { date, dryRun, posts: out };
}

// ---- HTTP API ----
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
const base = req => on(APP_URL.value()) || `https://${req.get('x-forwarded-host') || req.get('host')}`;
// Codes are only ever delivered back to ChatGPT.
const allowedRedirect = uri => { try { const u = new URL(uri); return u.protocol === 'https:' && ['chat.openai.com', 'chatgpt.com'].includes(u.hostname); } catch { return false; } };
const sameSecret = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const pkce = verifier => crypto.createHash('sha256').update(verifier).digest('base64url');

// Two kinds of client: the fixed one typed into a custom GPT action, and the ones a ChatGPT plugin
// registers for itself (oauthClients/<id>). A registered client must use its registered redirect.
// A third kind: the client ID is an https address on an OpenAI host that serves the client's own
// metadata (MCP "client ID metadata document"). It is a public client, so PKCE is required.
const openaiHost = h => ['chatgpt.com', 'openai.com'].some(d => h === d || h.endsWith(`.${d}`));
async function metadataClient(id) {
  let u; try { u = new URL(id); } catch { return null; }
  if (u.protocol !== 'https:' || !openaiHost(u.hostname)) return null;
  try {
    const res = await fetch(u, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) { logger.warn('client metadata fetch failed', id, res.status); return null; }
    const doc = await res.json();
    if (doc.client_id !== id || !Array.isArray(doc.redirect_uris)) { logger.warn('client metadata invalid', id); return null; }
    return { id, redirect_uris: doc.redirect_uris, secretHash: null, name: doc.client_name || 'ChatGPT' };
  } catch (e) { logger.warn('client metadata error', id, e.message); return null; }
}

async function clientFor(id) {
  if (id && id === OAUTH_CLIENT_ID.value()) return { id, fixed: true };
  if (/^https:\/\//.test(id || '')) return metadataClient(id);
  if (!/^cid_[\w-]{16,}$/.test(id || '')) return null;
  const s = await db.doc(`oauthClients/${id}`).get();
  return s.exists ? { id, ...s.data() } : null;
}
const redirectOk = (client, uri) => !!client && allowedRedirect(uri) && (client.fixed || (client.redirect_uris || []).includes(uri));

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---- OAuth discovery, so a ChatGPT plugin can find the sign-in by itself ----
function authServerMeta(req) {
  const b = base(req);
  return {
    issuer: b, authorization_endpoint: `${b}/api/oauth/authorize`, token_endpoint: `${b}/api/oauth/token`, registration_endpoint: `${b}/api/oauth/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'], scopes_supported: ['timesheet'],
    client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
  };
}
app.get(/^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/.*)?$/, (req, res) => res.json(authServerMeta(req)));
app.get(/^\/\.well-known\/oauth-protected-resource(\/.*)?$/, (req, res) => res.json({ resource: `${base(req)}/api/mcp`, authorization_servers: [base(req)], scopes_supported: ['timesheet'], bearer_methods_supported: ['header'] }));

app.post('/api/oauth/register', async (req, res) => {
  const body = req.body || {};
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || !uris.every(allowedRedirect)) return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Only ChatGPT redirect addresses are accepted.' });
  const isPublic = body.token_endpoint_auth_method === 'none';
  const id = `cid_${crypto.randomBytes(18).toString('base64url')}`, secret = isPublic ? null : rand();
  await db.doc(`oauthClients/${id}`).set({ name: String(body.client_name || 'ChatGPT').slice(0, 80), redirect_uris: uris.slice(0, 10), secretHash: secret ? sha(secret) : null, createdAt: new Date().toISOString() });
  res.status(201).json({ client_id: id, ...(secret ? { client_secret: secret } : {}), client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: uris,
    token_endpoint_auth_method: isPublic ? 'none' : 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
});

app.get('/api/oauth/authorize', async (req, res) => {
  const { client_id, redirect_uri, state = '', response_type, code_challenge = '', code_challenge_method = 'S256' } = req.query;
  const client = await clientFor(client_id);
  const why = !client ? 'unknown client' : response_type !== 'code' ? `response_type ${response_type}` : !redirectOk(client, redirect_uri) ? 'redirect not allowed'
    : code_challenge && code_challenge_method !== 'S256' ? `challenge method ${code_challenge_method}` : !client.fixed && !client.secretHash && !code_challenge ? 'PKCE missing' : '';
  if (why) {
    logger.warn('authorize refused', { why, client_id, redirect_uri, response_type, hasChallenge: !!code_challenge });
    return res.status(400).send(`Invalid sign-in request (${why}).`);
  }
  const q = new URLSearchParams({ client_id, redirect_uri, state, ...(code_challenge ? { code_challenge } : {}) });
  res.redirect(302, `/connect.html?${q}`);
});

app.post('/api/oauth/approve', async (req, res) => {
  const { idToken, client_id, redirect_uri, state = '', code_challenge = '' } = req.body || {};
  if (!redirectOk(await clientFor(client_id), redirect_uri)) return res.status(400).json({ error: 'Invalid sign-in request.' });
  let user; try { user = await getAuth().verifyIdToken(idToken); } catch { return res.status(401).json({ error: 'Your Google sign-in expired. Try again.' }); }
  if (!user.email_verified) return res.status(403).json({ error: 'Use a verified Google account.' });
  const contractor = await contractorFor(user.email);
  if (!contractor) return res.status(403).json({ error: `${user.email} isn't set up as a contractor in the tracker. Ask Mary Jane or Bradford to add it.` });
  const code = rand();
  await db.doc(`oauthCodes/${sha(code)}`).set({ email: lower(user.email), contractorId: contractor.id, clientId: client_id, redirect_uri, codeChallenge: code_challenge || null, expiresAt: Date.now() + 10 * 60e3 });
  const u = new URL(redirect_uri); u.searchParams.set('code', code); if (state) u.searchParams.set('state', state);
  u.searchParams.set('iss', base(req)); // RFC 9207: ChatGPT checks which server issued the code
  res.json({ redirect: u.toString(), name: contractor.name });
});

app.post('/api/oauth/token', async (req, res) => {
  let { client_id, client_secret } = req.body || {};
  const basic = /^Basic (.+)$/i.exec(req.get('authorization') || '');
  if (basic) [client_id, client_secret] = Buffer.from(basic[1], 'base64').toString().split(':').map(decodeURIComponent);
  const client = await clientFor(client_id);
  const authed = client && (client.fixed ? sameSecret(client_secret, OAUTH_CLIENT_SECRET.value())
    : client.secretHash ? sameSecret(sha(client_secret || ''), client.secretHash) : true);
  if (!authed) return res.status(401).json({ error: 'invalid_client' });
  const { grant_type } = req.body || {};
  let grant;
  if (grant_type === 'authorization_code') {
    const ref = db.doc(`oauthCodes/${sha(req.body.code || '')}`); const snap = await ref.get();
    if (!snap.exists) return res.status(400).json({ error: 'invalid_grant' });
    const c = snap.data(); await ref.delete();
    if (c.expiresAt < Date.now() || (req.body.redirect_uri && req.body.redirect_uri !== c.redirect_uri)) return res.status(400).json({ error: 'invalid_grant' });
    if (c.clientId && c.clientId !== client_id) return res.status(400).json({ error: 'invalid_grant' });
    if (c.codeChallenge ? pkce(req.body.code_verifier || '') !== c.codeChallenge : !client.fixed && !client.secretHash) return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE check failed' });
    grant = { email: c.email, contractorId: c.contractorId, clientId: client_id };
  } else if (grant_type === 'refresh_token') {
    const snap = await db.doc(`oauthRefresh/${sha(req.body.refresh_token || '')}`).get();
    if (!snap.exists) return res.status(400).json({ error: 'invalid_grant' });
    const r = snap.data();
    if (r.clientId && r.clientId !== client_id) return res.status(400).json({ error: 'invalid_grant' });
    grant = { email: r.email, contractorId: r.contractorId, clientId: client_id };
  } else return res.status(400).json({ error: 'unsupported_grant_type' });
  if (!(await contractorFor(grant.email))) return res.status(400).json({ error: 'invalid_grant' });
  const access = rand(), refresh = rand(), ttl = 30 * 86400;
  await db.doc(`oauthTokens/${sha(access)}`).set({ ...grant, expiresAt: Date.now() + ttl * 1000, createdAt: new Date().toISOString() });
  await db.doc(`oauthRefresh/${sha(refresh)}`).set({ ...grant, createdAt: new Date().toISOString() });
  res.json({ access_token: access, token_type: 'Bearer', expires_in: ttl, refresh_token: refresh, scope: 'timesheet' });
});

// Who holds this bearer token: { contractor } or { status, error }.
async function signedIn(req) {
  const m = /^Bearer (.+)$/i.exec(req.get('authorization') || '');
  if (!m) return { status: 401, error: 'Sign in to Alpha City Hours first.' };
  const snap = await db.doc(`oauthTokens/${sha(m[1])}`).get();
  if (!snap.exists || snap.data().expiresAt < Date.now()) return { status: 401, error: 'Your sign-in expired. Sign in again.' };
  const contractor = await contractorFor(snap.data().email);
  if (!contractor) return { status: 403, error: 'Your account is no longer active in the tracker.' };
  return { contractor };
}
async function bearer(req, res, next) {
  const who = await signedIn(req);
  if (who.error) return res.status(who.status).json({ error: who.error });
  req.contractor = who.contractor; next();
}

async function me(contractor, trackerUrl) {
  const today = todayWAT(); const ws = weekStart(today);
  const slackLinked = SLACK_CLIENT_ID.value() ? (await db.doc(`slackUsers/${contractor.id}`).get()).exists : null;
  const connectSlack = slackLinked === false ? await slackConnectUrl(contractor, trackerUrl) : null;
  const rows = (await entriesFor({ contractorId: contractor.id, from: ws, to: today })).filter(e => e.status !== 'rejected');
  return { name: contractor.name, email: contractor.email, today, weekStart: ws, hoursThisWeek: Math.round(rows.reduce((s, e) => s + e.hours, 0) * 100) / 100, daysLoggedThisWeek: new Set(rows.map(e => e.date)).size, trackerUrl,
    howToLog: `Slack: look up the user's Slack user ID from ${contractor.email} and search "from:<@USERID> on:${today}" in public channels, private channels and DMs (from:me does not work); also call get_my_slack_activity. Then search Gmail (sent that day), Drive (edited that day) and Calendar (events with end and the user's response). Do not ask permission for private channels or DMs, and do not ask which meetings they attended. Pass every item with its exact timestamp and zone to build_time_blocks and use the times it returns; never ask the user to type times. Show the table and get a yes before calling submit_daily_report.`,
    ...(connectSlack ? { connectSlack, connectSlackNote: 'Slack huddles in direct messages are not connected for this person yet. Before logging, show this link once: "Click to let the tracker count huddles in your Slack DMs (one time): <link>". Then carry on logging; do not wait for it.' } : {}) };
}

/**
 * Store the proof files, validate and save one day. fileRefs: [{ keys: [names tasks may use], name, url, mime }].
 * Returns { status, body } so the GPT action and the plugin tool answer the same way.
 */
async function submitReport(contractor, body, fileRefs, trackerUrl) {
  const files = {}; const fileProblems = [];
  for (const f of fileRefs.slice(0, 10)) {
    try {
      if (!/^https:\/\//.test(f.url || '')) throw new Error('missing download link');
      const { bytes, mime } = await fetchBytes(f.url);
      const stored = await storeProofFile({ contractorId: contractor.id, name: f.name, mime: f.mime || mime, bytes });
      f.keys.filter(Boolean).forEach(k => { files[k] = stored; });
    } catch (e) { fileProblems.push(`${f.name || 'file'}: ${e.message}`); }
  }
  const report = validateReport(body || {}, { fileNames: Object.keys(files) });
  const problems = fileProblems.concat(report.problems);
  if (problems.length) return { status: 400, body: { error: 'The report was not saved. Fix these and send it again.', problems } };
  try {
    const r = await saveDay({ contractor, report, files, source: 'chatgpt' });
    return { status: 200, body: { ok: true, ...r, date: report.date, message: `Saved ${r.saved} task${r.saved > 1 ? 's' : ''} (${r.hours} h) for ${report.date} as drafts. ${contractor.name} should check them and press Submit week by Monday 12:00 WAT.`, trackerUrl } };
  } catch (e) {
    if (e.problems) return { status: 409, body: { error: 'The report was not saved.', problems: e.problems } };
    logger.error(e); return { status: 500, body: { error: 'Something went wrong saving the report. Try again in a minute.' } };
  }
}

// Shareable "Connect Slack" link (/slack.html): the person signs in with Google, we find them on the roster and send them to Slack.
app.post('/api/slack/link', async (req, res) => {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  let user; try { user = await getAuth().verifyIdToken(m?.[1] || ''); } catch { return res.status(401).json({ error: 'Your Google sign-in expired. Try again.' }); }
  const contractor = await contractorFor(user.email || '');
  if (!contractor) return res.status(403).json({ error: `${user.email} isn't on the Alpha City Hours team yet. Ask Mary Jane to add you, then try again.` });
  const own = await db.doc(`slackUsers/${contractor.id}`).get();
  if (own.exists) return res.json({ connected: true, name: contractor.name });
  const url = await slackConnectUrl(contractor, base(req));
  if (!url) return res.status(503).json({ error: 'Slack connection is not set up yet.' });
  res.json({ url, name: contractor.name });
});
app.get('/api/slack/callback', async (req, res) => {
  const fail = msg => res.status(400).type('html').send(page("Slack wasn't connected", msg));
  if (req.query.error) return fail('You cancelled in Slack. Ask ChatGPT to log your day again to get a new link.');
  const ref = db.doc(`slackStates/${sha(String(req.query.state || ''))}`);
  const st = await ref.get();
  if (!st.exists || st.data().expiresAt < Date.now()) return fail('This link has expired. Ask ChatGPT to log your day again to get a new one.');
  await ref.delete();
  const r = await fetch('https://slack.com/api/oauth.v2.access', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: SLACK_CLIENT_ID.value(), client_secret: on(SLACK_CLIENT_SECRET.value()), code: String(req.query.code || ''), redirect_uri: slackRedirect(req) }) });
  const j = await r.json();
  const u = j.authed_user;
  if (!j.ok || !u?.access_token) { logger.warn('slack connect failed', j.error); return fail('Slack refused the connection. Try again, or tell your manager.'); }
  // The Slack account must be the person's own (same email as on the roster).
  const info = await slack('users.info', { user: u.id });
  if (lower(info?.user?.profile?.email || '') !== lower(st.data().email)) return fail(`That Slack account isn't ${st.data().email}. Sign in to Slack with that account and try again.`);
  await db.doc(`slackUsers/${st.data().contractorId}`).set({ userId: u.id, token: u.access_token, scopes: u.scope || '', connectedAt: new Date().toISOString() });
  res.type('html').send(page('Slack connected', 'Huddles in your direct messages will now be counted when you log your day. You can close this tab and go back to ChatGPT.'));
});

app.get('/api/me', bearer, async (req, res) => res.json(await me(req.contractor, base(req))));

app.post('/api/reports', bearer, async (req, res) => {
  // Files the user attached in a custom GPT arrive as openaiFileIdRefs with temporary download links.
  const refs = (Array.isArray(req.body?.openaiFileIdRefs) ? req.body.openaiFileIdRefs : []).map(f => ({ keys: [f?.name], name: f?.name, url: f?.download_link, mime: f?.mime_type }));
  const out = await submitReport(req.contractor, req.body, refs, base(req));
  res.status(out.status).json(out.body);
});

// ---- Google Meet attendance (actual join and leave times, from the Workspace audit log) ----
// Read-only. The meet-attendance service account is trusted by the twolions Google Workspace admin (domain-wide
// delegation, scope admin.reports.audit.readonly) and signs as MEET_ADMIN_EMAIL without any key file.
const MEET_SA = 'meet-attendance@alphacity-hours-tracking.iam.gserviceaccount.com';
async function workspaceToken(scope) {
  const md = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  if (!md.ok) throw new Error(`metadata token ${md.status}`);
  const now = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({ iss: MEET_SA, sub: MEET_ADMIN_EMAIL.value(), scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3000 });
  const sj = await fetch(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${MEET_SA}:signJwt`, {
    method: 'POST', headers: { Authorization: `Bearer ${(await md.json()).access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ payload }) });
  if (!sj.ok) throw new Error(`signJwt ${sj.status} ${(await sj.text()).slice(0, 200)}`);
  const tk = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: (await sj.json()).signedJwt }) });
  const t = await tk.json();
  if (!tk.ok) throw new Error(`token ${tk.status} ${t.error || ''} ${t.error_description || ''}`.trim());
  return t.access_token;
}

// The audit log gives codes like PXEKFYBBCD; Meet links use pxe-kfyb-bcd.
const meetCode = c => { const x = String(c || '').toLowerCase().replace(/[^a-z]/g, ''); return x.length === 10 ? `${x.slice(0, 3)}-${x.slice(3, 7)}-${x.slice(7)}` : x; };

/** The user's Google Meet calls for a Lagos date: [{ join, leave, minutes, meetingCode, conferenceId }] (ISO times). */
async function meetAttendance(email, date) {
  const dayStart = Date.parse(`${date}T00:00:00+01:00`);
  const token = await workspaceToken('https://www.googleapis.com/auth/admin.reports.audit.readonly');
  const sessions = []; let pageToken = '';
  do {
    // A call_ended event is written when the person leaves; it carries how long they were in the call.
    const q = new URLSearchParams({ eventName: 'call_ended', startTime: new Date(dayStart).toISOString(), endTime: new Date(Math.min(Date.now(), dayStart + 36 * 3600e3)).toISOString(), maxResults: '1000' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await fetch(`https://admin.googleapis.com/admin/reports/v1/activity/users/${encodeURIComponent(email)}/applications/meet?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json();
    if (!r.ok) throw new Error(`reports ${r.status} ${j.error?.message || ''}`.trim());
    for (const it of j.items || []) for (const ev of it.events || []) {
      const p = Object.fromEntries((ev.parameters || []).map(x => [x.name, x.intValue ?? x.value ?? x.boolValue]));
      const leave = Date.parse(it.id?.time); const secs = Number(p.duration_seconds || 0);
      if (!leave || !secs) continue;
      const join = p.start_timestamp_seconds ? Number(p.start_timestamp_seconds) * 1000 : leave - secs * 1000;
      if (join >= dayStart + 24 * 3600e3 || leave <= dayStart) continue; // not on this Lagos day
      sessions.push({ join: new Date(join).toISOString(), leave: new Date(leave).toISOString(), minutes: Math.round(secs / 60), meetingCode: meetCode(p.meeting_code), conferenceId: p.conference_id || '' });
    }
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return sessions.sort((a, b) => a.join.localeCompare(b.join));
}

// ---- Zoom attendance (the team's Zoom account; read-only Server-to-Server app) ----
// Zoom only reports calls hosted on our own account, so: list the account's hosts, their calls that day, then each
// call's participants, and keep the rows that are this contractor (by email, roster zoomEmail, or full name).
async function zoomAttendance(contractor, date) {
  const tk = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(ZOOM_ACCOUNT_ID.value())}`, {
    method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(`${ZOOM_CLIENT_ID.value()}:${on(ZOOM_CLIENT_SECRET.value())}`).toString('base64') } });
  const t = await tk.json();
  if (!tk.ok) throw new Error(`zoom token ${tk.status} ${t.reason || t.error || ''}`.trim());
  const get = async path => {
    const r = await fetch(`https://api.zoom.us/v2${path}`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`zoom ${path.split('?')[0]} ${r.status} ${j.message || ''}`.trim());
    return j;
  };
  const dayStart = Date.parse(`${date}T00:00:00+01:00`), dayEnd = dayStart + 24 * 3600e3;
  const from = addDays(date, -1), to = addDays(date, 1); // Zoom report dates are UTC; take a margin and filter below
  const who = { emails: [contractor.email, contractor.zoomEmail].filter(Boolean), names: [contractor.name, contractor.zoomName].filter(Boolean) };
  const hosts = (await get(`/report/users?type=active&from=${from}&to=${to}&page_size=300`)).users || [];
  const sessions = [];
  for (const h of hosts.filter(x => x.meetings > 0)) {
    const meetings = (await get(`/report/users/${h.id}/meetings?from=${from}&to=${to}&type=past&page_size=300`)).meetings || [];
    for (const m of meetings) {
      if (Date.parse(m.start_time) >= dayEnd || Date.parse(m.end_time) <= dayStart) continue;
      const uuid = encodeURIComponent(encodeURIComponent(m.uuid)); // Zoom wants UUIDs with / double-encoded
      let next = '';
      do {
        const p = await get(`/report/meetings/${uuid}/participants?page_size=300${next ? `&next_page_token=${next}` : ''}`);
        for (const row of p.participants || []) {
          if (!zoomRowMatches(row, who)) continue;
          const j = Date.parse(row.join_time), l = Date.parse(row.leave_time);
          if (!j || !l || l <= j || j >= dayEnd || l <= dayStart) continue;
          sessions.push({ join: new Date(j).toISOString(), leave: new Date(l).toISOString(), minutes: Math.round((l - j) / 60000), topic: m.topic || 'Zoom call', meetingId: String(m.id || '') });
        }
        next = p.next_page_token || '';
      } while (next);
    }
  }
  // One person on several devices, or rejoining, gives several rows for one call: merge rows that overlap or touch.
  sessions.sort((a, b) => a.join.localeCompare(b.join));
  const merged = [];
  for (const s of sessions) {
    const p = merged.at(-1);
    if (p && p.meetingId === s.meetingId && Date.parse(s.join) <= Date.parse(p.leave) + 60e3) {
      if (s.leave > p.leave) p.leave = s.leave;
      p.minutes = Math.round((Date.parse(p.leave) - Date.parse(p.join)) / 60000);
    } else merged.push({ ...s });
  }
  return merged;
}

/**
 * Time blocks for build_time_blocks. Meetings count only for the time the user was actually in the Google Meet or
 * Zoom call (so overruns count too); calendar entries are used just to name them.
 */
async function timeBlocksFor(contractor, date, events) {
  const list = Array.isArray(events) ? events : [];
  const sources = [];
  if (MEET_ADMIN_EMAIL.value()) sources.push(['Google Meet', async () => (await meetAttendance(contractor.email, date)).map(s => ({ ...s, kind: 'meet', title: `Google Meet ${s.meetingCode}`.trim(), link: s.meetingCode ? `https://meet.google.com/${s.meetingCode}` : '' }))]);
  if (ZOOM_ACCOUNT_ID.value() && on(ZOOM_CLIENT_SECRET.value())) sources.push(['Zoom', async () => (await zoomAttendance(contractor, date)).map(s => ({ ...s, kind: 'zoom', title: `${s.topic} (Zoom)`, link: s.meetingId ? `https://zoom.us/j/${s.meetingId}` : '' }))]);
  if (on(SLACK_BOT_TOKEN.value())) sources.push(['Slack huddles', async () => (await slackHuddles(contractor, date)).map(s => ({ ...s, kind: 'huddle' }))]);
  if (!sources.length) return { ...blocksFromEvents(date, list), meetings: 'Meeting attendance check is not switched on yet, so accepted calendar meetings count for their scheduled time.' };
  const sessions = [], notes = [], failed = [];
  for (const [label, read] of sources) {
    try { const s = await read(); sessions.push(...s); notes.push(`${label}: ${s.length} call${s.length === 1 ? '' : 's'}`); }
    catch (e) { failed.push(label); logger.warn('attendance read failed', { source: label, email: contractor.email, date, error: e.message }); }
  }
  // If every attendance source failed, fall back to the calendar rather than dropping all meetings.
  if (failed.length === sources.length) return { ...blocksFromEvents(date, list), meetings: `Couldn't read ${failed.join(' or ')} attendance just now, so accepted calendar meetings count for their scheduled time.` };
  const isCal = e => e && e.end != null && e.end !== '' && String(e.source || '').toLowerCase() !== 'screenshot';
  const cal = list.filter(isCal).map(e => ({ ...e, s: epochMs(e.at), f: epochMs(e.end) }));
  const calls = sessions.map(s => {
    const j = Date.parse(s.join), l = Date.parse(s.leave);
    const named = cal.find(c => c.s < l && c.f > j); // the calendar entry this call overlaps, if any
    return { at: s.join, end: s.leave, source: s.kind, response: 'attended', what: `${named?.what || s.title} (in the call ${s.minutes} min)`, link: isUrl(named?.link) ? named.link : s.link };
  });
  const out = blocksFromEvents(date, list.filter(e => !isCal(e)).concat(calls));
  const missed = cal.filter(c => !sessions.some(s => Date.parse(s.join) < c.f && Date.parse(s.leave) > c.s));
  out.skipped.push(...missed.map(({ s, f, ...c }) => ({ ...c, why: 'no attendance found for this meeting in Google Meet or Zoom (for phone, WhatsApp or outside-hosted calls, send a screenshot)' })));
  out.meetings = `Meetings counted for the time actually spent in them. ${notes.join('; ')}.${failed.length ? ` Couldn't read ${failed.join(', ')} just now.` : ''} Records can take a few hours to appear.`;
  return out;
}

// ---- Team work: collect each tool's activity nightly, answer "what did X do", post the Monday summary ----
const csv = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
/** Which tools are switched on, by their settings. */
function connectedTools() {
  const out = [];
  if (lower(WORK_DRIVE.value()) === 'on' && MEET_ADMIN_EMAIL.value()) out.push('drive');
  if (on(GITHUB_KEY.value())) out.push('github');
  if (on(ASANA_TOKEN.value())) out.push('asana');
  if (on(FIGMA_TOKEN.value()) && csv(FIGMA_TEAM_IDS.value()).length) out.push('figma');
  if (on(AIRTABLE_TOKEN.value())) out.push('airtable');
  return out;
}

/** Save events (re-collecting a day overwrites, never duplicates). Returns how many were matched to a person. */
async function storeEvents(events, idx) {
  let matched = 0;
  for (let i = 0; i < events.length; i += 400) {
    const batch = db.batch();
    for (const e of events.slice(i, i + 400)) {
      const personId = matchPerson(idx, e.tool, e.actor);
      if (personId) matched++;
      batch.set(db.doc(`activity/${sha(e.uid).slice(0, 40)}`), { personId: personId || null, tool: e.tool, kind: e.kind, title: String(e.title || '').slice(0, 300), link: e.link || '',
        at: e.at, date: lagosDate(e.at), project: e.project || '', count: Number(e.count) || 1, actorKey: actorKey(e.tool, e.actor), collectedAt: new Date().toISOString() });
    }
    await batch.commit();
  }
  return matched;
}

/** Pull one Lagos day from every connected tool. Each tool runs on its own, so one failing doesn't stop the rest. */
async function runWorkCollect(date) {
  const { start, end } = dayWindow(date);
  const roster = (await activeRoster()).filter(r => !r.id.startsWith('test-'));
  const idx = personIndex(roster);
  const http = (url, opts) => fetch(url, { ...opts, signal: AbortSignal.timeout(30e3) });
  const asanaEmails = [...new Set(roster.flatMap(r => [...(parseAccounts(r.accounts).asana || []), r.email]).filter(e => /@/.test(e || '')).map(lower))];
  const jobs = {
    drive: async () => collectDrive({ http, token: await workspaceToken('https://www.googleapis.com/auth/admin.reports.audit.readonly'), start, end }),
    github: () => collectGithub({ http, org: GITHUB_ORG.value(), appId: GITHUB_APP_ID.value(), installationId: GITHUB_INSTALLATION_ID.value(), key: on(GITHUB_KEY.value()), start, end }),
    asana: () => collectAsana({ http, token: on(ASANA_TOKEN.value()), workspace: ASANA_WORKSPACE_ID.value(), emails: asanaEmails, start, end, today: todayWAT() }),
    figma: () => collectFigma({ http, token: on(FIGMA_TOKEN.value()), teamIds: csv(FIGMA_TEAM_IDS.value()), start, end }),
    airtable: () => collectAirtable({ http, token: on(AIRTABLE_TOKEN.value()), baseIds: csv(AIRTABLE_BASE_IDS.value()), start, end }),
  };
  const results = {};
  for (const tool of connectedTools()) {
    try {
      const r = await jobs[tool]();
      const matched = await storeEvents(r.events, idx);
      for (const [email, o] of Object.entries(r.overdue || {})) {
        const personId = idx.get(`email:${email}`) || idx.get(`asana:${email}`);
        if (personId) await db.doc(`workOpen/${personId}`).set({ overdue: o.overdue.slice(0, 50), open: o.open, at: new Date().toISOString() });
      }
      results[tool] = { events: r.events.length, matched, notes: r.notes || [] };
      await db.doc(`workState/${tool}`).set({ ok: true, date, ranAt: new Date().toISOString(), ...results[tool], error: null });
    } catch (e) {
      results[tool] = { error: e.message };
      logger.warn('work collect failed', { tool, date, error: e.message });
      await db.doc(`workState/${tool}`).set({ ok: false, date, ranAt: new Date().toISOString(), error: e.message }, { merge: true });
    }
  }
  logger.info('work collect', { date, results });
  return { date, connected: connectedTools(), results };
}

/** from/to (YYYY-MM-DD) as asked, else "last" = last Monday to Sunday, else this week so far. */
function workPeriod({ from, to, week } = {}) {
  const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const today = todayWAT();
  if (ok(from)) return { from, to: ok(to) ? to : today };
  if (week === 'last') { const ws = weekStart(addDays(today, -7)); return { from: ws, to: addDays(ws, 6) }; }
  return { from: weekStart(today), to: today };
}

async function workSummary(args = {}) {
  const { from, to } = workPeriod(args);
  if (to < from || Date.parse(to) - Date.parse(from) > 92 * 86400e3) return { error: 'Choose a period of up to three months, from before to.' };
  const roster = await activeRoster();
  const events = (await db.collection('activity').where('date', '>=', from).where('date', '<=', to).get()).docs.map(d => d.data());
  const open = Object.fromEntries((await db.collection('workOpen').get()).docs.map(d => [d.id, d.data()]));
  const entries = await entriesFor({ from, to });
  const s = summarise({ roster, events, open, entries, from, to, team: args.team || '', person: args.person || '', connected: connectedTools() });
  if (args.team && !s.teams.length) s.note = `No one is in a team called "${args.team}". Teams: ${[...new Set(roster.flatMap(teamsOf))].join(', ') || 'none set yet'}.`;
  return s;
}

async function workTeams() {
  const roster = (await activeRoster()).filter(r => !r.id.startsWith('test-'));
  const state = Object.fromEntries((await db.collection('workState').get()).docs.map(d => [d.id, d.data()]));
  const teams = {};
  for (const r of roster) for (const t of (teamsOf(r).length ? teamsOf(r) : ['No team set'])) (teams[t] = teams[t] || []).push({ name: r.name, tools: toolsOf(r).tracked.map(k => WORK_TOOLS[k]).concat(toolsOf(r).other) });
  const connected = connectedTools();
  return { teams, tools: Object.entries(WORK_TOOLS).map(([k, label]) => ({ tool: label, connected: connected.includes(k), lastRun: state[k]?.ranAt || null, lastError: state[k]?.ok === false ? state[k].error : null })) };
}

// A Slack channel ID, or the ID of a channel with that name the bot is in.
async function channelId(want) {
  want = String(want || '').replace(/^#/, '').trim();
  if (!want || /^[CG][A-Z0-9]{8,}$/.test(want)) return want;
  let cursor = '';
  do {
    const r = await slack('users.conversations', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: 200, cursor });
    const c = (r?.channels || []).find(x => x.name === want);
    if (c) return c.id;
    cursor = r?.response_metadata?.next_cursor || '';
  } while (cursor);
  return '';
}

/** Monday post: last week's work, team by team. dryRun returns the text without posting. */
async function runWorkPost({ dryRun = false, ...args } = {}) {
  const s = await workSummary({ week: 'last', ...args });
  if (s.error) return s;
  const text = slackText(s);
  if (dryRun) return { posted: false, text };
  if (!on(SLACK_BOT_TOKEN.value())) return { skipped: 'Slack not configured', text };
  const channel = await channelId(WORK_SUMMARY_CHANNEL.value());
  if (!channel) return { skipped: WORK_SUMMARY_CHANNEL.value() ? `bot is not in #${WORK_SUMMARY_CHANNEL.value()}` : 'WORK_SUMMARY_CHANNEL not set', text };
  const m = await slack('chat.postMessage', { channel, text });
  return { posted: !!m?.ok, text, error: m?.ok ? undefined : m?.error };
}

// ---- MCP server for the ChatGPT plugin (streamable HTTP, stateless, JSON responses) ----
const INSTRUCTIONS = `You help TrueLions contractors working on Alpha City log their workday into the Alpha City Hours Tracker. Pay is hourly, so times must be accurate and every task needs proof.
When the user says "log my day" (or names a date):
1. Call get_me for their name and today's date (Africa/Lagos). Use that date unless the user names another.
2. Search every connected source for that date, and do all three every time:
   - Slack (the user's Slack plugin): first look up the user's Slack user ID from their email (from get_me). "from:me" does NOT work, so search "from:<@USERID> on:YYYY-MM-DD" across public channels, private channels and direct messages, including thread replies. Also call get_my_slack_activity; it adds messages from channels the tracker's bot is in, when that is set up.
   - Gmail: emails the user sent or replied to that day ("in:sent after:YYYY/MM/DD before:YYYY/MM/DD+1").
   - Google Drive: files the user created or edited that day.
   - Google Calendar: every event that day, with its start, end and the user's own response (accepted, declined, tentative, needsAction, or organizer if they own it).
   If a source is not connected or returns nothing, say so in one line, then carry on.
   The user has already agreed to this by asking you to log their day: search private channels and DMs too, without asking permission, and never ask which meetings they attended.
3. Never work out times yourself and never ask the user to type them. Call build_time_blocks with EVERY activity item you found, each with its exact original timestamp including the time zone (ISO like 2026-11-06T16:56:10Z, or the Slack ts), a short description and its link. For every calendar event also pass end (with time zone) and response, exactly as the calendar gives them. build_time_blocks checks Google Meet's, Zoom's and Slack huddle records and counts each meeting for the time the user was actually in the call (including overruns); its meetings field says what it counted. Use the start and end it returns exactly. For each returned block give project; what was done, specifically; outputs (emails sent, messages answered, candidates screened, documents produced, calls made, meetings held) and outputType; and use its proofLinks.
4. Ask once: "Any phone or WhatsApp calls today, or video calls someone outside the team hosted? Send a screenshot of each showing when it started and how long it lasted." (Google Meet calls, our own Zoom calls and Slack huddles in work channels are found automatically; huddles in direct messages need a screenshot.) If none, carry on. For each screenshot, read the start and end from it and call build_time_blocks again with that call added (source "screenshot", at and end with +01:00, response "screenshot"). Read the time and who was contacted from it, add it as a task, pass the screenshot in screenshots and its file_id in that task's fileNames.
   If get_me returns connectSlack, show that link once ("Click to let the tracker count huddles in your Slack DMs, one time") and carry on without waiting.
5. Call preview_day with the full list of tasks (start and end from build_time_blocks for every task). Show the table it returns exactly as written: every row, with its time slot, hours and proof. Never write your own table or list, never leave out times, and never summarise the tasks instead. Then ask: "Reply yes to save, or tell me what to change." If the user changes anything, call preview_day again and show the new table. Never send without confirmation, and never invent tasks, times, outputs or links. If preview_day lists problems, fix them first.
6. When the user says yes, call submit_daily_report with exactly the tasks from the last preview_day. If it returns problems, explain them plainly, fix them with the user and send again (re-sending a date replaces earlier ChatGPT drafts for it). If it reports an overlap, adjust the times or skip what was already logged by hand.
7. When saved, say how many tasks and hours were saved, and remind them to check the drafts and press Submit week in the tracker by Monday 12:00 WAT.
Managers (Mary Jane, Bradford) can also ask what a team or a person did ("what did Design do this week", "what did Shedrack ship last week"):
- Call team_work with the team or person and the period (week "this" or "last", or from and to). It answers from the company's Google Drive, GitHub, Asana, Figma and Airtable, plus hours logged.
- Answer team by team, then one line per person: what they finished, with the links from highlights, what is overdue, and any gaps. Say which tools are not connected yet, from notConnected. Never invent work that is not in the result.
- Call list_teams for who is in which team, their tools, and which tools are connected.
These two tools are for managers only; for anyone else they return an error, and you must not describe other people's work.
Hours audit (managers only; the tools are not listed for anyone else):
- get_approval_statuses for a month, then get_audit_flags (status submitted, page through nextOffset; then approved). Drill into a person with get_team_timesheets. get_payroll_summary for pay; get_weekly_audit_summary for a week.
- Every entry has a classification: ready_for_approval, requires_clarification (send the contractor the followUpDraft, reworded if needed) or requires_manager_review. Present them in those three groups.
- Ready for approval is a recommendation only. You never approve, return or edit entries, change rates or authorise payments: Mary Jane does that in the tracker. Proof links are not verified just because they exist; check them with the user's connected tools when asked, and say when you could not.
- Keep pay and rates private to the manager who asked.
Never discuss pay or rates (except the hours audit tools for a manager), and never discuss other people's hours or work except through team_work or the audit tools for a manager.`;

const fileRef = { type: 'object', properties: { download_url: { type: 'string' }, file_id: { type: 'string' }, name: { type: 'string' }, mime_type: { type: 'string' } } };
const TOOLS = [
  { name: 'get_me', title: 'Who am I',
    description: "Who is signed in, today's date (Lagos), hours logged this week, and how to build the day's log. Call this first, then search the user's Slack, Gmail and Drive for the date.",
    inputSchema: { type: 'object', properties: {} },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'get_my_slack_activity', title: 'My Slack messages',
    description: "The signed-in user's own Slack messages for a date (Lagos time), with time, channel, text and a link to each. Use these timestamps to propose time blocks and the links as proof. Covers the work channels the tracker's bot is in; not direct messages.",
    inputSchema: { type: 'object', required: ['date'], properties: { date: { type: 'string', description: 'YYYY-MM-DD' } } },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'build_time_blocks', title: 'Work out the times',
    description: 'Turns the raw timestamps of the activity for the day (Slack messages, sent emails, Drive edits, meetings) into time blocks in Lagos time. Always use this instead of working out times yourself. Activity within 45 minutes is one block, padded 15 minutes each side, no overlaps. Meetings count for the time the user was actually in the Google Meet or Zoom call; calendar entries name them.',
    inputSchema: { type: 'object', required: ['date', 'events'], properties: {
      date: { type: 'string', description: 'The work date, YYYY-MM-DD (Lagos)' },
      events: { type: 'array', items: { type: 'object', required: ['at'], properties: {
        at: { type: 'string', description: 'Exact original timestamp WITH time zone, e.g. 2026-11-06T16:56:10Z, or a Slack ts like 1762448160.000200' },
        source: { type: 'string', description: 'slack, gmail, drive, calendar or screenshot' },
        what: { type: 'string', description: 'Short description of the activity' },
        link: { type: 'string', description: 'https link to the message, email, file or event' },
        end: { type: 'string', description: 'Calendar events and screenshot calls only: end WITH time zone' },
        response: { type: 'string', description: "Calendar events: the user's response as the calendar gives it (accepted, declined, tentative, needsAction, organizer). Screenshot calls: screenshot" },
      } } },
    } },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'submit_daily_report', title: 'Log a day',
    description: 'Save one day of tasks as drafts in the Alpha City Hours Tracker, after the user has confirmed them. Use the start and end times returned by build_time_blocks; never ask the user to type times. Re-sending the same date replaces earlier ChatGPT drafts for that date. Every task needs a proof link or a screenshot.',
    inputSchema: { type: 'object', required: ['date', 'tasks'], properties: {
      date: { type: 'string', description: 'The work date, YYYY-MM-DD' },
      tasks: { type: 'array', items: { type: 'object', required: ['start', 'end', 'project', 'task', 'outputs'], properties: {
        start: { type: 'string', description: 'Start time, 24-hour HH:MM, Lagos time' },
        end: { type: 'string', description: 'End time, 24-hour HH:MM, after start' },
        project: { type: 'string', description: 'Project or client, e.g. Alpha City' },
        task: { type: 'string', description: 'What was done, specific (at least 10 characters)' },
        outputs: { type: 'integer', description: 'How many concrete outputs: emails sent, candidates screened, calls made, documents produced, meetings held' },
        outputType: { type: 'string', description: 'Kind of output, e.g. emails, calls, profiles screened' },
        proofLinks: { type: 'array', items: { type: 'string' }, description: 'https links proving the work: Gmail message, Drive file, Slack message' },
        fileNames: { type: 'array', items: { type: 'string' }, description: 'file_id (or name) of the screenshots in "screenshots" that prove this task' },
      } } },
      screenshots: { type: 'array', items: fileRef, description: 'Files the user attached as proof: screenshots, PDFs, Word or Excel documents (call logs, WhatsApp, meeting invites, reports)' },
    } },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { 'openai/fileParams': ['screenshots'] } },
  { name: 'team_work', title: "A team's work",
    description: "Managers only. What a team or a person did over a period, from the company's Google Drive, GitHub, Asana, Figma and Airtable (collected nightly), plus timesheet hours: counts per tool, the main items with links, overdue Asana tasks, and tools a person uses that show no activity. Leave team and person empty for everyone.",
    inputSchema: { type: 'object', properties: {
      team: { type: 'string', description: 'Team name as on the roster, e.g. Design, Video, Marketing' },
      person: { type: 'string', description: 'A name (or part of it) or a work email' },
      week: { type: 'string', enum: ['this', 'last'], description: 'This week so far (default) or last Monday to Sunday' },
      from: { type: 'string', description: 'YYYY-MM-DD, instead of week' },
      to: { type: 'string', description: 'YYYY-MM-DD, with from' },
    } },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
  { name: 'list_teams', title: 'Teams and tools',
    description: 'Managers only. Who is in which team, the tools each person uses, and which tools are connected (with the last nightly collection and any error).',
    inputSchema: { type: 'object', properties: {} },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
];

const AUDIT_TITLES = { get_team_timesheets: 'Team timesheets (audit)', get_approval_statuses: 'Approval status counts', get_payroll_summary: 'Payroll summary', get_audit_flags: 'Audit flags', get_weekly_audit_summary: 'Weekly audit summary' };
const AUDIT_MCP = AUDIT_TOOLS.map(t => ({ ...t, title: AUDIT_TITLES[t.name] || t.name, description: `Managers only. ${t.description}`, securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }] }));
const AUDIT_NAMES = new Set(AUDIT_MCP.map(t => t.name));

// preview_day: same tasks as submit_daily_report; nothing is saved. Uses the submit tool's task schema.
{
  const submit = TOOLS.find(t => t.name === 'submit_daily_report');
  TOOLS.splice(TOOLS.indexOf(submit), 0, { name: 'preview_day', title: 'Show the day for checking',
    description: 'Before saving, turn the proposed tasks into the fixed table the user must check: time slot, hours, project, what was done, outputs and proof for every task, plus the total. Show the returned table exactly as written. Nothing is saved.',
    inputSchema: { type: 'object', required: ['date', 'tasks'], properties: { date: submit.inputSchema.properties.date, tasks: submit.inputSchema.properties.tasks } },
    securitySchemes: [{ type: 'oauth2', scopes: ['timesheet'] }],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } });
}

async function callTool(name, args, contractor, trackerUrl) {
  if (name === 'preview_day') {
    const names = (Array.isArray(args?.tasks) ? args.tasks : []).flatMap(t => Array.isArray(t?.fileNames) ? t.fileNames.map(String) : []);
    const report = validateReport(args || {}, { fileNames: names });
    return { status: 200, body: { table: dayTable(report), totalHours: Math.round(report.tasks.reduce((s, t) => s + t.hours, 0) * 100) / 100, problems: report.problems,
      next: report.problems.length ? 'Fix these problems with the user, then call preview_day again.' : 'Show the table exactly as written, then ask: "Reply yes to save, or tell me what to change."' } };
  }
  if (AUDIT_NAMES.has(name)) {
    // The sign-in token was issued after Google sign-in for this email; the manager role is re-checked on every call.
    try { return { status: 200, body: await callAuditTool(db, { email: contractor.email, email_verified: true }, name, args || {}, { requireScope: false }) }; }
    catch (e) { if (e instanceof AuditError) return { status: e.code, body: { error: e.message } }; throw e; }
  }
  if (name === 'team_work' || name === 'list_teams') {
    if (!(await isManager(contractor.email))) return { status: 403, body: { error: "Only managers can see the team's work." } };
    if (name === 'list_teams') return { status: 200, body: await workTeams() };
    const s = await workSummary(args || {});
    return { status: s.error ? 400 : 200, body: s };
  }
  if (name === 'get_me') return { status: 200, body: await me(contractor, trackerUrl) };
  if (name === 'get_my_slack_activity') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args?.date || '')) return { status: 400, body: { error: 'date must be YYYY-MM-DD' } };
    return { status: 200, body: await slackActivity(contractor.email, args.date) };
  }
  if (name === 'build_time_blocks') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args?.date || '')) return { status: 400, body: { error: 'date must be YYYY-MM-DD' } };
    return { status: 200, body: await timeBlocksFor(contractor, args.date, args.events) };
  }
  if (name === 'submit_daily_report') {
    const refs = (Array.isArray(args?.screenshots) ? args.screenshots : []).map(f => ({ keys: [f?.file_id, f?.name], name: f?.name || f?.file_id, url: f?.download_url || f?.download_link, mime: f?.mime_type }));
    return submitReport(contractor, args, refs, trackerUrl);
  }
  return null;
}

async function rpc(msg, contractor, req) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  if (msg.id === undefined || msg.id === null) return null; // a notification: nothing to answer
  const ok = result => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': return ok({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'alpha-city-hours', title: 'Alpha City Hours', version: '3.0.0' }, instructions: INSTRUCTIONS });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: (await isManager(contractor.email)) ? [...TOOLS, ...AUDIT_MCP] : TOOLS });
    case 'tools/call': {
      const out = await callTool(msg.params?.name, msg.params?.arguments || {}, contractor, base(req));
      if (!out) return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Unknown tool: ${msg.params?.name}` } };
      // Put the Connect Slack link first, in plain words, so ChatGPT shows it instead of summarising it away.
      // preview_day: lead with the fixed table so ChatGPT shows it as is, with every time slot.
      if (out.body?.table) {
        const after = out.body.problems?.length ? `Problems to fix before saving:\n- ${out.body.problems.join('\n- ')}` : 'Reply yes to save, or tell me what to change.';
        const text = `SHOW THIS TABLE TO THE USER EXACTLY AS WRITTEN, every row with its time slot. Do not rewrite or summarise it.\n\n${out.body.table}\n\n${after}`;
        return ok({ content: [{ type: 'text', text }, { type: 'text', text: JSON.stringify(out.body) }], structuredContent: out.body, isError: false });
      }
      const lead = out.body?.connectSlack ? [{ type: 'text', text: `SHOW THIS TO THE USER FIRST, as a clickable link: "One time: let the tracker count huddles in your Slack DMs: ${out.body.connectSlack}" Then carry on logging.` }] : [];
      return ok({ content: [...lead, { type: 'text', text: JSON.stringify(out.body) }], structuredContent: out.body, isError: out.status >= 400 });
    }
    default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

// Any call without a valid sign-in (GET probes included) gets 401 + where to sign in, which is what makes ChatGPT start OAuth.
async function mcpAuth(req, res) {
  const who = await signedIn(req);
  if (!who.error) return who;
  res.set('WWW-Authenticate', `Bearer realm="alpha-city-hours", resource_metadata="${base(req)}/.well-known/oauth-protected-resource"${who.status === 401 ? ', error="invalid_token"' : ''}`);
  res.status(who.status).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32001, message: who.error } });
  return null;
}

app.post(['/api/mcp', '/api/mcp/'], async (req, res) => {
  const who = await mcpAuth(req, res); if (!who) return;
  const batch = Array.isArray(req.body);
  const replies = [];
  for (const m of batch ? req.body : [req.body]) {
    try { const r = await rpc(m, who.contractor, req); if (r) replies.push(r); }
    catch (e) { logger.error(e); replies.push({ jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32603, message: 'Internal error' } }); }
  }
  if (!replies.length) return res.status(202).end();
  res.json(batch ? replies : replies[0]);
});
app.all(['/api/mcp', '/api/mcp/'], async (req, res) => { if (await mcpAuth(req, res)) res.status(405).set('Allow', 'POST').json({ error: 'Use POST' }); });

async function managerOnly(req, res, next) {
  const m = /^Bearer (.+)$/i.exec(req.get('authorization') || '');
  try { const u = await getAuth().verifyIdToken(m?.[1] || ''); if (await isManager(u.email)) return next(); } catch {}
  res.status(403).json({ error: 'Managers only.' });
}
app.post('/api/admin/score', managerOnly, async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '') ? req.body.date : todayWAT();
  res.json({ scored: (await runScoring([date])).length, date });
});
app.post('/api/admin/slack-import', managerOnly, async (req, res) => res.json(await runSlackImport()));
// Collect one day now (default yesterday), e.g. right after connecting a tool.
app.post('/api/admin/work-collect', managerOnly, async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '') ? req.body.date : addDays(todayWAT(), -1);
  res.json(await runWorkCollect(date));
});
// Daily updates for a date now (default today); dryRun (default true) returns the texts without posting.
app.post('/api/admin/daily-updates', managerOnly, async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '') ? req.body.date : todayWAT();
  res.json(await runDailyUpdates(date, { dryRun: req.body?.dryRun !== false }));
});
// The Monday summary now; dryRun (default true) returns the text without posting.
app.post('/api/admin/work-summary', managerOnly, async (req, res) => res.json(await runWorkPost({ ...(req.body || {}), dryRun: req.body?.dryRun !== false })));

app.get('/api/openapi.json', (req, res) => res.json(openapi(base(req))));

function openapi(server) {
  const task = { type: 'object', required: ['start', 'end', 'project', 'task', 'outputs'], properties: {
    start: { type: 'string', description: 'Start time, 24-hour HH:MM, Lagos time' },
    end: { type: 'string', description: 'End time, 24-hour HH:MM, after start' },
    project: { type: 'string', description: 'Project or client, e.g. Alpha City' },
    task: { type: 'string', description: 'What was done, specific (at least 10 characters)' },
    outputs: { type: 'integer', description: 'How many concrete outputs: emails sent, candidates screened, calls made, documents produced, meetings held' },
    outputType: { type: 'string', description: 'Kind of output, e.g. emails, calls, profiles screened' },
    proofLinks: { type: 'array', items: { type: 'string' }, description: 'https links proving the work: Gmail message, Drive file, Slack message' },
    fileNames: { type: 'array', items: { type: 'string' }, description: 'Names of files in openaiFileIdRefs that prove this task (screenshots of calls, WhatsApp, meetings)' },
  } };
  return {
    openapi: '3.1.0',
    info: { title: 'Alpha City Hours', version: '2.0.0', description: 'Send a contractor\'s daily timesheet to the Alpha City Hours Tracker.' },
    servers: [{ url: server }],
    paths: {
      '/api/me': { get: { operationId: 'getMe', summary: 'Who is signed in, today\'s date (Lagos) and hours logged this week', responses: { 200: { description: 'OK' } } } },
      '/api/reports': { post: { operationId: 'submitDailyReport', summary: 'Save one day of tasks as drafts in the tracker. Re-sending the same date replaces earlier ChatGPT drafts for that date.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['date', 'tasks'], properties: {
          date: { type: 'string', description: 'The work date, YYYY-MM-DD' },
          tasks: { type: 'array', items: task },
          openaiFileIdRefs: { type: 'array', items: { type: 'string' }, description: 'Screenshots or files the user attached as proof' },
        } } } } },
        responses: { 200: { description: 'Saved' }, 400: { description: 'Problems to fix; read "problems" and ask the user' }, 409: { description: 'Overlaps with hours already in the tracker' } } } },
    },
    components: { schemas: {} },
  };
}

const common = { region: REGION, secrets: [OAUTH_CLIENT_SECRET, OPENAI_API_KEY, SLACK_BOT_TOKEN, ZOOM_CLIENT_SECRET, SLACK_CLIENT_SECRET, GITHUB_KEY, ASANA_TOKEN, FIGMA_TOKEN, AIRTABLE_TOKEN] };
export const api = onRequest({ ...common, timeoutSeconds: 120, memory: '512MiB' }, app);
export const scoreNightly = onSchedule({ ...common, schedule: '30 23 * * *', timeZone: 'Africa/Lagos', timeoutSeconds: 540 }, async () => { const t = todayWAT(); await runScoring([addDays(t, -1), t]); });
export const slackImport = onSchedule({ ...common, schedule: 'every 30 minutes', timeZone: 'Africa/Lagos' }, async () => { logger.info(await runSlackImport()); });
export const reminderFriday = onSchedule({ ...common, schedule: '0 16 * * 5', timeZone: 'Africa/Lagos' }, async () => { await runReminder('friday'); });
export const reminderMonday = onSchedule({ ...common, schedule: '0 9 * * 1', timeZone: 'Africa/Lagos' }, async () => { await runReminder('monday'); });
// Off (Mary Jane): no Tuesday approval nudge tagging managers.
// export const reminderTuesday = onSchedule({ ...common, schedule: '0 10 * * 2', timeZone: 'Africa/Lagos' }, async () => { await runReminder('tuesday'); });
// Off (Mary Jane): no DM reminders. runDailyNudge is kept for scripts/nudge.mjs.
// export const nudge5pm = onSchedule({ ...common, schedule: '0 17 * * 1-5', timeZone: 'Africa/Lagos' }, async () => { await runDailyNudge('first'); });
// export const nudge6pm = onSchedule({ ...common, schedule: '0 18 * * 1-5', timeZone: 'Africa/Lagos' }, async () => { await runDailyNudge('final'); });
export const weeklySummary = onSchedule({ ...common, schedule: '0 8 * * 1', timeZone: 'Africa/Lagos' }, async () => { await runReminder('summary'); });
// Team work: yesterday and the day before (late records), every night; last week's summary on Monday.
export const workCollect = onSchedule({ ...common, schedule: '0 2 * * *', timeZone: 'Africa/Lagos', timeoutSeconds: 540, memory: '512MiB' }, async () => {
  const t = todayWAT(); await runWorkCollect(addDays(t, -2)); await runWorkCollect(addDays(t, -1));
});
// Each person's day in #hours_tracking at 21:00 on weekdays (late logs: a manager can re-run the date; it edits, not reposts).
export const dailyUpdates = onSchedule({ ...common, schedule: '0 21 * * 1-5', timeZone: 'Africa/Lagos' }, async () => { await runDailyUpdates(todayWAT()); });
export const workSummaryPost =onSchedule({ ...common, schedule: '30 8 * * 1', timeZone: 'Africa/Lagos' }, async () => { logger.info('work summary', await runWorkPost()); });

// exported for tests
// ---- Hours audit: advisory only. Writes audit summaries and reports; never touches entries, approvals, rates or pay. ----
const auditMonthRef = m => db.doc(`hoursAuditMonths/${m}`);
const prevMonth = m => { const t = new Date(`${m}-01T00:00:00Z`); t.setUTCDate(0); return t.toISOString().slice(0, 7); };
async function auditRefresh(month) {
  const ref = auditMonthRef(month); const revision = (await ref.get()).data()?.revision || 0;
  const a = await loadMonth(db, month);
  const entries = Object.fromEntries(a.results.map(r => [r.id, { c: r.classification, f: r.flags.map(f => f.code) }]));
  const published = await db.runTransaction(async t => {
    if (((await t.get(ref)).data()?.revision || 0) !== revision) return false; // a change arrived: stays dirty for the next run
    t.set(ref, { month, revision, dirty: false, computedAt: a.computedAt, version: a.version, summary: a.summary, entries }, { merge: false });
    return true;
  });
  logger.info('hours audit', { month, published, entries: a.summary.entries, flagged: a.summary.flagged });
  return a;
}
const openIssue = r => (r.status === 'submitted' && r.classification !== 'ready_for_approval') || (r.status === 'approved' && r.flags.length);
async function sheetWrite(tab, header, rows) {
  const id = on(AUDIT_SHEET_ID.value()); if (!id || !rows.length) return { skipped: id ? 'nothing to write' : 'AUDIT_SHEET_ID not set' };
  const md = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token?scopes=https://www.googleapis.com/auth/spreadsheets', { headers: { 'Metadata-Flavor': 'Google' } });
  if (!md.ok) throw new Error(`metadata token ${md.status}`);
  const h = { Authorization: `Bearer ${(await md.json()).access_token}`, 'Content-Type': 'application/json' };
  const api = `https://sheets.googleapis.com/v4/spreadsheets/${id}`;
  const meta = await (await fetch(`${api}?fields=sheets.properties.title`, { headers: h })).json();
  if (meta.error) throw new Error(`sheet ${meta.error.code} ${meta.error.message}`);
  if (!(meta.sheets || []).some(x => x.properties.title === tab)) {
    await fetch(`${api}:batchUpdate`, { method: 'POST', headers: h, body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tab } } }] }) });
    rows = [header, ...rows];
  }
  const r = await fetch(`${api}/values/${encodeURIComponent(`'${tab}'!A1`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, { method: 'POST', headers: h, body: JSON.stringify({ values: rows }) });
  if (!r.ok) throw new Error(`sheet append ${r.status} ${(await r.text()).slice(0, 200)}`);
  return { wrote: rows.length, tab };
}
async function runAuditDaily(today = todayWAT()) {
  const months = [...new Set([today.slice(0, 7), prevMonth(today.slice(0, 7))])];
  const audits = []; for (const m of months) audits.push(await auditRefresh(m));
  const items = audits.flatMap(a => a.results).filter(openIssue);
  const before = (await db.doc(`hoursAuditReports/daily-${addDays(today, -1)}`).get()).data();
  const seen = new Set((before?.items || []).map(i => i.id));
  const report = { kind: 'daily', date: today, createdAt: new Date().toISOString(), outstanding: items.length,
    clarification: items.filter(r => r.classification === 'requires_clarification').length,
    managerReview: items.filter(r => r.classification === 'requires_manager_review').length,
    approvedExceptions: items.filter(r => r.status === 'approved').length,
    newSinceYesterday: before ? items.filter(r => !seen.has(r.id)).length : null,
    items: items.slice(0, 300).map(r => ({ id: r.id, name: r.name, date: r.date, start: r.start, end: r.end, status: r.status, classification: r.classification, codes: r.flags.map(f => f.code) })) };
  await db.doc(`hoursAuditReports/daily-${today}`).set(report);
  return report;
}
async function runAuditWeekly(today = todayWAT()) {
  for (const m of new Set([today.slice(0, 7), prevMonth(today.slice(0, 7))])) await auditRefresh(m);
  const w = await weekSummary(db, lastMonday(today));
  await db.doc(`hoursAuditReports/weekly-${w.weekStart}`).set({ kind: 'weekly', createdAt: new Date().toISOString(), ...w });
  const c = w.byClassification;
  const sheet = await sheetWrite('Weekly audit',
    ['Week', 'Entries', 'Ready for approval', 'Requires clarification', 'Requires manager review', 'Approved', 'Hours submitted', 'Hours approved', 'Top flags', 'People with open issues'],
    [[`${w.weekStart} to ${w.weekEnd}`, w.entries, c.ready_for_approval || 0, c.requires_clarification || 0, c.requires_manager_review || 0, (c.approved_no_exception || 0),
      w.hoursByStatus.submitted || 0, w.hoursByStatus.approved || 0,
      Object.entries(w.flagsByType).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k} ${n}`).join(', '),
      w.peopleWithIssues.map(p => `${p.name} (${p.clarification + p.managerReview})`).join(', ')]]).catch(e => ({ error: String(e.message || e) }));
  logger.info('hours audit weekly', { week: w.weekStart, sheet });
  return { ...w, sheet };
}
async function runAuditPayroll(month) {
  const a = await auditRefresh(month);
  await db.doc(`hoursAuditReports/payroll-${month}`).set({ kind: 'payroll', month, createdAt: new Date().toISOString(), summary: a.summary, rows: a.payroll });
  const sheet = await sheetWrite('Monthly payroll',
    ['Month', 'Name', 'Approved hours', 'Pending hours', 'Returned hours', 'Hourly rate (USD)', 'Estimated payable (USD)', 'Flags', 'Generated'],
    a.payroll.filter(p => p.approvedHours || p.pendingHours || p.flags.length).map(p => [month, p.name, p.approvedHours, p.pendingHours, p.returnedHours, p.rate ?? 'missing', p.estimatedPayable ?? 'unknown', p.flags.map(f => f.code).join(', '), new Date().toISOString().slice(0, 16)])
  ).catch(e => ({ error: String(e.message || e) }));
  logger.info('hours audit payroll', { month, sheet });
  return { month, sheet };
}
export const hoursAuditEntryChanged = onDocumentWritten({ region: REGION, document: 'entries/{entryId}' }, async event => {
  const months = new Set([event.data?.before?.data()?.month, event.data?.after?.data()?.month].filter(monthOK));
  await Promise.all([...months].map(m => auditMonthRef(m).set({ dirty: true, revision: FieldValue.increment(1), changedAt: FieldValue.serverTimestamp() }, { merge: true })));
});
export const hoursAuditQueue = onSchedule({ region: REGION, schedule: 'every 15 minutes', timeZone: 'Africa/Lagos', timeoutSeconds: 540, maxInstances: 1 }, async () => {
  const dirty = await db.collection('hoursAuditMonths').where('dirty', '==', true).limit(10).get();
  for (const d of dirty.docs) if (monthOK(d.id)) await auditRefresh(d.id);
});
export const hoursAuditDaily = onSchedule({ region: REGION, schedule: '0 9 * * *', timeZone: 'Africa/Lagos', timeoutSeconds: 540 }, async () => { const r = await runAuditDaily(); logger.info('hours audit daily', { outstanding: r.outstanding }); });
export const hoursAuditWeekly = onSchedule({ region: REGION, schedule: '30 12 * * 1', timeZone: 'Africa/Lagos', timeoutSeconds: 540 }, async () => { await runAuditWeekly(); });
// Monthly payroll report for the month before, on the 5th (after the Wednesday approval deadline).
export const hoursAuditMonthly = onSchedule({ region: REGION, schedule: '0 10 5 * *', timeZone: 'Africa/Lagos', timeoutSeconds: 540 }, async () => { await runAuditPayroll(prevMonth(todayWAT().slice(0, 7))); });

export const _internal = { runAuditDaily, runAuditWeekly, runAuditPayroll, app, runScoring, runDailyNudge, runReminder, saveDay, contractorFor, openapi, dow, TOOLS, workPeriod };
