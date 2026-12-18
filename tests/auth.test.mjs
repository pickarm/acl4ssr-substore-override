import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker,{seal,unseal,sealSession,unsealSession,authorizeAccount,resetRulesCache} from '../worker/worker.mjs';
const secret='unit-test-client-secret-not-a-real-credential';
const PAGE_ORIGIN='https://pickarm.github.io';

test('encrypted OAuth state rejects expiry, tampering and incorrect keys',async()=>{
  const value={version:1,expires:Date.now()+60000,nonce:'x'.repeat(43),verifier:'v'.repeat(43),callback:'https://example.com/callback'};
  const state=await seal(value,secret);assert.deepEqual(await unseal(state,secret),value);assert.ok(!state.includes(value.nonce));
  await assert.rejects(unseal(state,'another-secret'));await assert.rejects(unseal(state,secret,Date.now()+120000));
  await assert.rejects(unseal(state.slice(0,-6)+'abcdef',secret));
});

test('encrypted refresh session enforces domain separation, expiry, owner and tampering',async()=>{
  const payload={version:1,uid:76402568,login:'pickarm',refreshToken:'ghr_'+'r'.repeat(36),expires:Date.now()+60000};
  const session=await sealSession(payload,secret);
  assert.deepEqual(await unsealSession(session,secret),payload);
  assert.ok(!session.includes(payload.refreshToken));
  // Domain separation: OAuth state and refresh session keys must not decrypt each other.
  await assert.rejects(unseal(session,secret));
  const oauthState=await seal({version:1,expires:Date.now()+60000,nonce:'n'.repeat(43),verifier:'v'.repeat(43),callback:'https://example.com/callback'},secret);
  await assert.rejects(unsealSession(oauthState,secret),err=>err.reauth===true);
  await assert.rejects(unsealSession(session,'wrong-secret'),err=>err.reauth===true);
  await assert.rejects(unsealSession(session,secret,Date.now()+120000),err=>err.reauth===true);
  await assert.rejects(unsealSession(session.slice(0,-6)+'abcdef',secret),err=>err.reauth===true);
  const wrongOwner=await sealSession({...payload,uid:1},secret);
  await assert.rejects(unsealSession(wrongOwner,secret),err=>err.reauth===true);
});

test('unconfigured Worker cannot initiate authorization',async()=>{
  assert.equal((await worker.fetch(new Request('https://example.com/start?nonce='+'n'.repeat(43)),{})).status,503);
});

test('health endpoint reports refresh and rulesProxy capabilities',async()=>{
  const res=await worker.fetch(new Request('https://example.com/health'),{GITHUB_CLIENT_ID:'id',GITHUB_APP_ID:'42',GITHUB_CLIENT_SECRET:secret});
  assert.equal(res.status,200);
  const body=await res.json();
  assert.deepEqual(body,{service:'rule-desk-github-login',configured:true,refresh:true,rulesProxy:true});
});

test('authorization starts with PKCE and an encrypted state, never a client secret',async()=>{
  const response=await worker.fetch(new Request('https://example.com/start?nonce='+'n'.repeat(43)),{GITHUB_CLIENT_ID:'public-client-id',GITHUB_APP_ID:'42',GITHUB_CLIENT_SECRET:secret});
  assert.equal(response.status,302);const target=new URL(response.headers.get('Location'));assert.equal(target.origin,'https://github.com');assert.equal(target.searchParams.get('code_challenge_method'),'S256');assert.equal(target.searchParams.get('redirect_uri'),'https://example.com/callback');assert.ok(!target.href.includes(secret));
});

test('invalid state cannot reach the token exchange',async()=>{
  const original=globalThis.fetch;try{globalThis.fetch=()=>{throw Error('Network must not be called');};const r=await worker.fetch(new Request('https://example.com/callback?state=invalid&code=x'),{GITHUB_CLIENT_ID:'id',GITHUB_APP_ID:'42',GITHUB_CLIENT_SECRET:secret});assert.equal(r.status,400);}finally{globalThis.fetch=original;}
});

test('login enforces owner, installed app write permission and selected repository',async()=>{
  const original=globalThis.fetch;
  try{
    globalThis.fetch=async()=>Response.json({id:1,login:'other-user'});await assert.rejects(authorizeAccount('fake-token','42'),/仅允许/);
    globalThis.fetch=async url=>Response.json(url.endsWith('/user')?{id:76402568,login:'pickarm'}:url.includes('/user/installations?')?{installations:[{id:7,app_id:42,permissions:{contents:'write'}}]}:{repositories:[{id:1338627461}]});
    assert.equal((await authorizeAccount('fake-token','42')).login,'pickarm');
    globalThis.fetch=async url=>Response.json(url.endsWith('/user')?{id:76402568}:url.includes('/user/installations?')?{installations:[{id:7,app_id:42,permissions:{contents:'read'}}]}:{repositories:[{id:1338627461}]});
    await assert.rejects(authorizeAccount('fake-token','42'),/请先安装/);
  }finally{globalThis.fetch=original;}
});

test('callback issues encrypted session without leaking raw refresh_token in HTML',async()=>{
  const original=globalThis.fetch;
  const rawRefresh='ghr_'+'r'.repeat(36);
  try{
    const state=await seal({version:1,expires:Date.now()+60000,nonce:'n'.repeat(43),verifier:'v'.repeat(43),callback:'https://example.com/callback'},secret);
    globalThis.fetch=async url=>{
      if(String(url)==='https://github.com/login/oauth/access_token'){
        return Response.json({access_token:'ghu_'+'a'.repeat(36),expires_in:28800,refresh_token:rawRefresh,refresh_token_expires_in:15811200});
      }
      if(String(url).endsWith('/user')) return Response.json({id:76402568,login:'pickarm'});
      if(String(url).includes('/user/installations?')) return Response.json({installations:[{id:7,app_id:42,permissions:{contents:'write'}}]});
      return Response.json({repositories:[{id:1338627461}]});
    };
    const res=await worker.fetch(new Request(`https://example.com/callback?state=${encodeURIComponent(state)}&code=abc`),{GITHUB_CLIENT_ID:'id',GITHUB_APP_ID:'42',GITHUB_CLIENT_SECRET:secret});
    assert.equal(res.status,200);
    const html=await res.text();
    assert.ok(!html.includes(rawRefresh));
    const match=html.match(/postMessage\((\{.*?\}),"https:\/\/pickarm\.github\.io"\)/);
    assert.ok(match);
    const payload=JSON.parse(match[1]);
    assert.equal(payload.user.login,'pickarm');
    assert.ok(Number.isFinite(payload.expiresAt));
    assert.ok(typeof payload.session==='string');
    const unsealed=await unsealSession(payload.session,secret);
    assert.equal(unsealed.refreshToken,rawRefresh);
  }finally{globalThis.fetch=original;}
});

test('refresh endpoint enforces strict CORS and handles rotation, reauth, and 5xx',async()=>{
  const env={GITHUB_CLIENT_ID:'id',GITHUB_APP_ID:'42',GITHUB_CLIENT_SECRET:secret};
  const badOrigin=await worker.fetch(new Request('https://example.com/refresh',{method:'OPTIONS',headers:{Origin:'https://evil.example'}}),env);
  assert.equal(badOrigin.status,403);
  assert.equal(badOrigin.headers.get('Access-Control-Allow-Origin'),null);

  const noOrigin=await worker.fetch(new Request('https://example.com/refresh',{method:'POST',body:'{}'}),env);
  assert.equal(noOrigin.status,403);

  const preflight=await worker.fetch(new Request('https://example.com/refresh',{method:'OPTIONS',headers:{Origin:PAGE_ORIGIN}}),env);
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'),PAGE_ORIGIN);

  const oldRefresh='ghr_'+'1'.repeat(36);
  const newRefresh='ghr_'+'2'.repeat(36);
  const session=await sealSession({version:1,uid:76402568,login:'pickarm',refreshToken:oldRefresh,expires:Date.now()+600000},secret);
  const original=globalThis.fetch;
  try{
    let capturedForm='';
    globalThis.fetch=async(url,opts)=>{
      if(String(url)==='https://github.com/login/oauth/access_token'){
        capturedForm=opts.body.toString();
        return Response.json({access_token:'ghu_'+'n'.repeat(36),expires_in:28800,refresh_token:newRefresh,refresh_token_expires_in:15811200});
      }
      if(String(url).endsWith('/user')) return Response.json({id:76402568,login:'pickarm'});
      if(String(url).includes('/user/installations?')) return Response.json({installations:[{id:7,app_id:42,permissions:{contents:'write'}}]});
      return Response.json({repositories:[{id:1338627461}]});
    };
    const okRes=await worker.fetch(new Request('https://example.com/refresh',{method:'POST',headers:{Origin:PAGE_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify({session})}),env);
    assert.equal(okRes.status,200);
    assert.equal(okRes.headers.get('Access-Control-Allow-Origin'),PAGE_ORIGIN);
    assert.match(capturedForm,/grant_type=refresh_token/);
    assert.match(capturedForm,new RegExp(`refresh_token=${oldRefresh}`));
    const okBody=await okRes.json();
    assert.equal(okBody.token,'ghu_'+'n'.repeat(36));
    assert.notEqual(okBody.session,session);
    assert.equal((await unsealSession(okBody.session,secret)).refreshToken,newRefresh);

    // bad_refresh_token -> 401 reauth:true
    globalThis.fetch=async()=>Response.json({error:'bad_refresh_token'},{status:200});
    const revRes=await worker.fetch(new Request('https://example.com/refresh',{method:'POST',headers:{Origin:PAGE_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify({session})}),env);
    assert.equal(revRes.status,401);
    assert.equal((await revRes.json()).reauth,true);

    // GitHub 502 -> 502 reauth:false
    globalThis.fetch=async()=>new Response('bad gateway',{status:502});
    const outRes=await worker.fetch(new Request('https://example.com/refresh',{method:'POST',headers:{Origin:PAGE_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify({session})}),env);
    assert.equal(outRes.status,502);
    assert.equal((await outRes.json()).reauth,false);

    // Downgraded permission -> 401 reauth:true
    globalThis.fetch=async url=>{
      if(String(url)==='https://github.com/login/oauth/access_token') return Response.json({access_token:'ghu_'+'m'.repeat(36),expires_in:28800});
      if(String(url).endsWith('/user')) return Response.json({id:76402568,login:'pickarm'});
      return Response.json({installations:[{id:7,app_id:42,permissions:{contents:'read'}}]});
    };
    const permRes=await worker.fetch(new Request('https://example.com/refresh',{method:'POST',headers:{Origin:PAGE_ORIGIN,'Content-Type':'application/json'},body:JSON.stringify({session})}),env);
    assert.equal(permRes.status,401);
    assert.equal((await permRes.json()).reauth,true);
  }finally{globalThis.fetch=original;}
});

test('rules proxy resolves live SHA, coalesces concurrent requests, handles 304, rejects bad paths, and falls back',async()=>{
  const original=globalThis.fetch;
  const sha1='a'.repeat(40);
  const sha2='b'.repeat(40);
  try{
    resetRulesCache();
    let infoCalls=0,rawCalls=0;
    globalThis.fetch=async url=>{
      const s=String(url);
      if(s.includes('info/refs')){
        infoCalls++;
        const sha=infoCalls===1?sha1:sha2;
        return new Response(`003d${sha} refs/heads/main\n`,{status:200});
      }
      rawCalls++;
      if(s.includes(`/${sha1}/personal/mihomo/proxy.list`)) return new Response('DOMAIN-SUFFIX,example.com\n',{status:200});
      if(s.includes(`/${sha1}/personal/loon/direct.list`)) return new Response('DOMAIN,cn.example.com\n',{status:200});
      if(s.includes(`/${sha2}/personal/mihomo/proxy.list`)) return new Response('DOMAIN-SUFFIX,new.example.com\n',{status:200});
      if(s.includes('/main/personal/mihomo/proxy.list')) return new Response('DOMAIN-SUFFIX,fallback.example.com\n',{status:200});
      return new Response('not found',{status:404});
    };

    const [r1,r2]=await Promise.all([
      worker.fetch(new Request('https://example.com/rules/mihomo/proxy.list'),{}),
      worker.fetch(new Request('https://example.com/rules/loon/direct.list'),{}),
    ]);
    assert.equal(r1.status,200);
    assert.equal(r2.status,200);
    assert.equal(infoCalls,1);
    assert.equal(rawCalls,2);
    assert.equal(r1.headers.get('X-Rule-Commit'),sha1);
    assert.equal(r1.headers.get('Cache-Control'),'no-store, no-cache, must-revalidate');
    const etag=r1.headers.get('ETag');
    assert.equal(etag,`"${sha1}:mihomo/proxy.list"`);

    // ETag 304 avoids re-fetching raw body
    const before304=rawCalls;
    const r304=await worker.fetch(new Request('https://example.com/rules/mihomo/proxy.list',{headers:{'If-None-Match':`W/${etag}`}}),{});
    assert.equal(r304.status,304);
    assert.equal(rawCalls,before304);

    // HEAD returns empty body
    const rHead=await worker.fetch(new Request('https://example.com/rules/loon/direct.list',{method:'HEAD'}),{});
    assert.equal(rHead.status,200);
    assert.equal(await rHead.text(),'');

    // fresh=1 bypasses short head cache
    const rFresh=await worker.fetch(new Request('https://example.com/rules/mihomo/proxy.list?fresh=1'),{});
    assert.equal(rFresh.status,200);
    assert.equal(rFresh.headers.get('X-Rule-Commit'),sha2);
    assert.match(await rFresh.text(),/new\.example\.com/);

    // Invalid paths return 404
    assert.equal((await worker.fetch(new Request('https://example.com/rules/mihomo/..%2Fsecrets'),{})).status,404);
    assert.equal((await worker.fetch(new Request('https://example.com/rules/mihomo/%2e%2e/secrets.list'),{})).status,404);
    assert.equal((await worker.fetch(new Request('https://example.com/rules/other/file.list'),{})).status,404);

    // Fallback to raw main when info/refs fails
    resetRulesCache();
    globalThis.fetch=async url=>{
      if(String(url).includes('info/refs')) throw Error('git down');
      if(String(url).endsWith('/main/personal/mihomo/proxy.list')) return new Response('DOMAIN-SUFFIX,fallback.example.com\n',{status:200});
      return new Response('',{status:404});
    };
    const rFallback=await worker.fetch(new Request('https://example.com/rules/mihomo/proxy.list'),{});
    assert.equal(rFallback.status,200);
    assert.equal(rFallback.headers.get('X-Rule-Fallback'),'raw-main');
    assert.match(await rFallback.text(),/fallback\.example\.com/);
  }finally{
    resetRulesCache();
    globalThis.fetch=original;
  }
});
