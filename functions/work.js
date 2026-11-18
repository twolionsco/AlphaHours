// Work activity from the company's tools, for "what did a team (or a person) do this week".
// One admin connection per tool, collected nightly by the server; nobody on the team installs anything.
// Parsing, matching and summarising take plain data, so they are tested without the network (test/work.test.js).
import crypto from 'node:crypto';

export const TOOLS = { drive: 'Google Drive', github: 'GitHub', asana: 'Asana', figma: 'Figma', airtable: 'Airtable' };

const lower = s => String(s ?? '').trim().toLowerCase();
const split = v => (Array.isArray(v) ? v : String(v ?? '').split(/[,;\n]/)).map(s => String(s).trim()).filter(Boolean);
const inWindow = (iso, { start, end }) => { const t = Date.parse(iso); return t >= Date.parse(start) && t < Date.parse(end); };

/** The Lagos calendar date of an instant (WAT = UTC+1, no daylight saving). */
export const lagosDate = iso => new Date(Date.parse(iso) + 3600e3).toISOString().slice(0, 10);
/** One Lagos day as a UTC window. */
export const dayWindow = date => { const s = Date.parse(`${date}T00:00:00+01:00`); return { start: new Date(s).toISOString(), end: new Date(s + 86400e3).toISOString() }; };

// ---- roster: teams, tools and tool accounts ----

/** "Design, Video" -> ['Design', 'Video'] */
export const teamsOf = r => split(r?.team);

/** A tool name as typed on the roster ("Google Drive", "figma") -> its key, or null if we don't track it. */
export function toolKey(name) {
  const n = lower(name).replace(/^google\s+/, '');
  if (!n) return null;
  for (const [k, label] of Object.entries(TOOLS)) if (n === k || n === lower(label) || n === lower(label).replace(/^google\s+/, '')) return k;
  if (['docs', 'sheets', 'slides', 'workspace', 'suite', 'suites', 'tools'].includes(n)) return 'drive'; // "Google Docs", "Google suites", "Google tools"
  return null;
}
/** The roster's tools list split into the ones we track and the rest. */
export function toolsOf(r) {
  const tracked = [], other = [];
  for (const t of split(r?.tools)) { const k = toolKey(t); if (k) { if (!tracked.includes(k)) tracked.push(k); } else other.push(t); }
  return { tracked, other };
}

/** "github: jdoe, figma: Jane Doe, airtable: jane@gmail.com" -> { github: ['jdoe'], figma: ['Jane Doe'], airtable: ['jane@gmail.com'] } */
export function parseAccounts(text) {
  const out = {};
  for (const part of String(text ?? '').split(/[,;\n]/)) {
    const m = /^\s*([a-z ]+?)\s*:\s*(.+?)\s*$/i.exec(part); if (!m) continue;
    const k = toolKey(m[1]); if (!k) continue;
    (out[k] = out[k] || []).push(m[2]);
  }
  return out;
}

/**
 * Lookup from tool accounts to roster ids. A person is matched by work email, or by an account listed under
 * "Tool accounts" (GitHub login, Figma handle, another email). Never by name alone: two people can share one.
 */
export function personIndex(roster) {
  const idx = new Map();
  const add = (key, id) => { if (key && !idx.has(key)) idx.set(key, id); };
  for (const r of roster) {
    if (r.active === false) continue;
    add(`email:${lower(r.email)}`, r.id);
    for (const [tool, keys] of Object.entries(parseAccounts(r.accounts))) for (const k of keys) {
      add(`${tool}:${lower(k)}`, r.id);
      if (k.includes('@')) add(`email:${lower(k)}`, r.id);
    }
  }
  idx.delete('email:');
  return idx;
}
/** actor: { email, login, handle, id } as the tool reports it. */
export function matchPerson(idx, tool, actor = {}) {
  for (const k of [actor.login, actor.handle, actor.id]) { const id = k != null && k !== '' && idx.get(`${tool}:${lower(k)}`); if (id) return id; }
  return (actor.email && idx.get(`email:${lower(actor.email)}`)) || null;
}
export const actorKey = (tool, a = {}) => `${tool}:${a.login || a.handle || a.email || a.id || 'unknown'}`;

// ---- parsing each tool's API response into events ----
// Event: { uid, tool, kind, title, link, at, project, count, actor }. uid makes re-collecting a day idempotent.

const KIND = {
  drive_created: 'Drive files created', drive_edited: 'Drive files edited', drive_uploaded: 'Drive files uploaded',
  commit: 'commits', pr_opened: 'pull requests opened', pr_merged: 'pull requests merged',
  task_done: 'Asana tasks completed', task_created: 'Asana tasks created',
  figma_edited: 'Figma files edited', figma_comment: 'Figma comments',
  record_added: 'Airtable records added', record_updated: 'Airtable records updated',
};
export const kindLabel = k => KIND[k] || k;

/** Admin Reports (applications/drive) items for create/edit/upload -> one event per person, file, kind and day. */
export function parseDrive(items) {
  const out = new Map();
  for (const it of items || []) {
    const email = it.actor?.email; const at = it.id?.time; if (!email || !at) continue;
    for (const ev of it.events || []) {
      const kind = { create: 'drive_created', edit: 'drive_edited', upload: 'drive_uploaded' }[ev.name]; if (!kind) continue;
      const p = Object.fromEntries((ev.parameters || []).map(x => [x.name, x.value ?? x.boolValue ?? x.intValue]));
      if (!p.doc_id || p.doc_type === 'folder') continue;
      const uid = `drive|${lower(email)}|${p.doc_id}|${kind}|${lagosDate(at)}`;
      if (!out.has(uid)) out.set(uid, { uid, tool: 'drive', kind, title: p.doc_title || 'Untitled', link: `https://drive.google.com/open?id=${p.doc_id}`, at, project: p.doc_type || '', count: 1, actor: { email } });
    }
  }
  return [...out.values()];
}

/** GitHub commits and pull requests of one repository, for a window. */
export function parseGithub(repo, commits, pulls, win) {
  const out = [];
  for (const c of commits || []) {
    const at = c.commit?.author?.date || c.commit?.committer?.date;
    if (!at || !inWindow(at, win) || (c.parents?.length > 1)) continue; // merge commits are counted as merged pull requests
    out.push({ uid: `github|${repo}|commit|${c.sha}`, tool: 'github', kind: 'commit', title: String(c.commit?.message || '').split('\n')[0].slice(0, 200), link: c.html_url || '', at, project: repo, count: 1,
      actor: { login: c.author?.login, email: c.commit?.author?.email } });
  }
  for (const p of pulls || []) {
    if (p.created_at && inWindow(p.created_at, win)) out.push({ uid: `github|${repo}|pr_opened|${p.number}`, tool: 'github', kind: 'pr_opened', title: p.title || '', link: p.html_url || '', at: p.created_at, project: repo, count: 1, actor: { login: p.user?.login } });
    if (p.merged_at && inWindow(p.merged_at, win)) out.push({ uid: `github|${repo}|pr_merged|${p.number}`, tool: 'github', kind: 'pr_merged', title: p.title || '', link: p.html_url || '', at: p.merged_at, project: repo, count: 1, actor: { login: p.user?.login } });
  }
  return out;
}

/**
 * One person's Asana tasks (fetched with assignee = their email, completed_since = window start).
 * Returns the tasks completed or created in the window, and the open tasks that are overdue on `today`.
 */
export function parseAsana(email, tasks, win, today) {
  const events = [], overdue = []; let open = 0;
  for (const t of tasks || []) {
    const project = (t.projects || []).map(p => p.name).filter(Boolean).join(', ');
    if (t.completed && t.completed_at && inWindow(t.completed_at, win)) events.push({ uid: `asana|${t.gid}|done`, tool: 'asana', kind: 'task_done', title: t.name || '', link: t.permalink_url || '', at: t.completed_at, project, count: 1, actor: { email } });
    if (t.created_at && inWindow(t.created_at, win)) events.push({ uid: `asana|${t.gid}|created`, tool: 'asana', kind: 'task_created', title: t.name || '', link: t.permalink_url || '', at: t.created_at, project, count: 1, actor: { email } });
    if (!t.completed) { open++; if (t.due_on && t.due_on < today) overdue.push({ title: t.name || '', due: t.due_on, link: t.permalink_url || '', project }); }
  }
  return { events, overdue, open };
}

/** A Figma file's versions and comments -> one "edited" event per person and day, and each comment. */
export function parseFigma(file, versions, comments, win) {
  const out = new Map();
  for (const v of versions || []) {
    if (!v.created_at || !inWindow(v.created_at, win) || !v.user) continue;
    const who = v.user.id || v.user.handle;
    const uid = `figma|${file.key}|edited|${who}|${lagosDate(v.created_at)}`;
    const e = out.get(uid);
    if (e) e.count++;
    else out.set(uid, { uid, tool: 'figma', kind: 'figma_edited', title: file.name || 'Untitled', link: `https://www.figma.com/file/${file.key}`, at: v.created_at, project: file.project || '', count: 1, actor: { handle: v.user.handle, id: v.user.id } });
  }
  for (const c of comments || []) {
    if (!c.created_at || !inWindow(c.created_at, win) || !c.user) continue;
    out.set(`figma|${file.key}|comment|${c.id}`, { uid: `figma|${file.key}|comment|${c.id}`, tool: 'figma', kind: 'figma_comment', title: `${file.name || 'Untitled'}: ${String(c.message || '').slice(0, 120)}`,
      link: `https://www.figma.com/file/${file.key}?#${c.id}`, at: c.created_at, project: file.project || '', count: 1, actor: { handle: c.user.handle, id: c.user.id } });
  }
  return [...out.values()];
}

/**
 * Records of one Airtable table, read with the table's "Created by" / "Last modified by" fields (by field id).
 * One event per person, table, kind and day, counting the records. Tables without those fields can't say who.
 */
export function parseAirtable(table, records, win) {
  const out = new Map();
  for (const r of records || []) {
    const f = r.fields || {};
    const created = r.createdTime && inWindow(r.createdTime, win);
    const who = created ? f[table.createdBy] || f[table.modifiedBy] : f[table.modifiedBy];
    if (!who?.email && !who?.id) continue;
    const kind = created ? 'record_added' : 'record_updated';
    const at = created ? r.createdTime : win.start;
    const uid = `airtable|${table.baseId}|${table.id}|${kind}|${who.id || who.email}|${lagosDate(at)}`;
    const e = out.get(uid);
    if (e) { e.count++; e.title = `${e.count} records in ${table.name}`; }
    else out.set(uid, { uid, tool: 'airtable', kind, title: `1 record in ${table.name}`, link: `https://airtable.com/${table.baseId}/${table.id}`, at, project: table.baseName || '', count: 1, actor: { email: who.email, id: who.id } });
  }
  return [...out.values()];
}

// ---- collecting (network) ----
// http is fetch. Each collector returns { events, notes } (and overdue for Asana); errors bubble up to the caller.

async function getJson(http, url, headers, what) {
  const r = await http(url, { headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${what} ${r.status} ${j.message || j.error?.message || j.error || j.err || ''}`.trim());
  return j;
}

/** Google Drive: create, edit and upload events for the whole domain, from the Workspace audit log. */
export async function collectDrive({ http, token, start, end }) {
  const items = [];
  for (const eventName of ['create', 'edit', 'upload']) {
    let pageToken = '', pages = 0;
    do {
      const q = new URLSearchParams({ eventName, startTime: start, endTime: end, maxResults: '1000' });
      if (pageToken) q.set('pageToken', pageToken);
      const j = await getJson(http, `https://admin.googleapis.com/admin/reports/v1/activity/users/all/applications/drive?${q}`, { Authorization: `Bearer ${token}` }, 'drive audit');
      items.push(...(j.items || [])); pageToken = j.nextPageToken || '';
    } while (pageToken && ++pages < 20);
  }
  return { events: parseDrive(items), notes: [] };
}

/** A GitHub App's JWT (RS256), traded for an installation token. */
export function githubAppJwt(appId, pem, now = Math.floor(Date.now() / 1000)) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${data}.${crypto.createSign('RSA-SHA256').update(data).sign(String(pem).replace(/\\n/g, '\n'), 'base64url')}`;
}
const GH = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'alpha-city-hours' };

/** GitHub: commits and pull requests in every repository the org's app installation (or token) can see. */
export async function collectGithub({ http, org, appId, installationId, key, start, end }) {
  let token = key, viaApp = false;
  if (appId && installationId) {
    const r = await http(`https://api.github.com/app/installations/${installationId}/access_tokens`, { method: 'POST', headers: { ...GH, Authorization: `Bearer ${githubAppJwt(appId, key)}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`github app token ${r.status} ${j.message || ''}`.trim());
    token = j.token; viaApp = true;
  }
  const h = { ...GH, Authorization: `Bearer ${token}` };
  const repos = [];
  for (let page = 1; page <= 10; page++) {
    const url = viaApp ? `https://api.github.com/installation/repositories?per_page=100&page=${page}` : `https://api.github.com/orgs/${org}/repos?type=all&sort=pushed&per_page=100&page=${page}`;
    const j = await getJson(http, url, h, 'github repos');
    const batch = Array.isArray(j) ? j : j.repositories || [];
    repos.push(...batch); if (batch.length < 100) break;
  }
  const win = { start, end }, events = [];
  for (const repo of repos.filter(r => !r.archived && Date.parse(r.pushed_at || r.updated_at || 0) >= Date.parse(start))) {
    const name = repo.full_name;
    const commits = await getJson(http, `https://api.github.com/repos/${name}/commits?since=${start}&until=${end}&per_page=100`, h, `github commits ${name}`).catch(e => (e.message.includes(' 409') ? [] : Promise.reject(e))); // 409 = empty repository
    const pulls = await getJson(http, `https://api.github.com/repos/${name}/pulls?state=all&sort=updated&direction=desc&per_page=100`, h, `github pulls ${name}`);
    events.push(...parseGithub(repo.name, commits, pulls, win));
  }
  return { events, notes: [`${repos.length} repositories visible`] };
}

/** Asana: for each person, tasks completed or created in the window, and their overdue open tasks. */
export async function collectAsana({ http, token, workspace, emails, start, end, today }) {
  const h = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (!workspace) workspace = (await getJson(http, 'https://app.asana.com/api/1.0/workspaces?limit=10', h, 'asana workspaces')).data?.[0]?.gid;
  if (!workspace) throw new Error('asana: no workspace visible to this token');
  const events = [], overdue = {}, notes = [];
  for (const email of emails) {
    const tasks = []; let offset = '', pages = 0;
    try {
      do {
        const q = new URLSearchParams({ assignee: email, workspace, completed_since: start, limit: '100', opt_fields: 'name,completed,completed_at,created_at,due_on,permalink_url,projects.name' });
        if (offset) q.set('offset', offset);
        const j = await getJson(http, `https://app.asana.com/api/1.0/tasks?${q}`, h, 'asana tasks');
        tasks.push(...(j.data || [])); offset = j.next_page?.offset || '';
      } while (offset && ++pages < 20);
    } catch (e) { notes.push(`${email}: ${e.message}`); continue; } // not in the Asana workspace
    const p = parseAsana(email, tasks, { start, end }, today);
    events.push(...p.events); overdue[lower(email)] = { overdue: p.overdue, open: p.open };
  }
  return { events, overdue, notes };
}

/**
 * A team's folders (Figma's new name for projects), subfolders included, each with its files.
 * Uses the v2 folder endpoints (scope folders:read); falls back to the deprecated v1 project ones (projects:read),
 * so tokens made with either set of scopes work.
 */
export async function figmaFolders(http, h, team) {
  // "folder:<id>" = one folder (and its subfolders) instead of a whole team, e.g. a shared folder outside our teams.
  const folderOnly = /^folder:(\d+)$/.exec(String(team).trim());
  const list = (j, ...keys) => { for (const k of keys) if (Array.isArray(j?.[k])) return j[k]; return []; };
  const pages = async (url, what, ...keys) => {
    const out = []; let cursor = '', n = 0;
    do {
      const j = await getJson(http, cursor ? `${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : url, h, what);
      out.push(...list(j, ...keys)); cursor = j.cursor || j.pagination?.next_page || j.next_cursor || '';
    } while (cursor && ++n < 20);
    return out;
  };
  if (folderOnly) {
    const j = await getJson(http, `https://api.figma.com/v2/folders/${folderOnly[1]}/files`, h, 'figma folder');
    const folders = [], queue = [{ id: folderOnly[1], name: j.name || `Folder ${folderOnly[1]}` }];
    while (queue.length && folders.length < 500) {
      const f = queue.shift(); folders.push(f);
      queue.push(...await pages(`https://api.figma.com/v2/folders/${f.id}/folders`, 'figma subfolders', 'folders').catch(() => []));
    }
    for (const f of folders) f.files = await pages(`https://api.figma.com/v2/folders/${f.id}/files`, 'figma files', 'files');
    return folders;
  }
  try {
    const folders = [], queue = await pages(`https://api.figma.com/v2/teams/${team}/folders`, 'figma folders', 'folders', 'projects');
    while (queue.length && folders.length < 500) {
      const f = queue.shift(); folders.push(f);
      queue.push(...await pages(`https://api.figma.com/v2/folders/${f.id}/folders`, 'figma subfolders', 'folders').catch(() => []));
    }
    for (const f of folders) f.files = await pages(`https://api.figma.com/v2/folders/${f.id}/files`, 'figma files', 'files');
    return folders;
  } catch (e) {
    if (!/ 40[34] /.test(e.message)) throw e;
    const projects = (await getJson(http, `https://api.figma.com/v1/teams/${team}/projects`, h, 'figma projects')).projects || [];
    for (const p of projects) p.files = (await getJson(http, `https://api.figma.com/v1/projects/${p.id}/files`, h, 'figma files')).files || [];
    return projects;
  }
}

/** Figma: versions and comments on files changed in the window, in the given teams' folders. */
export async function collectFigma({ http, token, teamIds, start, end }) {
  const h = { 'X-Figma-Token': token };
  const events = [], notes = [];
  for (const team of teamIds) {
    for (const p of await figmaFolders(http, h, team)) {
      const files = p.files || [];
      for (const f of files.filter(f => Date.parse(f.last_modified || f.lastModified || f.updated_at) >= Date.parse(start))) {
        const versions = (await getJson(http, `https://api.figma.com/v1/files/${f.key}/versions?page_size=100`, h, 'figma versions')).versions || [];
        const comments = (await getJson(http, `https://api.figma.com/v1/files/${f.key}/comments`, h, 'figma comments')).comments || [];
        events.push(...parseFigma({ key: f.key, name: f.name, project: p.name }, versions, comments, { start, end }));
      }
    }
  }
  return { events, notes };
}

/** Airtable: records added or changed in the window, in tables that have a "Created by" or "Last modified by" field. */
export async function collectAirtable({ http, token, baseIds, start, end }) {
  const h = { Authorization: `Bearer ${token}` };
  let bases = [], offset = '';
  do {
    const j = await getJson(http, `https://api.airtable.com/v0/meta/bases${offset ? `?offset=${offset}` : ''}`, h, 'airtable bases');
    bases.push(...(j.bases || [])); offset = j.offset || '';
  } while (offset);
  if (baseIds.length) bases = bases.filter(b => baseIds.includes(b.id));
  const events = [], notes = [], untracked = [];
  const formula = `OR(AND(IS_AFTER(CREATED_TIME(),'${start}'),IS_BEFORE(CREATED_TIME(),'${end}')),AND(IS_AFTER(LAST_MODIFIED_TIME(),'${start}'),IS_BEFORE(LAST_MODIFIED_TIME(),'${end}')))`;
  for (const b of bases) {
    const tables = (await getJson(http, `https://api.airtable.com/v0/meta/bases/${b.id}/tables`, h, 'airtable tables')).tables || [];
    for (const t of tables) {
      const createdBy = t.fields?.find(f => f.type === 'createdBy')?.id, modifiedBy = t.fields?.find(f => f.type === 'lastModifiedBy')?.id;
      if (!createdBy && !modifiedBy) { untracked.push(`${b.name} / ${t.name}`); continue; }
      const records = []; let off = '', pages = 0;
      do {
        const q = new URLSearchParams({ filterByFormula: formula, pageSize: '100', returnFieldsByFieldId: 'true' });
        [createdBy, modifiedBy].filter(Boolean).forEach(f => q.append('fields[]', f));
        if (off) q.set('offset', off);
        const j = await getJson(http, `https://api.airtable.com/v0/${b.id}/${t.id}?${q}`, h, `airtable ${t.name}`);
        records.push(...(j.records || [])); off = j.offset || '';
      } while (off && ++pages < 20);
      events.push(...parseAirtable({ id: t.id, name: t.name, baseId: b.id, baseName: b.name, createdBy, modifiedBy }, records, { start, end }));
    }
  }
  if (untracked.length) notes.push(`No "Created by" or "Last modified by" field, so who changed records can't be seen: ${untracked.slice(0, 15).join('; ')}${untracked.length > 15 ? ` and ${untracked.length - 15} more` : ''}`);
  return { events, notes };
}

// ---- summarising ----

/**
 * What each team and person did between from and to (Lagos dates, inclusive).
 * events: stored activity ({ personId, tool, kind, title, link, at, count, actorKey }).
 * open: { personId: { overdue: [...], open } } from the latest Asana pull. entries: timesheet rows (hours).
 * connected: tool keys that are switched on (gaps are only flagged for those).
 */
export function summarise({ roster, events, open = {}, entries = [], from, to, team = '', person = '', connected = [] }) {
  const active = roster.filter(r => r.active !== false && !String(r.id).startsWith('test-'));
  const want = lower(team), who = lower(person);
  const chosen = active.filter(r => (!want || teamsOf(r).some(t => lower(t) === want)) && (!who || lower(r.name).includes(who) || lower(r.email) === who || r.id === who));
  const mine = id => events.filter(e => e.personId === id);
  const personOut = r => {
    const ev = mine(r.id);
    const totals = {};
    for (const e of ev) { totals[e.tool] = totals[e.tool] || {}; totals[e.tool][e.kind] = (totals[e.tool][e.kind] || 0) + (Number(e.count) || 1); }
    const tools = toolsOf(r);
    const hours = Math.round(entries.filter(e => e.contractorId === r.id && e.status !== 'rejected').reduce((s, e) => s + (Number(e.hours) || 0), 0) * 10) / 10;
    const rank = { pr_merged: 0, task_done: 1, drive_created: 2, figma_edited: 3, pr_opened: 4, record_added: 5, drive_uploaded: 6, commit: 7, drive_edited: 8, figma_comment: 9, record_updated: 10, task_created: 11 };
    const highlights = ev.slice().sort((a, b) => (rank[a.kind] ?? 20) - (rank[b.kind] ?? 20) || String(b.at).localeCompare(String(a.at)))
      .slice(0, 10).map(e => ({ tool: TOOLS[e.tool], what: kindLabel(e.kind), title: e.title, link: e.link, date: lagosDate(e.at) }));
    return {
      id: r.id, name: r.name, teams: teamsOf(r), hoursLogged: hours, totals,
      highlights, overdue: open[r.id]?.overdue || [], openTasks: open[r.id]?.open ?? null,
      gaps: tools.tracked.filter(t => connected.includes(t) && !totals[t]).map(t => TOOLS[t]),
      notTracked: tools.other,
    };
  };
  const people = chosen.map(personOut);
  const teamNames = [...new Set(chosen.flatMap(teamsOf))].sort();
  const teams = (want ? teamNames.filter(t => lower(t) === want) : teamNames).map(t => ({ team: t, people: people.filter(p => p.teams.includes(t)) }));
  const noTeam = people.filter(p => !p.teams.length);
  if (noTeam.length && !want) teams.push({ team: 'No team set', people: noTeam });
  const unmatched = {};
  for (const e of events.filter(e => !e.personId)) unmatched[e.actorKey] = (unmatched[e.actorKey] || 0) + (Number(e.count) || 1);
  return { from, to, teams, unmatched, connected: connected.map(t => TOOLS[t]), notConnected: Object.keys(TOOLS).filter(t => !connected.includes(t)).map(t => TOOLS[t]) };
}

const plural = (n, word) => `${n} ${word}`;
/** One line of counts for a person: "3 pull requests merged, 12 Asana tasks completed (2 overdue), 9 Drive files edited, 31 h logged". */
export function personLine(p) {
  const parts = [];
  for (const kinds of Object.values(p.totals)) for (const [k, n] of Object.entries(kinds)) parts.push({ k, n });
  const order = Object.keys(KIND);
  const text = parts.sort((a, b) => order.indexOf(a.k) - order.indexOf(b.k)).map(({ k, n }) => plural(n, kindLabel(k)));
  if (p.overdue.length) text.push(`${p.overdue.length} Asana task${p.overdue.length === 1 ? '' : 's'} overdue`);
  if (p.hoursLogged) text.push(`${p.hoursLogged} h logged`);
  const gaps = p.gaps.length ? ` (no ${p.gaps.join(' or ')} activity)` : '';
  return `${p.name}: ${text.join(', ') || 'no tracked activity'}${gaps}`;
}

/** The weekly Slack post. */
export function slackText(s) {
  const lines = [`Work summary, ${s.from} to ${s.to}`];
  for (const t of s.teams) {
    if (!t.people.length) continue;
    lines.push('', `${t.team}`, ...t.people.map(p => `• ${personLine(p)}`));
  }
  const um = Object.entries(s.unmatched).sort((a, b) => b[1] - a[1]);
  if (um.length) lines.push('', `Not matched to anyone (add under Tool accounts in the tracker): ${um.slice(0, 10).map(([k, n]) => `${k} (${n})`).join(', ')}`);
  if (s.notConnected.length) lines.push('', `Not connected yet: ${s.notConnected.join(', ')}`);
  return lines.join('\n');
}
