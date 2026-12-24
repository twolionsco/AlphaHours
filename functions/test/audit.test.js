import test from 'node:test';
import assert from 'node:assert/strict';
import {buildAudit,dateOK,monthOK} from '../audit-core.js';
import {callAuditTool,selectRows,requireManager,AUDIT_TOOLS,reconcileExpected} from '../audit-service.js';
const month='2026-11', now=Date.parse('2026-12-23T15:00:00Z');
const roster=[{id:'a',name:'Person A'},{id:'b',name:'Person B'}];
const pay=[{id:'a',rate:10,salary:2000},{id:'b',rate:20,salary:4000}];
const e=(id,patch={})=>({id,month,date:'2026-11-03',start:'09:00',end:'10:00',hours:1,contractorId:'a',project:'Internal',task:'Completed specific documented work',outputs:1,status:'submitted',proofLink:'https://docs.google.com/document/d/abc123/edit',...patch});
const audit=entries=>buildAudit({month,entries,roster,pay,now});
const codes=r=>r.flags.map(f=>f.code);
test('clean entry remains unverified, never automatically approved',()=>{
  const r=audit([e('1')]).results[0]; assert.equal(r.classification,'ready_for_approval');assert.equal(r.evidenceStatus,'not_independently_verified');assert.equal(r.status,'submitted');assert.deepEqual(r.flags,[]);
});
test('mismatch and invalid dates/times produce manager flags',()=>{
  const a=audit([e('1',{hours:2,date:'2026-11-31'}),e('2',{start:'26:00'})]);
  assert.ok(codes(a.results.find(r=>r.id==='1')).includes('INVALID_DATE'));
  assert.ok(codes(a.results.find(r=>r.id==='1')).includes('HOURS_MISMATCH'));
  assert.ok(codes(a.results.find(r=>r.id==='2')).includes('INVALID_TIME'));
  assert.equal(dateOK('2026-02-30'),false);assert.equal(monthOK('2026-13'),false);
});
test('overlaps, exact duplicates, repeat proofs; touching intervals not overlapping',()=>{
  const a=audit([e('1'),e('2'),e('3',{start:'10:00',end:'11:00',date:'2026-11-04'}),e('4',{contractorId:'b'})]);
  assert.ok(codes(a.results.find(r=>r.id==='1')).includes('DUPLICATE'));
  assert.ok(codes(a.results.find(r=>r.id==='2')).includes('OVERLAP'));
  assert.ok(codes(a.results.find(r=>r.id==='3')).includes('REUSED_PROOF'));
  assert.ok(!codes(a.results.find(r=>r.id==='3')).includes('OVERLAP'));
  assert.deepEqual(codes(a.results.find(r=>r.id==='4')),[]);
});
test('returned entry does not contaminate audit; draft overlap considered',()=>{
  const a=audit([e('1'),e('2',{status:'rejected'}),e('3',{status:'draft',start:'09:30',end:'10:30'})]);
  assert.equal(a.results.find(r=>r.id==='2').classification,'returned');
  assert.ok(codes(a.results.find(r=>r.id==='1')).includes('OVERLAP'));
  assert.equal(a.results.find(r=>r.id==='3').classification,'draft');
});
test('generic and malformed proof flags; secret URLs not exposed; attachment accepted as reference only',()=>{
  const a=audit([e('1',{proofLink:'https://mercury.com/'}),e('2',{date:'2026-11-04',proofLink:'https://x.com/abc https://y.com/xyz'}),
  e('3',{date:'2026-11-05',proofLink:'https://firebasestorage.googleapis.com/v0/b/test/o/file?alt=media&token=DO_NOT_LEAK'}),
  e('4',{date:'2026-11-06',proofLink:'',proofFiles:[{id:'proofs/id/pic.png',url:'https://files.example.com/pic?token=DO_NOT_LEAK',name:'pic.png'}]})]);
  assert.ok(codes(a.results[0]).includes('GENERIC_PROOF'));assert.ok(codes(a.results[1]).includes('MALFORMED_PROOF'));
  assert.equal(a.results[2].proofRefs[0].url,null);assert.ok(!JSON.stringify(a).includes('DO_NOT_LEAK'));
  assert.ok(!codes(a.results[3]).includes('MISSING_PROOF'));assert.equal(a.results[3].evidenceStatus,'not_independently_verified');
});
test('Slack posting date mismatch is clarification not proof of fraud',()=>{
  const ts=String(Date.parse('2026-11-22T15:37:00Z')/1000)+'123456';
  const r=audit([e('1',{date:'2026-11-20',proofLink:'https://team.slack.com/archives/CABC123/p'+ts})]).results[0];
  assert.ok(codes(r).includes('SLACK_DATE_MISMATCH'));assert.equal(r.classification,'requires_clarification');
});
test('approved exception stays approved and remains in estimate; pending/returned excluded',()=>{
  const a=audit([e('1',{status:'approved',proofLink:''}),e('2',{status:'submitted',date:'2026-11-04'}),e('3',{status:'rejected',date:'2026-11-05'})]);
  assert.equal(a.results[0].status,'approved');assert.equal(a.results[0].classification,'requires_manager_review');
  assert.ok(codes(a.results[0]).includes('APPROVED_EXCEPTION'));
  assert.equal(a.payroll[0].estimatedPayable,10);assert.equal(a.payroll[0].pendingHours,1);assert.equal(a.summary.knownApprovedPayable,10);
  assert.equal(a.summary.payrollIncomplete,true);
});
test('missing rate reports unknown owed; rates use app formula and discrepancies flagged',()=>{
  const a=buildAudit({month,entries:[e('1',{status:'approved'}),e('2',{contractorId:'b',status:'approved'})],roster,pay:[{id:'a',rate:9,salary:2000}],now});
  assert.ok(a.payroll[0].flags.some(f=>f.code==='RATE_MISMATCH'));assert.equal(a.payroll[0].estimatedPayable,9);
  assert.equal(a.payroll[1].estimatedPayable,null);assert.equal(a.summary.payrollIncomplete,true);
});
test('page filters preserve official status and bounds',()=>{
  const a=audit([e('1'),e('2',{status:'approved',date:'2026-11-04'})]);
  const p=selectRows(a,{limit:1});assert.equal(p.rows.length,1);assert.equal(p.nextOffset,1);
  assert.equal(selectRows(a,{status:'approved'}).total,1);assert.throws(()=>selectRows(a,{limit:99}));
});
const fixtureDb=()=>{
  const reads=[];
  const snap=(records)=>({docs:records.map(r=>({id:r.id,data:()=>r}))});
  const db={doc:path=>({get:async()=>{reads.push(path);return {exists:path==='managers/manager@example.com',data:()=>path==='settings/main'?{}:undefined};}}),
    collection:name=>({get:async()=>{reads.push(name);return snap(name==='roster'?roster:name==='pay'?pay:[]);},
      where:(field,op,v)=>({get:async()=>{reads.push(name);assert.equal(field,'month');assert.equal(op,'==');return snap([e('1')].filter(r=>r.month===v));}})})};return {db,reads};
};
const manager={email:'manager@example.com',email_verified:true,scopes:['hours.audit.read']};
test('manager gate denies contractor, unverified and missing audit scope before any data reads',async()=>{
  const {db,reads}=fixtureDb();
  for(const principal of [{...manager,email:'contractor@example.com'},{...manager,email_verified:false},{...manager,scopes:[]}])await assert.rejects(callAuditTool(db,principal,'get_payroll_summary',{month}));
  assert.ok(reads.every(r=>r.startsWith('managers/')));
});
test('verified manager with audit grant gets live read; allowlist prevents arbitrary write tools',async()=>{
  const {db,reads}=fixtureDb();
  const r=await callAuditTool(db,manager,'get_team_timesheets',{month});assert.equal(r.total,1);
  assert.ok(reads.includes('entries'));assert.ok(reads.includes('pay'));
  await assert.rejects(callAuditTool(db,manager,'approve_all',{month}));assert.equal(AUDIT_TOOLS.length,5);
});
test('manager access revoked by live role lookup; Firebase session path allows manager only',async()=>{
  const {db}=fixtureDb();
  assert.equal(await requireManager(db,{email:'manager@example.com',email_verified:true},{requireScope:false}),'manager@example.com');
  await assert.rejects(requireManager(db,{email:'former@example.com',email_verified:true},{requireScope:false}));
});

test('manager-supplied expected status catches approved-in-error and absent entry without mutation',()=>{
  const a=audit([e('known',{status:'approved'})]);
  const f=reconcileExpected(a,[{id:'known',expectedStatus:'rejected'},{id:'absent',expectedStatus:'submitted'}]);
  assert.deepEqual(f.map(x=>x.code),['STATUS_CONFLICT','EXPECTED_ENTRY_MISSING']);
  assert.equal(a.results[0].status,'approved');
});
import {summariseWeek,lastMonday} from '../audit-service.js';
test('three classifications Mary Jane asked for',()=>{
  const a=audit([e('1'),e('2',{date:'2026-11-04',proofLink:'',task:'short'}),e('3',{proofLink:'https://docs.google.com/document/d/u3x/edit',date:'2026-11-05',hours:3})]);
  const c=id=>a.results.find(r=>r.id===id).classification;
  assert.equal(c('1'),'ready_for_approval');assert.equal(c('2'),'requires_clarification');assert.equal(c('3'),'requires_manager_review');
  assert.match(a.results.find(r=>r.id==='2').followUpDraft,/please clarify/);
});
test('weekly summary covers Monday to Sunday only and lists people with issues',()=>{
  const a=audit([e('1',{proofLink:'https://docs.google.com/document/d/u1x/edit',date:'2026-11-02'}),e('2',{proofLink:'https://docs.google.com/document/d/u2x/edit',date:'2026-11-08',hours:5}),e('3',{proofLink:'https://docs.google.com/document/d/u3x/edit',date:'2026-11-09'})]);
  const w=summariseWeek([a],'2026-11-02');
  assert.equal(w.entries,2);assert.equal(w.weekEnd,'2026-11-08');
  assert.equal(w.byClassification.ready_for_approval,1);assert.equal(w.byClassification.requires_manager_review,1);
  assert.equal(w.peopleWithIssues[0].name,'Person A');
  assert.equal(lastMonday('2026-12-28'),'2026-12-21');assert.equal(lastMonday('2026-12-24'),'2026-12-14');
});
test('same proof on several blocks of one day is not repeated proof',()=>{
  const a=audit([e('1'),e('2',{start:'10:00',end:'11:00'})]);
  assert.deepEqual(codes(a.results[0]),[]);assert.deepEqual(codes(a.results[1]),[]);
});
test('missing rate is a payroll finding, not a reason to hold the hours',()=>{
  const a=buildAudit({month,entries:[e('1')],roster,pay:[],now});
  assert.equal(a.results[0].classification,'ready_for_approval');
  assert.ok(a.payroll.find(p=>p.contractorId==='a').flags.some(f=>f.code==='MISSING_RATE'));
});
import {readFileSync} from 'node:fs';
test('dashboard copy of audit-core matches the server',()=>{
  assert.equal(readFileSync(new URL('../../public/audit-core.js',import.meta.url),'utf8'),readFileSync(new URL('../audit-core.js',import.meta.url),'utf8'));
});
