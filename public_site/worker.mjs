import {validate, pdf, Invalid, uuid, limit} from './validation.mjs';

const encode = new TextEncoder();
const hex = buffer => Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2,'0')).join('');
const hash = async bytes => hex(await crypto.subtle.digest('SHA-256', bytes));
const privateHeaders = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const formHeaders = {...privateHeaders,'Referrer-Policy':'same-origin'};
const reply = (message,status) => new Response(message,{status,headers:privateHeaders});
const json = data => Response.json(data,{headers:privateHeaders});

async function authenticated(req, env, url) {
  const ts=req.headers.get('X-Time'), nonce=req.headers.get('X-Nonce'), signature=req.headers.get('X-Signature');
  const now=Math.floor(Date.now()/1000);
  if (!env.SYNC_SECRET || env.SYNC_SECRET.length<32 || !/^\d{10}$/.test(ts) ||
      Math.abs(now-Number(ts))>120 || !uuid.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const key=await crypto.subtle.importKey('raw',encode.encode(env.SYNC_SECRET),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  const canonical=[req.method,url.host,url.pathname+url.search,ts,nonce].join('\n');
  const valid=await crypto.subtle.verify('HMAC',key,Uint8Array.from(signature.match(/../g),x=>parseInt(x,16)),encode.encode(canonical));
  if (!valid) return false;
  const [,insert]=await env.DB.batch([
    env.DB.prepare('DELETE FROM nonces WHERE expires < ?').bind(now),
    env.DB.prepare('INSERT OR IGNORE INTO nonces VALUES(?,?)').bind(nonce,Number(ts)+120)
  ]);
  return insert.meta.changes===1;
}

async function sync(req,env,url) {
  if (!await authenticated(req,env,url)) return reply('Unauthorized',401);
  if (url.pathname==='/sync/pending' && req.method==='GET') {
    const count=Number(url.searchParams.get('limit')??20);
    if (!Number.isInteger(count)||count<1||count>100) return reply('Invalid limit',400);
    const {results}=await env.DB.prepare(`UPDATE applications SET sync_attempts=sync_attempts+1
      WHERE cloud_submission_id IN (SELECT cloud_submission_id FROM applications WHERE sync_status='PENDING'
      ORDER BY sync_attempts,submitted_at,cloud_submission_id LIMIT ?)
      RETURNING cloud_submission_id,payload,submitted_at,cv_sha256`).bind(count).all();
    return json(results.map(r=>({...r,payload:JSON.parse(r.payload)})));
  }
  const match=url.pathname.match(/^\/sync\/([^/]+)\/(cv|ack)$/);
  if (!match || !uuid.test(match[1])) return reply('Missing',404);
  const id=match[1];
  if (req.method==='POST' && match[2]==='ack') {
    const row=await env.DB.prepare("UPDATE applications SET sync_status='SYNCED',synced_at=COALESCE(synced_at,?) WHERE cloud_submission_id=? RETURNING cloud_submission_id").bind(new Date().toISOString(),id).first();
    return reply(null,row?204:404);
  }
  if (req.method==='GET' && match[2]==='cv') {
    const row=await env.DB.prepare('SELECT cv_key FROM applications WHERE cloud_submission_id=?').bind(id).first();
    const object=row?.cv_key && await env.CV.get(row.cv_key);
    return object?new Response(object.body,{headers:{...privateHeaders,'Content-Type':'application/pdf'}}):reply('Missing',404);
  }
  return reply('Missing',404);
}

async function submit(req, env, url, lang) {
  if (req.headers.get('Origin')!==url.origin) return reply('Forbidden',403);
  const maximum=limit+512*1024;
  if (!req.headers.get('Content-Type')?.startsWith('multipart/form-data;')) return reply('Invalid form',415);
  if (Number(req.headers.get('Content-Length'))>maximum) return reply('Too large',413);
  let total=0;
  const bounded=req.body.pipeThrough(new TransformStream({transform(chunk,controller){
    total+=chunk.byteLength;
    if(total>maximum) throw new Invalid('size');
    controller.enqueue(chunk);
  }}));
  let form;
  try { form=await new Response(bounded,{headers:req.headers}).formData(); }
  catch { return reply('Invalid form',total>maximum?413:400); }
  const key=form.get('submission_key'), token=form.get('cf-turnstile-response');
  if (!uuid.test(key) || typeof token!=='string' || !token || token.length>2048) return reply('Invalid form',400);
  const payload=validate(form), cv=await pdf(form);
  const encoded=JSON.stringify(payload), checksum=cv?await hash(cv):null;
  const success=()=>new Response(null,{status:303,headers:{...privateHeaders,Location:'/'+lang+'/careers/success/'}});
  async function previous() {
    const row=await env.DB.prepare('SELECT payload,cv_sha256 FROM applications WHERE submission_key=?').bind(key).first();
    if (!row) return null;
    return row.payload===encoded && row.cv_sha256===checksum ? success() : reply('Submission conflict',409);
  }
  if(!env.TURNSTILE_SECRET) return reply('Service unavailable',503);
  const check=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{
    method:'POST',body:new URLSearchParams({secret:env.TURNSTILE_SECRET,response:token}),signal:AbortSignal.timeout(8000)
  });
  if (!check.ok) return reply('Verification unavailable',503);
  const result=await check.json();
  if (!result.success && result['error-codes']?.includes('timeout-or-duplicate')) {
    const replay=await previous();
    if (replay) return replay;
  }
  if (!result.success || result.hostname!==url.hostname) return reply(lang==='ar'?'تعذّر التحقق. أعد المحاولة.':'Verification failed. Please retry.',403);
  const existing=await previous();
  if (existing) return existing;
  const id=crypto.randomUUID(), objectKey=cv?'cv/'+id+'.pdf':null;
  if (cv) await env.CV.put(objectKey,cv,{httpMetadata:{contentType:'application/pdf'}});
  // Keep an object on ambiguous D1 failure: the insert may have committed.
  const inserted=await env.DB.prepare(`INSERT INTO applications(cloud_submission_id,submission_key,payload,cv_key,cv_sha256,submitted_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(submission_key) DO NOTHING`).bind(id,key,encoded,objectKey,checksum,new Date().toISOString()).run();
  if (!inserted.meta.changes) {
    if (cv) await env.CV.delete(objectKey);
    return await previous() ?? reply('Retry',503);
  }
  return success();
}
export default {async fetch(req,env) {
  const url=new URL(req.url);
  if (!String(env.PUBLIC_HOST??'').split(',').map(h=>h.trim()).includes(url.hostname)) return reply('Unknown host',404);
  const lang=url.pathname.split('/')[1];
  try {
    if (url.pathname.startsWith('/sync/')) return await sync(req,env,url);
    const apply=/^\/(ar|en)\/careers\/apply\/$/.test(url.pathname);
    if (apply && req.method==='POST') return await submit(req,env,url,lang);
    if (!['GET','HEAD'].includes(req.method)) return reply('Method not allowed',405);
    if (url.pathname==='/') return Response.redirect(url.origin+'/ar/',302);
    if (!/^\/(ar|en)\/(careers\/(apply|success)\/)?$/.test(url.pathname) && !url.pathname.startsWith('/static/website/')) return reply('Missing',404);
    const asset=await env.ASSETS.fetch(req);
    if (!apply || !asset.ok || req.method==='HEAD') return asset;
    if (!/^[A-Za-z0-9_-]+$/.test(env.SITE_KEY??'')) return reply('Service unavailable',503);
    return new Response((await asset.text()).replace('FORM_UUID',crypto.randomUUID()).replace('SITE_KEY_PLACEHOLDER',env.SITE_KEY),
      {headers:{...formHeaders,'Content-Type':'text/html; charset=utf-8'}});
  } catch(error) {
    if (error instanceof Invalid) return reply((lang==='ar'?'راجع الحقل ثم ارجع للاستمارة: ':'Check this field and return to the form: ')+error.message,422);
    return reply(lang==='ar'?'الخدمة غير متاحة مؤقتًا. أعد المحاولة.':'Temporarily unavailable. Please retry.',503);
  }
}};
