const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test}=require('node:test');
function harness() {
  const values = new Map(), payloads = [];
  let failing=false;
  const env = {OWNER_CHAT_ID:'1',INBOX_ACCESS_TOKEN:'owner',CRM_SYNC_SECRET:'sync',INBOX_CMO_TOKEN:'cmo',INBOX_TG_TOKEN:'test',KV:{
    get:async k=>values.has(k)?JSON.parse(values.get(k)):null, put:async(k,v)=>values.set(k,v)
  }};
  const ctx=vm.createContext({Response,Request,URL,Headers,console,fetch:async(url,options)=>{
    if (url.endsWith('getBusinessConnection')) {
      const conn=JSON.parse(options.body).business_connection_id;
      return Response.json({ok:true,result:{user:{id:conn==='own'?1:99}}});
    }
    const p=JSON.parse(options.body);
    assert.ok(url.endsWith('/api/salescrm/tg/sync'));payloads.push(p);
    if(failing)return new Response(null,{status:503});
    return Response.json({client:null},{headers:{'X-Sales-Archive-Version':'1'}});
  }});
  vm.runInContext(fs.readFileSync(__dirname+'/../worker.js','utf8').replace(/^import .*;$/gm,'').replace('export default {','globalThis.worker = {'),ctx);
  const c=(id,connection,type='private')=>({chatId:id,chatType:type,businessConnectionId:connection,displayName:'test',username:'handle'+id});
  values.set('inbox:conversations',JSON.stringify([c('12','own'),c('13','other'),c('14','own','group'),c('15','')]));
  values.set('inbox:msgs:12',JSON.stringify(Array.from({length:260},(_,i)=>({id:String(i),text:'fictional business text',at:i+1,direction:'in'}))));
  return {ctx,env,values,payloads,setFailure:v=>{failing=v;}};
}
test('archives retry, checkpoint long histories and process only owner private peers',async()=>{
  const {ctx,env,values,payloads,setFailure}=harness();
  const status=()=>JSON.parse(values.get('crmsync:archive:v1'));
  setFailure(true);await ctx.crmReconcileArchive(env);assert.equal(status().state,'retrying');
  setFailure(false);await ctx.crmReconcileArchive(env);assert.equal(status().partial.offset,213);
  await ctx.crmReconcileArchive(env);assert.equal(status().state,'complete');
  assert.ok(payloads.every(p=>p.chat.id==='12'));
  const inspected=new Set(payloads.flatMap(p=>(p.evidence||[]).map(m=>m.id)));
  assert.equal(inspected.size,260);
});
test('CRM session excludes CMO token and sync secret has separate authority',async()=>{
  const {ctx,env}=harness();
  const req=(m,headers)=>new Request('https://x',{method:m,headers});
  for(const key of ['cmo','sync']) assert.equal((await ctx.crmPrivateBridge(req('GET',{Authorization:'Bearer '+key}),env,'session')).status,401);
  assert.equal((await ctx.crmPrivateBridge(req('GET',{Authorization:'Bearer owner'}),env,'session')).status,200);
  assert.equal((await ctx.crmPrivateBridge(req('POST',{'x-sync-secret':'sync'}),env,'sync-auth')).status,204);
});
