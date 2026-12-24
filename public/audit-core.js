// Deterministic, advisory payroll audit. No writes, no external link fetching.
// Classifies each entry for Mary Jane: ready_for_approval (no exception found; a recommendation, she approves),
// requires_clarification (ask the contractor; followUpDraft has the message), requires_manager_review.
export const VERSION = '1.0.0';
export const monthOK = v => typeof v === 'string' && /^20\d{2}-(0[1-9]|1[0-2])$/.test(v);
export const dateOK = v => typeof v === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
export const watDate = (t = Date.now()) => new Date(t + 3600000).toISOString().slice(0,10);
export const round = v => Math.round((v + Number.EPSILON) * 100) / 100;
export const min = t => {
  const m = typeof t === 'string' && /^(\d{1,2}):(\d{2})$/.exec(t);
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};
const num = v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : null;
const status = e => ['draft','submitted','approved','rejected'].includes(e.status) ? e.status : 'unknown';
const hours = e => num(e.hours);
const text = (v, n=500) => typeof v === 'string' ? v.slice(0,n) : '';
const groupKey = (a,b) => JSON.stringify([a,b]);

// Do not leak bearer credentials via signed attachment URLs (or fetch arbitrary URLs).
// Only expose canonical document/work-channel URLs for allowlisted evidence hosts;
// all other URLs are represented by host and a proof reference.
const SECRET = /^(?:token|access_token|auth|authorization|key|api_key|signature|sig|credential|code|password|x-amz-.*|x-goog-.*)$/i;
function parseProof(raw) {
  if (typeof raw !== 'string' || /\s/.test(raw.trim()) || /(?:%20|%0a|%0d)(?:https?(?:%3a|:)|www\.)/i.test(raw)) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') || u.port) return null;
    const hadSecret = [...u.searchParams.keys()].some(k => SECRET.test(k));
    // Comparison ignores query/fragment to detect repeated references. Preserve resource identity
    // in comparison when well-known URL shapes use an id query.
    const identity = u.searchParams.get('id');
    const path = u.pathname.replace(/\/$/, '') || '/';
    const key = u.origin + path + (identity && !hadSecret ? '?id=' + identity : '');
    const slack = /(?:^|\.)slack\.com$/.test(u.hostname) && /^\/archives\/[CG][A-Z0-9]+\/p\d{16}$/.test(path);
    const drive = u.hostname === 'docs.google.com' && /^\/(document|spreadsheets|presentation)\/d\/[A-Za-z0-9_-]+(?:\/edit)?$/.test(path)
      || u.hostname === 'drive.google.com' && /^\/file\/d\/[A-Za-z0-9_-]+(?:\/view)?$/.test(path);
    const github = u.hostname === 'github.com' && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(commit\/[a-f0-9]{7,64}|pull\/\d+|issues\/\d+)$/.test(path);
    const gmail = u.hostname === 'mail.google.com' && /^\/mail\/u\/\d+$/.test(path) &&
      /^#(?:inbox|sent|all|search\/[^/]+)\/[A-Za-z0-9_-]+$/.test(u.hash);
    const safeUrl = !hadSecret && (slack || drive || github || (gmail && !u.hash.startsWith('#search'))) ? u.origin + path + (gmail ? u.hash : '') : null;
    // Gmail fragment identifies the message; don't merge every Gmail message into one proof.
    const proofKey = gmail ? u.origin + path + u.hash : key;
    return { key: proofKey, host: u.hostname, url: safeUrl, generic: path === '/' || /^\/(home|dashboard|login|app)$/.test(path), slack };
  } catch { return null; }
}
function proofs(e) {
  const raw = [...new Set([e.proofLink, ...(Array.isArray(e.proofLinks) ? e.proofLinks : [])].filter(x => typeof x === 'string' && x.trim()))];
  const links = raw.map(parseProof).filter(Boolean);
  const files = (Array.isArray(e.proofFiles) ? e.proofFiles : []).filter(f => f && (typeof f.id === 'string' && f.id.startsWith('proofs/') || parseProof(f.url)));
  return { raw, links, files };
}
const flag = (code, severity, message) => ({ code, severity, message });
const flagsBy = new Map([
  ['HOURS_MISMATCH','manager'],['INVALID_TIME','manager'],['INVALID_DATE','manager'],['UNKNOWN_STATUS','manager'],
  ['OVERLAP','manager'],['DUPLICATE','manager'],['UNKNOWN_CONTRACTOR','manager'],
  ['MISSING_RATE','manager'],['RATE_MISMATCH','manager'],['APPROVED_EXCEPTION','manager']
]);
const add = (m,id,f) => { const arr=m.get(id); if (!arr.some(x=>x.code===f.code && x.message===f.message)) arr.push(f); };
const severity = code => flagsBy.get(code) || 'clarification';
const issue = (code, message) => flag(code,severity(code),message);

export function buildAudit({month, entries, roster, pay, settings={}, now=Date.now()}) {
  if (!monthOK(month)) throw new Error('month must be YYYY-MM');
  const rows = entries.filter(e=>e.month===month);
  const rosterMap = new Map(roster.map(r=>[r.id,r]));
  const payMap = new Map(pay.map(p=>[p.id,p]));
  const findings = new Map(rows.map(e=>[e.id,[]]));
  const eProofs = new Map(rows.map(e=>[e.id,proofs(e)]));
  const days = new Map(), dupes = new Map(), shared = new Map();
  for (const e of rows) {
    const a=min(e.start), b=min(e.end), h=hours(e), p=eProofs.get(e.id);
    if (status(e)==='rejected') continue;
    if (!dateOK(e.date) || e.date.slice(0,7)!==month || e.date>watDate(now)) add(findings,e.id,issue('INVALID_DATE','Work date is invalid, future-dated, or outside the selected month.'));
    if (!rosterMap.has(e.contractorId)) add(findings,e.id,issue('UNKNOWN_CONTRACTOR','Entry does not match a roster record.'));
    if (status(e)==='unknown') add(findings,e.id,issue('UNKNOWN_STATUS','Entry has an unrecognized approval status.'));
    if (a===null || b===null || b<=a) add(findings,e.id,issue('INVALID_TIME','Start and end times are invalid or not increasing.'));
    else if (h===null || h<=0 || Math.abs(h-round((b-a)/60))>0.005) add(findings,e.id,issue('HOURS_MISMATCH','Logged duration differs from start/end; reconcile before payroll.'));
    if (p.links.length===0 && p.files.length===0) add(findings,e.id,issue('MISSING_PROOF','No usable proof link or attachment reference.'));
    if (p.links.length<p.raw.length) add(findings,e.id,issue('MALFORMED_PROOF','One or more links are malformed or bundled; provide separate links.'));
    if (p.links.some(x=>x.generic)) add(findings,e.id,issue('GENERIC_PROOF','A general homepage/dashboard link is not task-specific evidence.'));
    if (text(e.task).trim().length<10 || !text(e.project).trim()) add(findings,e.id,issue('VAGUE_TASK','Clarify the specific task, output and project.'));
    if (num(e.outputs)===null || !Number.isInteger(num(e.outputs)) || num(e.outputs)<0) add(findings,e.id,issue('INVALID_OUTPUT_COUNT','Output count is missing or invalid.'));
    // Only a posting date; does not prove attendance, actual duration, or date of work.
    for (const l of p.links) {
      if (l.slack && dateOK(e.date)) {
        const ts= /\/p(\d{10})\d{6}$/.exec(new URL(l.url || l.key).pathname);
        if (ts && watDate(Number(ts[1])*1000)!==e.date)
          add(findings,e.id,issue('SLACK_DATE_MISMATCH','Slack proof was posted on a different WAT date; confirm work date and evidence.'));
      }
    }
    const key=groupKey(e.contractorId,e.date);
    if (!days.has(key)) days.set(key,[]);
    days.get(key).push(e);
    if (a!==null && b!==null && b>a) {
      const k=JSON.stringify([e.contractorId,e.date,a,b,text(e.project).trim().toLowerCase(),text(e.task).trim().toLowerCase()]);
      if (!dupes.has(k)) dupes.set(k,[]);
      dupes.get(k).push(e);
    }
    for(const proofKey of new Set([...p.links.map(x=>x.key),...p.files.map(f=>f.id || parseProof(f.url)?.key).filter(Boolean)])) {
      const k=groupKey(e.contractorId,proofKey);
      if (!shared.has(k)) shared.set(k,[]);
      shared.get(k).push(e);
    }
  }
  for(const group of days.values()) {
    const hh=round(group.reduce((s,e)=>s+Math.max(0,hours(e)??0),0));
    if(hh>10) for(const e of group) add(findings,e.id,issue('LONG_DAY','More than 10 hours logged on this day; clarify the activity breakdown.'));
    const sorted=group.filter(e=>min(e.start)!==null && min(e.end)!==null && min(e.end)>min(e.start)).sort((a,b)=>min(a.start)-min(b.start));
    for(let i=0;i<sorted.length;i++) for(let j=i+1;j<sorted.length && min(sorted[j].start)<min(sorted[i].end);j++) {
      add(findings,sorted[i].id,issue('OVERLAP','Time overlaps another entry for the same contractor and date.'));
      add(findings,sorted[j].id,issue('OVERLAP','Time overlaps another entry for the same contractor and date.'));
    }
  }
  for(const group of dupes.values()) if(group.length>1) for(const e of group) add(findings,e.id,issue('DUPLICATE','Identical contractor/date/time/project/task appears more than once; investigate.'));
  // The same proof on several blocks of one day is normal (one piece of work split into time blocks); across days it is repeated proof.
  for(const group of shared.values()){
    const dates=new Set(group.map(e=>e.date));
    if(dates.size>1) for(const e of group) add(findings,e.id,issue('REUSED_PROOF',`The same proof is used on ${dates.size} different days (${group.length} entries) this month. Give task-specific proof for this day.`));
  }

  const denominator=(num(settings.hoursPerWeek)??50)*(num(settings.weeksPerMonth)??4);
  const payroll=[];
  for (const cid of new Set([...rosterMap.keys(),...rows.map(e=>e.contractorId)])) {
    const person=rosterMap.get(cid), p=payMap.get(cid)||{}, mine=rows.filter(e=>e.contractorId===cid);
    if(person?.active===false && !mine.length) continue;
    const rate=num(p.rate), salary=num(p.salary), expected=salary!==null && salary>0 && denominator>0 ? round(salary/denominator):null;
    const approved=mine.filter(e=>status(e)==='approved'), pending=mine.filter(e=>['draft','submitted'].includes(status(e)));
    const sum=list=>round(list.reduce((s,e)=>s+Math.max(0,hours(e)??0),0));
    const approvedHours=sum(approved), pendingHours=sum(pending);
    const flags=[];
    if(mine.some(e=>status(e)!=='rejected') && (rate===null || rate<=0)) flags.push(issue('MISSING_RATE','No valid hourly rate; amount is unknown, not zero owed.'));
    if(rate!==null && rate>0 && expected!==null && Math.abs(rate-expected)>0.005) flags.push(issue('RATE_MISMATCH','Stored rate differs from salary / configured monthly hours; confirm agreed rate.'));
    if(num(p.capHours ?? person?.capHours)>0 && sum(mine.filter(e=>status(e)!=='rejected'))>num(p.capHours ?? person?.capHours)) flags.push(issue('OVER_CAP','Logged hours exceed configured cap; verify without automatically reducing pay.'));
    if(!person) flags.push(issue('UNKNOWN_CONTRACTOR','Missing roster record.'));
    // Rate and cap problems are payroll findings (get_payroll_summary, dashboard Payroll checks), not reasons to hold a person's hours;
    // only a missing roster record is put on the entries too.
    for(const e of mine.filter(e=>status(e)!=='rejected')) for(const f of flags.filter(f=>f.code==='UNKNOWN_CONTRACTOR')) add(findings,e.id,f);
    payroll.push({contractorId:cid,name:person?.name||cid,approvedHours,pendingHours,returnedHours:sum(mine.filter(e=>status(e)==='rejected')),
      rate:rate!==null&&rate>0?rate:null,expectedRate:expected,
      estimatedPayable:rate!==null&&rate>0?round(approvedHours*rate):(approvedHours===0?0:null),
      flags});
  }
  const results=rows.map(e=>{
    const fs=findings.get(e.id), p=eProofs.get(e.id), state=status(e);
    if (state==='approved' && fs.length) fs.push(issue('APPROVED_EXCEPTION','Already approved; a manager must reconcile this exception. Do not change approval automatically.'));
    const classification=state==='rejected'?'returned':state==='draft'?'draft':fs.some(x=>x.severity==='manager')?'requires_manager_review':fs.length?'requires_clarification':state==='approved'?'approved_no_exception':'ready_for_approval';
    const proofRefs=[...p.links.map((x,i)=>({ref:`link-${i+1}`,host:x.host,url:x.url,redacted:!x.url})),
      ...p.files.map((f,i)=>({ref:`file-${i+1}`,name:text(f.name,150),type:text(f.type,100)}))];
    return {id:e.id,contractorId:e.contractorId,name:rosterMap.get(e.contractorId)?.name||e.contractorId,date:e.date,month,
      start:e.start,end:e.end,hours:hours(e),project:text(e.project,150),task:text(e.task,1500),outputs:num(e.outputs),
      status:state,source:text(e.source,60),submittedAt:text(e.submittedAt,40),decidedAt:text(e.decidedAt,40),
      proofRefs,evidenceStatus:'not_independently_verified',classification,flags:fs,
      followUpDraft:fs.length && ['submitted','approved'].includes(state)?`Hi ${rosterMap.get(e.contractorId)?.name||'there'}, please clarify your ${e.date} entry (${e.start}–${e.end}): ${fs.filter(f=>f.code!=='APPROVED_EXCEPTION').map(f=>f.message).join(' ')}`:null};
  }).sort((a,b)=>String(a.date).localeCompare(String(b.date))||String(a.contractorId).localeCompare(String(b.contractorId))||String(a.start).localeCompare(String(b.start))||a.id.localeCompare(b.id));
  const counts={}, statusCounts={}, hoursByStatus={};
  for(const r of results){counts[r.classification]=(counts[r.classification]||0)+1;statusCounts[r.status]=(statusCounts[r.status]||0)+1;hoursByStatus[r.status]=round((hoursByStatus[r.status]||0)+(Math.max(0,r.hours??0)));}
  const knownTotal=round(payroll.reduce((s,p)=>s+(p.estimatedPayable??0),0));
  return {month,version:VERSION,computedAt:new Date(now).toISOString(),results,payroll,summary:{entries:results.length,counts,statusCounts,hoursByStatus,
    flagged:results.filter(r=>r.flags.length).length,approvedExceptions:results.filter(r=>r.flags.some(f=>f.code==='APPROVED_EXCEPTION')).length,
    knownApprovedPayable:knownTotal,payrollIncomplete:payroll.some(p=>p.estimatedPayable===null || p.flags.some(f=>['RATE_MISMATCH','UNKNOWN_CONTRACTOR'].includes(f.code))) || results.some(r=>r.status==='unknown'||r.status==='approved'&&r.flags.some(f=>f.code==='APPROVED_EXCEPTION')),
    evidenceVerified:0}};
}
