// Installed only in the isolated CI job. All records are synthetic.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHmac} from 'node:crypto';
import {Miniflare} from 'miniflare';

const host='preview.example',secret='test-key-'.repeat(8);
const runtime=new Miniflare({
  modules:true,scriptPath:resolve('public_site/worker.mjs'),compatibilityDate:'2026-01-01',
  d1Databases:['DB'],r2Buckets:['CV'],bindings:{PUBLIC_HOST:host,SYNC_SECRET:secret,TURNSTILE_SECRET:'test'},
  outboundService:async req=>{
    assert.equal(req.url,'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    return Response.json({success:true,hostname:host});
  }
});
try {
  const db=await runtime.getD1Database('DB');
  const schema=await readFile('public_site/migrations/0001_recruitment.sql','utf8');
  for (const sql of schema.split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(sql).run();
  const fields={first_name:'Sample',last_name:'Candidate',birth_date:'2000-01-01',wilaya:'Test',
    residence:'Test',requested_position:'SELLER',experience_years:'0',children_count:'0',
    marital_status:'SINGLE',phone:'0555555555',submission_key:crypto.randomUUID(),'cf-turnstile-response':'test'};
  const f=new FormData();
  for(const [k,v] of Object.entries(fields)) f.set(k,v);
  f.set('cv',new File(['%PDF-synthetic'],'synthetic.pdf',{type:'application/pdf'}));
  const origin='https://'+host;
  // Serialize with Node's fetch implementation before crossing the runtime boundary.
  const encoded=new Response(f);
  const response=await runtime.dispatchFetch(origin+'/en/careers/apply/',{
    method:'POST',body:await encoded.arrayBuffer(),redirect:'manual',
    headers:{Origin:origin,'Content-Type':encoded.headers.get('Content-Type')}
  });
  assert.equal(response.status,303);
  const row=await db.prepare('SELECT * FROM applications').first();
  assert.equal(row.sync_status,'PENDING');
  const bucket=await runtime.getR2Bucket('CV');
  assert.equal(await (await bucket.get(row.cv_key)).text(),'%PDF-synthetic');
  async function signed(path,method) {
    const ts=String(Math.floor(Date.now()/1000)),nonce=crypto.randomUUID();
    const sig=createHmac('sha256',secret).update([method,host,path,ts,nonce].join('\n')).digest('hex');
    return runtime.dispatchFetch(origin+path,{method,headers:{'X-Time':ts,'X-Nonce':nonce,'X-Signature':sig}});
  }
  const rows=await (await signed('/sync/pending?limit=1','GET')).json();
  assert.equal(rows[0].cloud_submission_id,row.cloud_submission_id);
  assert.equal(await (await signed('/sync/'+row.cloud_submission_id+'/cv','GET')).text(),'%PDF-synthetic');
  assert.equal((await signed('/sync/'+row.cloud_submission_id+'/ack','POST')).status,204);
  assert.equal((await db.prepare('SELECT sync_status FROM applications').first()).sync_status,'SYNCED');
} finally { await runtime.dispose(); }
