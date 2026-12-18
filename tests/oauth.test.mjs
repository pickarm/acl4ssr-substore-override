import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_ORIGIN,
  STORAGE_KEY,
  REFRESH_BUFFER_MS,
  validAuthMessage,
  normalizeAuth,
  loadStoredAuth,
  saveStoredAuth,
  clearStoredAuth,
  isTokenFresh,
  refreshAuthSession,
} from '../docs/oauth.mjs';

function mockStorage(){
  const map=new Map();
  return {
    getItem:k=>map.has(k)?map.get(k):null,
    setItem:(k,v)=>map.set(k,String(v)),
    removeItem:k=>map.delete(k),
  };
}

test('login message must match origin, popup, nonce and owner',()=>{
  const source={},expected={origin:AUTH_ORIGIN,source,nonce:'client-nonce'};
  const event={origin:AUTH_ORIGIN,source,data:{type:'rule-desk-github-auth',nonce:'client-nonce',user:{id:76402568},token:'ghu_'+'x'.repeat(36),session:'iv.body',expiresAt:Date.now()+3600000}};
  assert.ok(validAuthMessage(event,expected));
  assert.ok(validAuthMessage({...event,data:{...event.data,session:null,expiresAt:null}},expected));
  assert.ok(!validAuthMessage({...event,data:{...event.data,session:'bad-session-without-dot'}},expected));
  assert.ok(!validAuthMessage({...event,origin:'https://other.example.com'},expected));
  assert.ok(!validAuthMessage({...event,source:{}},expected));
  assert.ok(!validAuthMessage({...event,data:{...event.data,nonce:'another-nonce'}},expected));
  assert.ok(!validAuthMessage({...event,data:{...event.data,user:{id:1}}},expected));
  assert.ok(!validAuthMessage({...event,data:{...event.data,token:'bad-token'}},expected));
});

test('stored auth helpers safely save, load, clear, and ignore corrupted payloads',()=>{
  const storage=mockStorage();
  const sample={mode:'oauth',token:'ghu_'+'a'.repeat(36),session:'iv.cipher',expiresAt:1234567890000,sessionExpiresAt:9999999999000,user:{id:76402568,login:'pickarm'}};
  assert.equal(saveStoredAuth(sample,storage),true);
  assert.deepEqual(loadStoredAuth(storage),sample);
  clearStoredAuth(storage);
  assert.equal(loadStoredAuth(storage),null);

  storage.setItem(STORAGE_KEY,'{broken json');
  assert.equal(loadStoredAuth(storage),null);
  storage.setItem(STORAGE_KEY,JSON.stringify({mode:'pat',token:''}));
  assert.equal(loadStoredAuth(storage),null);
  assert.equal(normalizeAuth({mode:'oauth',token:'',session:'iv.cipher',user:{id:76402568,login:'pickarm'}}).session,'iv.cipher');
});

test('isTokenFresh enforces refresh buffer window',()=>{
  const now=1_000_000_000;
  assert.equal(isTokenFresh({mode:'pat',token:'github_pat_'+'p'.repeat(30),expiresAt:null},now),true);
  assert.equal(isTokenFresh({mode:'oauth',token:'ghu_'+'a'.repeat(36),expiresAt:now+REFRESH_BUFFER_MS+60000},now),true);
  assert.equal(isTokenFresh({mode:'oauth',token:'ghu_'+'a'.repeat(36),expiresAt:now+REFRESH_BUFFER_MS-1000},now),false);
  assert.equal(isTokenFresh({mode:'oauth',token:'ghu_'+'a'.repeat(36),expiresAt:now-1000},now),false);
  assert.equal(isTokenFresh({mode:'oauth',token:'',session:'iv.cipher'},now),false);
});

test('refreshAuthSession returns updated credentials and propagates reauth vs transient errors',async()=>{
  const okFetch=async(url,opts)=>{
    assert.equal(url,`${AUTH_ORIGIN}/refresh`);
    assert.equal(opts.method,'POST');
    return Response.json({token:'ghu_'+'z'.repeat(36),session:'iv2.cipher2',expiresIn:28800,user:{id:76402568,login:'pickarm'}});
  };
  const next=await refreshAuthSession('iv1.cipher1',okFetch);
  assert.equal(next.token,'ghu_'+'z'.repeat(36));
  assert.equal(next.session,'iv2.cipher2');
  assert.ok(Number.isFinite(next.expiresAt));

  await assert.rejects(
    refreshAuthSession('iv1.cipher1',async()=>Response.json({error:'授权失效',reauth:true},{status:401})),
    err=>err.status===401&&err.reauth===true,
  );

  await assert.rejects(
    refreshAuthSession('iv1.cipher1',async()=>Response.json({error:'上游故障',reauth:false},{status:502})),
    err=>err.status===502&&err.reauth===false,
  );
});
