import test from 'node:test';
import assert from 'node:assert/strict';
import { validateReport, overlapProblems, scoreDays, dayTotals, todayWAT } from '../lib.js';
const now = Date.parse('2026-11-05T15:00:00Z');
const good = { date: '2026-11-05', tasks: [
  { start: '9:00', end: '10:30', project: 'Alpha City', task: 'Screened six candidate profiles', outputs: 6, proofLinks: ['https://docs.google.com/x'] },
  { start: '10:30', end: '11:00', project: 'Alpha City', task: 'Called candidate to follow up', outputs: 1, fileNames: ['call.png'] }] };
test('valid report passes and pads times', () => {
  const r = validateReport(good, { fileNames: ['call.png'], now });
  assert.deepEqual(r.problems, []); assert.equal(r.tasks[0].start, '09:00'); assert.equal(r.tasks[0].hours, 1.5);
});
test('missing proof, overlap, future date are reported', () => {
  const r = validateReport({ date: '2026-11-06', tasks: [{ ...good.tasks[0], proofLinks: [] }, { ...good.tasks[1], start: '10:00', fileNames: ['nope.png'] }] }, { now });
  assert.ok(r.problems.some(p => /future/.test(p)));
  assert.ok(r.problems.some(p => /Task 1: add proof/.test(p)));
  assert.ok(r.problems.some(p => /Task 2: add proof/.test(p)));
  assert.ok(r.problems.some(p => /overlap/.test(p)));
});
test('overlap with saved entries', () => {
  assert.equal(overlapProblems([{ start: '09:00', end: '10:00' }], [{ start: '09:30', end: '11:00', task: 'x' }]).length, 1);
  assert.equal(overlapProblems([{ start: '09:00', end: '10:00' }], [{ start: '10:00', end: '11:00', task: 'x' }]).length, 0);
});
test('scoring compares with team median', () => {
  const base = dayTotals([
    { contractorId: 'a', date: '2026-11-02', hours: 8, outputs: 16, proofLink: 'https://x.io' },
    { contractorId: 'b', date: '2026-11-02', hours: 8, outputs: 8, proofLink: 'https://x.io' },
    { contractorId: 'c', date: '2026-11-02', hours: 8, outputs: 12, proofLink: 'https://x.io' }]);
  const [s] = scoreDays(dayTotals([{ contractorId: 'a', date: '2026-11-03', hours: 8, outputs: 24, proofLink: 'https://x.io' }]), base);
  assert.equal(s.score, 5); assert.equal(s.recommendation, 'approve');
  const [w] = scoreDays(dayTotals([{ contractorId: 'b', date: '2026-11-03', hours: 8, outputs: 4 }]), base);
  assert.equal(w.score, 1); assert.equal(w.recommendation, 'review'); assert.ok(w.issues.length);
  const [n] = scoreDays(dayTotals([{ contractorId: 'b', date: '2026-11-03', hours: 8, outputs: 4 }]), []);
  assert.equal(n.score, null);
});
test('today in WAT', () => assert.equal(todayWAT(Date.parse('2026-11-05T23:30:00Z')), '2026-11-06'));
import { blocksFromEvents } from '../lib.js';
test('activity timestamps become Lagos time blocks', () => {
  const r = blocksFromEvents('2026-11-06', [
    { at: '2026-11-06T16:56:10Z', source: 'slack', what: 'posted logging instructions', link: 'https://x.slack.com/archives/C1/p1' },
    { at: '1793984220.000200', source: 'slack', what: 'shared tracker link' },           // 2026-11-06T16:57:00Z
    { at: '2026-11-06T10:05:00+01:00', source: 'gmail', what: 'emailed Sarah', link: 'https://mail.google.com/x' },
    { at: '2026-11-06T10:20:00', what: 'no zone' },
    { at: '2026-11-05T22:30:00Z', what: 'Lagos 23:30 the day before' },
  ]);
  assert.deepEqual(r.blocks.map(b => `${b.start}-${b.end}`), ['09:50-10:20', '17:40-18:15']);
  assert.equal(r.blocks[1].activity.length, 2);
  assert.deepEqual(r.blocks[1].proofLinks, ['https://x.slack.com/archives/C1/p1']);
  assert.equal(r.skipped.length, 2);
});
test('close blocks merge instead of overlapping', () => {
  const r = blocksFromEvents('2026-11-06', [{ at: '2026-11-06T09:00:00+01:00' }, { at: '2026-11-06T10:00:00+01:00' }], { gap: 60 });
  assert.deepEqual(r.blocks.map(b => `${b.start}-${b.end}`), ['08:45-10:15']);
});
test('accepted and organised meetings count for their scheduled time; others are dropped', () => {
  const r = blocksFromEvents('2026-11-06', [
    { at: '2026-11-06T11:00:00+01:00', end: '2026-11-06T11:45:00+01:00', source: 'calendar', what: 'HR sync', response: 'accepted' },
    { at: '2026-11-06T11:30:00+01:00', source: 'slack', what: 'posted notes' },                 // inside/next to the meeting: merged
    { at: '2026-11-06T14:00:00+01:00', end: '2026-11-06T15:00:00+01:00', what: 'TwoLambda', response: 'organizer' },
    { at: '2026-11-06T16:00:00+01:00', end: '2026-11-06T17:00:00+01:00', what: 'Declined call', response: 'declined' },
    { at: '2026-11-06T18:00:00+01:00', end: '2026-11-06T19:00:00+01:00', what: 'No response' },
  ]);
  assert.deepEqual(r.blocks.map(b => `${b.start}-${b.end}`), ['11:00-11:45', '14:00-15:00']);
  assert.equal(r.skipped.length, 2);
});
test('a Meet call counts for the time actually spent, including an overrun', () => {
  const r = blocksFromEvents('2026-11-06', [
    { at: '2026-11-06T10:58:00+01:00', end: '2026-11-06T12:17:00+01:00', source: 'meet', what: 'HR sync (in the call 79 min)', response: 'attended' },
  ]);
  assert.deepEqual(r.blocks.map(b => `${b.start}-${b.end}`), ['10:55-12:20']);
});
import { zoomRowMatches, proofMime } from '../lib.js';
test('Zoom rows match by email first, then by full name only', () => {
  const who = { emails: ['emmanuel.macanthony@twolions.co', 'emmanuel@twolions.co'], names: ['Emmanuel (test)', 'Emmanuel Macanthony'] };
  assert.equal(zoomRowMatches({ user_email: 'Emmanuel@twolions.co', name: 'x' }, who), true);
  assert.equal(zoomRowMatches({ user_email: 'bradford@twolions.co', name: 'Emmanuel Macanthony' }, who), false); // someone else's email wins
  assert.equal(zoomRowMatches({ name: 'Emmanuel MacAnthony (Two Lions)' }, who), true);
  assert.equal(zoomRowMatches({ name: 'Emmanuel' }, who), false);         // a first name alone never counts
  assert.equal(zoomRowMatches({ name: 'Emmanuel Okoro' }, who), false);    // one-word name never matches a longer one
  assert.equal(zoomRowMatches({ name: 'Mary' }, { emails: [], names: ['Mary Jane Amadi'] }), false);
  assert.equal(zoomRowMatches({ name: "Mary Jane Amadi's iPhone" }, { emails: [], names: ['Mary Jane Amadi'] }), true);
});

test('proofMime accepts PDFs and images that arrive without a type', () => {
  assert.equal(proofMime('file_abc', 'application/octet-stream', Buffer.from('%PDF-1.7 ...')), 'application/pdf');
  assert.equal(proofMime('x', '', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0])), 'image/png');
  assert.equal(proofMime('Report.DOCX', 'application/octet-stream', Buffer.from('PK..')), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(proofMime('a.pdf', 'application/pdf; charset=binary', null), 'application/pdf');
  assert.equal(proofMime('a.exe', 'application/octet-stream', Buffer.from('MZ')), null);
});

import { dayTable } from '../lib.js';
test('dayTable always shows time slots and the total', () => {
  const t = dayTable({ date: '2026-11-10', tasks: [
    { start: '11:00', end: '12:30', hours: 1.5, project: 'Alpha City', task: 'Screened | candidates', outputs: 6, outputType: 'profiles', proofLinks: ['https://x.slack.com/a'], fileNames: [] },
    { start: '09:00', end: '10:00', hours: 1, project: 'Ops', task: 'Call with vendor', outputs: 1, proofLinks: [], fileNames: ['f1'] }] });
  assert.match(t, /Tue,? 10 Nov 2026: 2 tasks, 2\.5 h/);
  assert.match(t, /\| 1 \| 09:00–10:00 \| 1 \| Ops .* screenshot \|/);
  assert.match(t, /\| 2 \| 11:00–12:30 \| 1\.5 \| Alpha City \| Screened \/ candidates \| 6 profiles \| \[link 1\]/);
});
