import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { toolKey, toolsOf, parseAccounts, personIndex, matchPerson, dayWindow, lagosDate, parseDrive, parseGithub, parseAsana, parseFigma, parseAirtable,
  summarise, personLine, slackText, githubAppJwt, collectGithub, collectAsana, collectAirtable, collectFigma } from '../work.js';

const win = dayWindow('2026-11-17'); // 2026-11-16T23:00Z .. 2026-11-17T23:00Z
const roster = [
  { id: 'shedrack', name: 'Shedrack', email: 'shedrack@twolions.co', team: 'Video', tools: 'Premiere Pro, Asana, Google Drive' },
  { id: 'diana', name: 'Diana', email: 'diana@twolions.co', team: 'Marketing, Social', tools: 'Airtable, Asana, n8n', accounts: 'airtable: diana.p@gmail.com' },
  { id: 'mac', name: 'Macanthony', email: 'mac@twolions.co', team: 'Engineering', tools: 'GitHub', accounts: 'github: macdev, figma: Mac E' },
  { id: 'gone', name: 'Old', email: 'old@twolions.co', team: 'Video', active: false },
];
const idx = personIndex(roster);

test('Lagos day window and dates', () => {
  assert.deepEqual(win, { start: '2026-11-16T23:00:00.000Z', end: '2026-11-17T23:00:00.000Z' });
  assert.equal(lagosDate('2026-11-16T23:30:00Z'), '2026-11-17');
});

test('roster tools and accounts', () => {
  assert.equal(toolKey('Google Drive'), 'drive'); assert.equal(toolKey('google suites'), 'drive'); assert.equal(toolKey('Figma'), 'figma'); assert.equal(toolKey('Revit'), null);
  assert.deepEqual(toolsOf(roster[0]), { tracked: ['asana', 'drive'], other: ['Premiere Pro'] });
  assert.deepEqual(parseAccounts('github: macdev, figma: Mac E, nonsense, revit: x'), { github: ['macdev'], figma: ['Mac E'] });
});

test('people are matched by email or listed account, never by name', () => {
  assert.equal(matchPerson(idx, 'drive', { email: 'SHEDRACK@twolions.co' }), 'shedrack');
  assert.equal(matchPerson(idx, 'github', { login: 'MacDev', email: '1+macdev@users.noreply.github.com' }), 'mac');
  assert.equal(matchPerson(idx, 'airtable', { email: 'diana.p@gmail.com' }), 'diana');
  assert.equal(matchPerson(idx, 'figma', { handle: 'Mac E', id: '99' }), 'mac');
  assert.equal(matchPerson(idx, 'figma', { handle: 'Shedrack' }), null);
  assert.equal(matchPerson(idx, 'drive', { email: 'old@twolions.co' }), null); // inactive
});

test('Drive: one event per person, file, kind and day; folders skipped', () => {
  const ev = (name, id, time, type = 'document') => ({ actor: { email: 'shedrack@twolions.co' }, id: { time }, events: [{ name, parameters: [{ name: 'doc_id', value: id }, { name: 'doc_title', value: `T${id}` }, { name: 'doc_type', value: type }] }] });
  const out = parseDrive([ev('edit', 'a', '2026-11-17T09:00:00Z'), ev('edit', 'a', '2026-11-17T15:00:00Z'), ev('create', 'b', '2026-11-17T10:00:00Z'), ev('create', 'f', '2026-11-17T10:00:00Z', 'folder'), ev('view', 'c', '2026-11-17T10:00:00Z')]);
  assert.deepEqual(out.map(e => e.kind).sort(), ['drive_created', 'drive_edited']);
  assert.equal(out.find(e => e.kind === 'drive_created').link, 'https://drive.google.com/open?id=b');
});

test('GitHub: commits and pull requests in the window; merge commits left out', () => {
  const commits = [
    { sha: '1', html_url: 'https://github.com/o/r/commit/1', commit: { message: 'Fix login\n\nmore', author: { email: 'm@x', date: '2026-11-17T10:00:00Z' } }, author: { login: 'macdev' }, parents: [{}] },
    { sha: '2', commit: { message: 'Merge', author: { date: '2026-11-17T11:00:00Z' } }, author: { login: 'macdev' }, parents: [{}, {}] },
    { sha: '3', commit: { message: 'old', author: { date: '2026-11-10T11:00:00Z' } }, author: { login: 'macdev' }, parents: [{}] }];
  const pulls = [{ number: 5, title: 'Add team work', html_url: 'u', user: { login: 'macdev' }, created_at: '2026-11-15T10:00:00Z', merged_at: '2026-11-17T12:00:00Z' }];
  const out = parseGithub('r', commits, pulls, win);
  assert.deepEqual(out.map(e => e.kind), ['commit', 'pr_merged']);
  assert.equal(out[0].title, 'Fix login');
});

test('Asana: completed and created in the window, overdue open tasks', () => {
  const tasks = [
    { gid: '1', name: 'Edit reel', completed: true, completed_at: '2026-11-17T12:00:00Z', created_at: '2026-11-01T00:00:00Z', permalink_url: 'a1', projects: [{ name: 'Video' }] },
    { gid: '2', name: 'Thumbnail', completed: false, due_on: '2026-11-15', created_at: '2026-11-17T08:00:00Z' },
    { gid: '3', name: 'Later', completed: false, due_on: '2026-12-01' }];
  const r = parseAsana('shedrack@twolions.co', tasks, win, '2026-11-17');
  assert.deepEqual(r.events.map(e => e.kind), ['task_done', 'task_created']);
  assert.equal(r.events[0].project, 'Video');
  assert.deepEqual(r.overdue.map(t => t.title), ['Thumbnail']); assert.equal(r.open, 2);
});

test('Figma: versions roll up per person and day; comments each count', () => {
  const v = (t, h) => ({ created_at: t, user: { id: h, handle: h } });
  const out = parseFigma({ key: 'K', name: 'Site', project: 'Web' }, [v('2026-11-17T09:00:00Z', 'Mac E'), v('2026-11-17T10:00:00Z', 'Mac E'), v('2026-11-01T10:00:00Z', 'Mac E')],
    [{ id: 'c1', created_at: '2026-11-17T11:00:00Z', message: 'Looks good', user: { id: 'Mac E', handle: 'Mac E' } }], win);
  assert.equal(out.find(e => e.kind === 'figma_edited').count, 2);
  assert.equal(out.filter(e => e.kind === 'figma_comment').length, 1);
});

test('Airtable: records counted per person by Created by / Last modified by', () => {
  const t = { id: 'tbl', name: 'Leads', baseId: 'app', baseName: 'CRM', createdBy: 'fC', modifiedBy: 'fM' };
  const who = { id: 'usr1', email: 'diana.p@gmail.com', name: 'Diana' };
  const out = parseAirtable(t, [
    { id: 'r1', createdTime: '2026-11-17T09:00:00Z', fields: { fC: who } },
    { id: 'r2', createdTime: '2026-11-17T10:00:00Z', fields: { fC: who } },
    { id: 'r3', createdTime: '2026-10-01T10:00:00Z', fields: { fC: { id: 'other' }, fM: who } },
    { id: 'r4', createdTime: '2026-10-01T10:00:00Z', fields: {} }], win);
  const added = out.find(e => e.kind === 'record_added');
  assert.equal(added.count, 2); assert.equal(added.title, '2 records in Leads');
  assert.equal(out.find(e => e.kind === 'record_updated').count, 1);
  assert.equal(matchPerson(idx, 'airtable', added.actor), 'diana');
});

test('summary: by team, one line per person, gaps only for connected tools, unmatched accounts', () => {
  const events = [
    { personId: 'shedrack', tool: 'asana', kind: 'task_done', title: 'Edit reel', link: 'a1', at: '2026-11-17T12:00:00Z', count: 1 },
    { personId: 'diana', tool: 'airtable', kind: 'record_added', title: '2 records in Leads', link: 'l', at: '2026-11-17T09:00:00Z', count: 2 },
    { personId: null, tool: 'github', kind: 'commit', actorKey: 'github:stranger', at: '2026-11-17T09:00:00Z', count: 1 }];
  const s = summarise({ roster, events, open: { shedrack: { overdue: [{ title: 'Thumbnail' }], open: 2 } }, entries: [{ contractorId: 'shedrack', hours: 6, status: 'approved' }, { contractorId: 'shedrack', hours: 2, status: 'rejected' }],
    from: '2026-11-17', to: '2026-11-17', connected: ['asana', 'airtable', 'drive'] });
  assert.deepEqual(s.teams.map(t => t.team), ['Engineering', 'Marketing', 'Social', 'Video']);
  const shed = s.teams.find(t => t.team === 'Video').people[0];
  assert.equal(shed.hoursLogged, 6); assert.deepEqual(shed.gaps, ['Google Drive']); assert.deepEqual(shed.notTracked, ['Premiere Pro']);
  assert.equal(personLine(shed), 'Shedrack: 1 Asana tasks completed, 1 Asana task overdue, 6 h logged (no Google Drive activity)');
  assert.equal(s.teams.find(t => t.team === 'Video').people.length, 1); // inactive person left out
  assert.deepEqual(s.unmatched, { 'github:stranger': 1 });
  assert.deepEqual(s.notConnected, ['GitHub', 'Figma']);
  const text = slackText(s);
  assert.match(text, /^Work summary, 2026-11-17 to 2026-11-17/);
  assert.match(text, /Social\n• Diana: 2 Airtable records added/);
  assert.match(text, /Not matched to anyone .*github:stranger \(1\)/);
  assert.match(text, /Not connected yet: GitHub, Figma/);
  assert.deepEqual(summarise({ roster, events, from: 'a', to: 'b', team: 'video' }).teams.map(t => t.team), ['Video']);
  assert.deepEqual(summarise({ roster, events, from: 'a', to: 'b', person: 'diana' }).teams.flatMap(t => t.people.map(p => p.id)), ['diana', 'diana']);
});

test('GitHub App JWT verifies with the app public key', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const jwt = githubAppJwt(123, pem.replace(/\n/g, '\\n'), 1000);
  const [h, p, sig] = jwt.split('.');
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, sig, 'base64url'));
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iat: 940, exp: 1540, iss: '123' });
});

// A fake fetch: routes by URL substring, records calls.
const fakeHttp = routes => { const calls = []; const http = async (url, opts = {}) => { calls.push({ url, opts }); const hit = Object.entries(routes).find(([k]) => url.includes(k));
  const [status, body] = hit ? (typeof hit[1] === 'function' ? hit[1](url) : hit[1]) : [404, { message: 'not found' }]; return { ok: status < 300, status, json: async () => body }; }; http.calls = calls; return http; };

test('collectGithub with a token: only repos pushed in the window, empty repo tolerated', async () => {
  const http = fakeHttp({
    '/orgs/twolionsco/repos': [200, [{ name: 'a', full_name: 'twolionsco/a', pushed_at: '2026-11-17T10:00:00Z' }, { name: 'b', full_name: 'twolionsco/b', pushed_at: '2026-10-01T00:00:00Z' }, { name: 'e', full_name: 'twolionsco/e', pushed_at: '2026-11-17T10:00:00Z' }]],
    '/repos/twolionsco/a/commits': [200, [{ sha: '1', commit: { message: 'x', author: { date: '2026-11-17T10:00:00Z' } }, author: { login: 'macdev' }, parents: [{}] }]],
    '/repos/twolionsco/e/commits': [409, { message: 'Git Repository is empty.' }],
    '/pulls': [200, []],
  });
  const r = await collectGithub({ http, org: 'twolionsco', key: 'ghp_x', ...win });
  assert.equal(r.events.length, 1);
  assert.ok(!http.calls.some(c => c.url.includes('/repos/twolionsco/b/')));
  assert.equal(http.calls[0].opts.headers.Authorization, 'Bearer ghp_x');
});

test('collectAsana: per person, skips people not in the workspace', async () => {
  const http = fakeHttp({
    'assignee=nobody': [400, { errors: [{ message: 'Not a user in workspace' }] }],
    '/tasks?': [200, { data: [{ gid: '1', name: 'Edit reel', completed: true, completed_at: '2026-11-17T12:00:00Z' }] }],
  });
  const r = await collectAsana({ http, token: 't', workspace: 'w', emails: ['shedrack@twolions.co', 'nobody@twolions.co'], ...win, today: '2026-11-17' });
  assert.equal(r.events.length, 1); assert.equal(r.notes.length, 1);
  assert.deepEqual(Object.keys(r.overdue), ['shedrack@twolions.co']);
});

test('collectAirtable: tables without who-fields are reported, not guessed', async () => {
  const http = fakeHttp({
    '/meta/bases/app1/tables': [200, { tables: [{ id: 't1', name: 'Leads', fields: [{ id: 'fC', type: 'createdBy' }] }, { id: 't2', name: 'Notes', fields: [{ id: 'x', type: 'singleLineText' }] }] }],
    '/meta/bases': [200, { bases: [{ id: 'app1', name: 'CRM' }, { id: 'app2', name: 'Other' }] }],
    '/v0/app1/t1': [200, { records: [{ id: 'r', createdTime: '2026-11-17T09:00:00Z', fields: { fC: { id: 'u', email: 'diana@twolions.co' } } }] }],
  });
  const r = await collectAirtable({ http, token: 't', baseIds: ['app1'], ...win });
  assert.equal(r.events.length, 1);
  assert.match(r.notes[0], /CRM \/ Notes/);
  assert.ok(http.calls.some(c => c.url.includes('returnFieldsByFieldId=true') && c.url.includes('fields%5B%5D=fC')));
});

test('collectFigma: v2 folders with subfolders; falls back to v1 projects', async () => {
  const today = '2026-11-17T10:00:00Z';
  const v2 = fakeHttp({
    '/v2/teams/T/folders': [200, { folders: [{ id: 'F1', name: 'Web' }] }],
    '/v2/folders/F1/folders': [200, { folders: [{ id: 'F2', name: 'Web / Old' }] }],
    '/v2/folders/F2/folders': [200, { folders: [] }],
    '/v2/folders/F1/files': [200, { files: [{ key: 'K1', name: 'Site', last_modified: today }] }],
    '/v2/folders/F2/files': [200, { files: [{ key: 'K2', name: 'Old', last_modified: '2026-01-01T00:00:00Z' }] }],
    '/files/K1/versions': [200, { versions: [{ created_at: today, user: { id: 'u', handle: 'Mac E' } }] }],
    '/files/K1/comments': [200, { comments: [] }],
  });
  const r = await collectFigma({ http: v2, token: 't', teamIds: ['T'], ...win });
  assert.equal(r.events.length, 1); assert.equal(r.events[0].project, 'Web');
  assert.ok(!v2.calls.some(c => c.url.includes('/files/K2/')));
  const v1 = fakeHttp({
    '/v2/teams/T/folders': [403, { message: "You don't seem to have permission to do that." }],
    '/v1/teams/T/projects': [200, { projects: [{ id: 'P', name: 'Web' }] }],
    '/v1/projects/P/files': [200, { files: [{ key: 'K1', name: 'Site', last_modified: today }] }],
    '/files/K1/versions': [200, { versions: [{ created_at: today, user: { id: 'u', handle: 'Mac E' } }] }],
    '/files/K1/comments': [200, { comments: [] }],
  });
  assert.equal((await collectFigma({ http: v1, token: 't', teamIds: ['T'], ...win })).events.length, 1);
});
