import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import worker from './worker.mjs';
import {validate,pdf,limit} from './validation.mjs';

const base='https://preview.example', secret='x'.repeat(48);
function fixture() {
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./migrations/0001_recruitment.sql',import.meta.url),'utf8'));
  const objects=new Map();
  const DB={prepare(sql){
    const statement=db.prepare(sql);
    return {bind(...a){return {
      first:()=>statement.get(...a),all:()=>({results:statement.all(...a)}),
      run:()=>({meta:statement.run(...a)})
    }}};
  },batch: statements=>statements.map(s=>s.run())};
  return {env:{PUBLIC_HOST:'preview.example',DB,CV:{
    put:(k,b)=>objects.set(k,b),get:k=>objects.has(k)?{body:objects.get(k)}:null,delete:k=>objects.delete(k)
  },SYNC_SECRET:secret,TURNSTILE_SECRET:'test'},db,objects};
}
function form() {
  const f=new FormData();
  for(const [name,v] of Object.entries({submission_key:crypto.randomUUID(),first_name:'Demo',last_name:'Test',
    birth_date:'1990-01-02',marital_status:'SINGLE',children_count:0,phone:'0555-55.55.55',
    wilaya:'Test',residence:'Test',requested_position:'SELLER',experience_years:0,'cf-turnstile-response':'test'})) f.set(name,v);
  return f;
}
const apply=f=>new Request(base+'/en/careers/apply/',{method:'POST',body:f,headers:{Origin:base}});
function signed(path,method='GET',ts=String(Math.floor(Date.now()/1000))) {
  const nonce=crypto.randomUUID(), signature=createHmac('sha256',secret).update([method,'preview.example',path,ts,nonce].join('\n')).digest('hex');
  return new Request(base+path,{method,headers:{'X-Time':ts,'X-Nonce':nonce,'X-Signature':signature}});
}
test('offline acceptance, replay, private CV, pending retrieval and idempotent ACK',async t=>{
  const {env,objects,db}=fixture();
  t.mock.method(globalThis,'fetch',async()=>Response.json({success:true,hostname:'preview.example'}));
  for(const hasCV of [false,true]) {
    const f=form();
    if(hasCV) f.set('cv',new File(['%PDF-test'],'original.pdf',{type:'application/pdf'}));
    for(let i=0;i<2;i++) assert.equal((await worker.fetch(apply(f),env)).status,303);
  }
  assert.equal(objects.size,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM applications WHERE sync_status='PENDING'").get().n,2);
  const req=signed('/sync/pending?limit=20');
  const rows=await (await worker.fetch(req,env)).json();
  assert.equal(rows.length,2);
  assert.equal((await worker.fetch(req,env)).status,401);
  for(const row of rows){
    const path='/sync/'+row.cloud_submission_id;
    assert.equal(row.payload.phone,'+213555555555');
    assert.equal((await worker.fetch(new Request(base+path+'/cv'),env)).status,401);
    if(row.cv_sha256) assert.equal(await (await worker.fetch(signed(path+'/cv'),env)).text(),'%PDF-test');
    for(let i=0;i<2;i++) assert.equal((await worker.fetch(signed(path+'/ack','POST'),env)).status,204);
  }
  assert.deepEqual(await (await worker.fetch(signed('/sync/pending'),env)).json(),[]);
});
test('rejects wrong host, expired or altered signature',async()=>{
  const {env}=fixture();
  assert.equal((await worker.fetch(new Request('https://app.delisky-dz.com/'),env)).status,404);
  assert.equal((await worker.fetch(signed('/sync/pending','GET','1000000000'),env)).status,401);
  const request=signed('/sync/pending');
  request.headers.set('X-Signature','0'.repeat(64));
  assert.equal((await worker.fetch(request,env)).status,401);
});
test('Turnstile fails closed for failure, wrong hostname and timeout',async t=>{
  const {env,db}=fixture();
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({success:false}));
  assert.equal((await worker.fetch(apply(form()),env)).status,403);
  mock.mock.mockImplementation(async()=>Response.json({success:true,hostname:'wrong.example'}));
  assert.equal((await worker.fetch(apply(form()),env)).status,403);
  mock.mock.mockImplementation(async()=>{throw new Error('timeout')});
  assert.equal((await worker.fetch(apply(form()),env)).status,503);
  assert.equal(db.prepare('SELECT count(*) AS n FROM applications').get().n,0);
});
test('PDF extension, MIME, size, and magic',async()=>{
  for(const [name,type,body] of [['x.exe','application/pdf','%PDF-'],['x.pdf','text/plain','%PDF-'],
    ['x.pdf','application/pdf','bad'],['x.pdf','application/pdf',new Uint8Array(limit+1)]]){
    const f=form(); f.set('cv',new File([body],name,{type})); await assert.rejects(pdf(f));
  }
});
test('drivers require all licence details and a valid phone',()=>{
  for(const position of ['DRIVER','DRIVER_SELLER']){
    const f=form(); f.set('requested_position',position);
    assert.throws(()=>validate(f)); f.set('has_driving_license','on'); f.set('driving_license_category','B');
    assert.throws(()=>validate(f)); f.set('driving_experience_years','0');
    assert.equal(validate(f).has_driving_license,true);
    f.set('phone','123'); assert.throws(()=>validate(f));
  }
});

test('lost success redirect can retry a spent token for the identical submission',async t=>{
  const {env}=fixture(), f=form();
  const verifier=t.mock.method(globalThis,'fetch',async()=>Response.json({success:true,hostname:'preview.example'}));
  assert.equal((await worker.fetch(apply(f),env)).status,303);
  verifier.mock.mockImplementation(async()=>Response.json({success:false,'error-codes':['timeout-or-duplicate']}));
  assert.equal((await worker.fetch(apply(f),env)).status,303);
  f.set('first_name','Different');
  assert.equal((await worker.fetch(apply(f),env)).status,409);
});
test('storage outage never shows success',async t=>{
  const {env,db}=fixture(), f=form();
  t.mock.method(globalThis,'fetch',async()=>Response.json({success:true,hostname:'preview.example'}));
  f.set('cv',new File(['%PDF-test'],'x.pdf',{type:'application/pdf'}));
  env.CV.put=()=>{throw new Error('offline')};
  assert.equal((await worker.fetch(apply(f),env)).status,503);
  assert.equal(db.prepare('SELECT count(*) AS n FROM applications').get().n,0);
  db.close();
  f.delete('cv');
  assert.equal((await worker.fetch(apply(f),env)).status,503);
});

test('malformed addresses cannot leave non-importable applications in D1',()=>{
  for(const address of ['a..b@example.com','a@bad-.example','bad@a.1','bad@.example']){
    const f=form(); f.set('email',address); assert.throws(()=>validate(f));
  }
  const f=form(); f.set('email','test+jobs@example.com'); assert.equal(validate(f).email,'test+jobs@example.com');
});
