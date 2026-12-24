import { buildAudit, monthOK } from './audit-core.js';

export class AuditError extends Error {
  constructor(code,message){super(message); this.code=code;}
}
const cleanEmail = x => typeof x==='string' && x.length<=254 && /^[^@/\s]+@[^@/\s]+$/.test(x) ? x.trim().toLowerCase():null;
export async function requireManager(db, principal, {requireScope=false}={}) {
  const email=cleanEmail(principal?.email);
  if(!email || principal?.email_verified!==true) throw new AuditError(401,'Verified sign-in required.');
  if(requireScope && !(Array.isArray(principal.scopes) && principal.scopes.includes('hours.audit.read'))) throw new AuditError(403,'Manager audit authorization required.');
  const manager=await db.doc(`managers/${email}`).get();
  if(!manager.exists) throw new AuditError(403,'Managers only.');
  return email;
}
const readDocs=s=>s.docs.map(d=>({...d.data(),id:d.id}));
export async function loadMonth(db,month) {
  if(!monthOK(month)) throw new AuditError(400,'month must be YYYY-MM.');
  // Read the same collections as the manager dashboard. Never use seed data or scan OAuth credentials.
  // A bounded month query, with no status filter before computing overlaps and shared proof.
  const [entries,roster,pay,settings]=await Promise.all([
    db.collection('entries').where('month','==',month).get(),
    db.collection('roster').get(),db.collection('pay').get(),db.doc('settings/main').get()
  ]);
  return buildAudit({month,entries:readDocs(entries),roster:readDocs(roster),pay:readDocs(pay),settings:settings.data()||{}});
}
const intParam=(v,def,max)=> {
  if(v===undefined||v===null||v==='')return def;
  if(!/^\d+$/.test(String(v))||!Number.isSafeInteger(Number(v))||Number(v)>max)throw new AuditError(400,'Invalid page/limit.');
  return Number(v);
};
const allowedStatuses=new Set(['draft','submitted','approved','rejected','unknown']);
export function selectRows(audit,args,onlyFlags=false){
  const offset=intParam(args.offset,0,1000000), limit=intParam(args.limit,20,50);
  if(limit<1)throw new AuditError(400,'limit must be at least 1.');
  if(args.status && !allowedStatuses.has(args.status))throw new AuditError(400,'Invalid status.');
  if(args.contractorId && (typeof args.contractorId!=='string'||args.contractorId.length>128))throw new AuditError(400,'Invalid contractorId.');
  const rows=audit.results.filter(r=>(!args.contractorId||r.contractorId===args.contractorId)&&(!args.status||r.status===args.status)&&(!onlyFlags||r.flags.length));
  return {month:audit.month,computedAt:audit.computedAt,total:rows.length,offset,limit,nextOffset:offset+limit<rows.length?offset+limit:null,
    rows:rows.slice(offset,offset+limit),note:'Advisory only. Proof references and timestamps do not establish actual duration. Evidence is not independently verified.'};
}
const monthSchema={type:'object',properties:{month:{type:'string',description:'YYYY-MM'}},required:['month'],additionalProperties:false};
const listSchema={...monthSchema,properties:{...monthSchema.properties,contractorId:{type:'string'},status:{type:'string',enum:[...allowedStatuses]},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:50}}};
export function reconcileExpected(audit, expectedStatuses) {
  if(expectedStatuses===undefined)return [];
  if(!Array.isArray(expectedStatuses)||expectedStatuses.length>100)throw new AuditError(400,'expectedStatuses must contain at most 100 references.');
  const current=new Map(audit.results.map(r=>[r.id,r]));
  return expectedStatuses.flatMap(ref=>{
    if(!ref||typeof ref.id!=='string'||!ref.id||ref.id.length>150||!allowedStatuses.has(ref.expectedStatus))throw new AuditError(400,'Invalid expected entry reference.');
    const live=current.get(ref.id);
    return !live?[{id:ref.id,expectedStatus:ref.expectedStatus,liveStatus:null,code:'EXPECTED_ENTRY_MISSING',note:'Not found in this selected month; reconcile manually.'}]:live.status!==ref.expectedStatus?[{id:ref.id,expectedStatus:ref.expectedStatus,liveStatus:live.status,code:'STATUS_CONFLICT',note:'Expected status differs from live status; investigate without changing approval.'}]:[];
  });
}
const flagsSchema={...listSchema,properties:{...listSchema.properties,expectedStatuses:{type:'array',maxItems:100,description:'Optional manager-supplied expected tracker IDs/statuses for reconciliation, not authoritative.',items:{type:'object',required:['id','expectedStatus'],properties:{id:{type:'string'},expectedStatus:{type:'string',enum:[...allowedStatuses]}},additionalProperties:false}}}};
export const AUDIT_TOOLS=[
  {name:'get_team_timesheets',description:'Read live team timesheets for a month and advisory evidence/exception details. Manager only.',inputSchema:listSchema},
  {name:'get_approval_statuses',description:'Read live monthly approval counts and hours by official status. Manager only.',inputSchema:monthSchema},
  {name:'get_payroll_summary',description:'Read estimated payable for approved hours using current stored rates; missing rates are flagged. Not authorization to pay. Manager only.',inputSchema:monthSchema},
  {name:'get_audit_flags',description:'Read live advisory exceptions, proof references, follow-up message drafts and optional expected-status reconciliation. Each row has classification: ready_for_approval, requires_clarification or requires_manager_review. Manager only.',inputSchema:flagsSchema},
  {name:'get_weekly_audit_summary',description:'Audit summary for one Monday-to-Sunday week: entries and hours by status and classification, flags by type, and people with open issues. Manager only.',inputSchema:{type:'object',properties:{weekStart:{type:'string',description:'Monday, YYYY-MM-DD; default last week'}},additionalProperties:false}}
].map(t=>({...t,annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}}));
export async function callAuditTool(db,principal,name,args={},options={requireScope:true}){
  await requireManager(db,principal,options);
  if(!AUDIT_TOOLS.some(t=>t.name===name))throw new AuditError(404,'Unknown audit tool.');
  if(!args||typeof args!=='object'||Array.isArray(args))throw new AuditError(400,'Invalid arguments.');
  if(name==='get_weekly_audit_summary')return weekSummary(db,args.weekStart);
  const a=await loadMonth(db,args.month);
  if(name==='get_team_timesheets')return selectRows(a,args);
  if(name==='get_audit_flags')return {...selectRows(a,args,true),summary:a.summary,expectedStatusConflicts:reconcileExpected(a,args.expectedStatuses)};
  if(name==='get_approval_statuses')return {month:a.month,computedAt:a.computedAt,...a.summary};
  return {month:a.month,computedAt:a.computedAt,rows:a.payroll,summary:a.summary,
    note:'Estimate from current rate and approved hours, not payment authorization or proof of payment. Reconcile approved exceptions and rates before payroll.'};
}

// ---- weekly summary (Monday to Sunday, Lagos dates) ----
const addDays=(d,n)=>{const t=new Date(d+'T00:00:00Z');t.setUTCDate(t.getUTCDate()+n);return t.toISOString().slice(0,10);};
export const lastMonday=(today)=>{const d=new Date(today+'T00:00:00Z');const back=(d.getUTCDay()+6)%7+7;return addDays(today,-back);};
export function summariseWeek(audits,weekStart){
  const end=addDays(weekStart,6);
  const rows=audits.flatMap(a=>a.results).filter(r=>r.date>=weekStart&&r.date<=end);
  const r2=x=>Math.round(x*100)/100;
  const byClass={},byStatus={},hoursByStatus={},byFlag={},people=new Map();
  for(const r of rows){
    byClass[r.classification]=(byClass[r.classification]||0)+1;
    byStatus[r.status]=(byStatus[r.status]||0)+1;
    hoursByStatus[r.status]=r2((hoursByStatus[r.status]||0)+Math.max(0,r.hours??0));
    for(const f of r.flags)byFlag[f.code]=(byFlag[f.code]||0)+1;
    if(r.classification==='requires_clarification'||r.classification==='requires_manager_review'){
      const p=people.get(r.contractorId)||{name:r.name,clarification:0,managerReview:0,codes:new Set()};
      if(r.classification==='requires_clarification')p.clarification++;else p.managerReview++;
      r.flags.forEach(f=>p.codes.add(f.code));people.set(r.contractorId,p);
    }
  }
  return {weekStart,weekEnd:end,entries:rows.length,byClassification:byClass,byStatus,hoursByStatus,flagsByType:byFlag,
    peopleWithIssues:[...people.values()].map(p=>({...p,codes:[...p.codes]})).sort((a,b)=>(b.managerReview+b.clarification)-(a.managerReview+a.clarification)),
    note:'Advisory only. Ready for approval is a recommendation; Mary Jane approves.'};
}
export async function weekSummary(db,weekStart){
  const today=new Date(Date.now()+3600000).toISOString().slice(0,10);
  const ws=weekStart||lastMonday(today);
  if(!/^20\d{2}-\d{2}-\d{2}$/.test(ws)||new Date(ws+'T00:00:00Z').getUTCDay()!==1)throw new AuditError(400,'weekStart must be a Monday, YYYY-MM-DD.');
  const months=[...new Set([ws.slice(0,7),addDays(ws,6).slice(0,7)])];
  return summariseWeek(await Promise.all(months.map(m=>loadMonth(db,m))),ws);
}
