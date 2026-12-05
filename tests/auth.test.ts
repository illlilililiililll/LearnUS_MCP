import { it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { EnvironmentCredentialProvider } from '../src/auth/CredentialProvider.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { SessionManager } from '../src/auth/SessionManager.js';
import { LearnUsError, safeCode } from '../src/errors.js';
afterEach(() => vi.unstubAllEnvs());
it('reports missing credentials without revealing values', async () => {
  vi.stubEnv('LEARNUS_ID',''); vi.stubEnv('LEARNUS_PASSWORD','');
  await expect(new EnvironmentCredentialProvider().getCredentials()).rejects.toThrow('CREDENTIALS_MISSING');
});
it('checks for configured credentials on cold status and avoids starting a browser when they are missing', async () => {
  const provider={getCredentials:vi.fn(async()=>{throw new LearnUsError('CREDENTIALS_MISSING');})};
  const auth=new PlaywrightAuthManager(provider);
  const context=vi.spyOn(auth.session,'getContext');
  expect(await auth.status()).toMatchObject({authenticated:false,lastLoginAt:null,loginMode:'auto',autoReloginEnabled:true,reason:'AUTH_REQUIRED'});
  expect(provider.getCredentials).toHaveBeenCalledOnce();
  expect(context).not.toHaveBeenCalled();
});
it('coalesces concurrent login attempts', async () => {
  const provider = {getCredentials:vi.fn(async () => {await new Promise(r => setTimeout(r, 10)); throw new Error('secret');})};
  const auth = new PlaywrightAuthManager(provider);
  const results = await Promise.allSettled(Array.from({length:10}, () => auth.ensureAuthenticated()));
  expect(provider.getCredentials).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(results)).not.toContain('secret');
});
it('sanitizes unexpected errors', () => expect(safeCode(new Error('Cookie password secret'))).toBe('NETWORK_ERROR'));
it('retries an expired request exactly once', async () => {
  const response = {text:async () => '<input name="password">',status:() => 200,ok:() => true,url:() => 'https://ys.learnus.org/login/index.php',dispose:vi.fn()};
  const get = vi.fn(async () => response);
  const auth = new PlaywrightAuthManager({getCredentials:vi.fn()});
  const ensure = vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  await expect(new LearnUsClient(auth).listCourses()).rejects.toThrow('AUTH_REQUIRED');
  expect(get).toHaveBeenCalledTimes(2);
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(response.dispose).toHaveBeenCalledTimes(2);
});
it('returns the original result after one successful reauthentication', async () => {
  const expired = {text:async () => '<input name="password">',status:() => 200,ok:() => true,url:() => 'https://ys.learnus.org/login/index.php',dispose:async () => {}};
  const valid = {...expired, url:() => 'https://ys.learnus.org/', text:async () => '<script>M.cfg={sesskey:"fixture"}</script><a href="/login/logout.php">Logout</a><a href="/course/view.php?id=9">Example</a>'};
  const get = vi.fn().mockResolvedValueOnce(expired).mockResolvedValueOnce(valid);
  const auth = new PlaywrightAuthManager({getCredentials:vi.fn()});
  vi.spyOn(auth,'ensureAuthenticated').mockResolvedValue();
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  expect((await new LearnUsClient(auth).listCourses()).courses[0].id).toBe(9);
  expect(get).toHaveBeenCalledTimes(2);
});
it('does not log in again for a stale failure from an older session generation', async () => {
  const provider = {getCredentials:vi.fn()};
  const auth = new PlaywrightAuthManager(provider);
  auth.session.generation = 2;
  auth.session.sesskey = 'fixture';
  await auth.ensureAuthenticated(1);
  expect(provider.getCredentials).not.toHaveBeenCalled();
});
it('trusts an active in-memory session until a data request reports expiry',async()=>{
  const provider={getCredentials:vi.fn()},auth=new PlaywrightAuthManager(provider),get=vi.fn();
  auth.session.sesskey='fixture';vi.spyOn(auth.session,'active','get').mockReturnValue(true);
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  await auth.ensureAuthenticated();expect(get).not.toHaveBeenCalled();expect(provider.getCredentials).not.toHaveBeenCalled();
});

it('probes only the dashboard and records its current session key',async()=>{
  const provider={getCredentials:vi.fn()},auth=new PlaywrightAuthManager(provider);
  vi.spyOn(auth.session,'active','get').mockReturnValue(true);
  auth.session.sesskey='previous-key';
  const get=vi.fn(async(url:string)=>({
    status:()=>200,ok:()=>true,url:()=>url,dispose:async()=>undefined,
    text:async()=>new URL(url).pathname==='/my/'?'<script>M.cfg={sesskey:"fresh"}</script>'+
      '<div data-region="user-menu"><a href="/user/profile.php?id=41">Profile</a></div>':'<main>Unrecognized LearnUs homepage</main>',
  }));
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  expect(await auth.status()).toMatchObject({authenticated:true,lastLoginAt:null,autoReloginEnabled:true});
  expect(get.mock.calls.map(([url])=>new URL(url).pathname)).toEqual(['/my/']);
  expect(auth.session.sesskey).toBe('fresh');
  expect(provider.getCredentials).not.toHaveBeenCalled();
});

it('returns safe status details when an expired session cannot be restored',async()=>{
  const provider={getCredentials:vi.fn(async()=>{throw new Error('private fixture password');})};
  const auth=new PlaywrightAuthManager(provider);
  vi.spyOn(auth.session,'active','get').mockReturnValue(true);
  auth.session.sesskey='expired';
  const get=vi.fn(async()=>({status:()=>401,ok:()=>false,url:()=>'https://ys.learnus.org/',text:async()=>'',dispose:async()=>undefined}));
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  expect(await auth.status()).toMatchObject({authenticated:false,lastLoginAt:null,autoReloginEnabled:true,reason:'AUTH_REQUIRED'});
  expect(provider.getCredentials).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledOnce();
});

it.each(['AUTH_FAILED','AUTH_CHALLENGE_REQUIRED'] as const)('coalesces a failed renewal from multiple requests with %s',async code=>{
  const provider={getCredentials:vi.fn(async()=>{await Promise.resolve();throw new LearnUsError(code);})};
  const auth=new PlaywrightAuthManager(provider);
  auth.session.generation=1;
  auth.session.sesskey='synthetic-old';
  let releaseLate!:()=>void;
  const late=new Promise<void>(resolve=>{releaseLate=resolve;});
  const request=vi.fn(async()=>{throw new LearnUsError('SESSION_EXPIRED');});
  const concurrent=[auth.withSessionRetry(request),auth.withSessionRetry(request),
    auth.withSessionRetry(async()=>{await late;return request();})];
  const checked=concurrent.map(result=>expect(result).rejects.toMatchObject({code:'AUTH_REQUIRED'}));
  await Promise.all(checked.slice(0,2));
  releaseLate();
  await checked[2];
  expect(provider.getCredentials).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(3);
});

it('shares one re-login budget across requests originating in the same tool',async()=>{
  const auth=new PlaywrightAuthManager({getCredentials:vi.fn()});
  const ensure=vi.spyOn(auth,'ensureAuthenticated').mockImplementation(async()=>{auth.session.generation++;});
  const expired=new LearnUsError('SESSION_EXPIRED');
  const first=vi.fn().mockRejectedValueOnce(expired).mockResolvedValueOnce('read');
  const second=vi.fn().mockRejectedValue(expired);
  await expect(auth.withSessionRetry(async()=>{
    expect(await auth.withSessionRetry(first)).toBe('read');
    return auth.withSessionRetry(second);
  })).rejects.toMatchObject({code:'AUTH_REQUIRED'});
  expect(ensure).toHaveBeenCalledExactlyOnceWith(0);
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(1);
});

it('forces renewal when an in-flight status probe finishes without replacing an expired session',async()=>{
  const provider={getCredentials:vi.fn(async()=>{throw new LearnUsError('AUTH_FAILED');})};
  const auth=new PlaywrightAuthManager(provider);
  vi.spyOn(auth.session,'active','get').mockReturnValue(true);
  let reply!:()=>void;
  const responseReady=new Promise<void>(resolve=>{reply=resolve;});
  const get=vi.fn(async()=>{
    await responseReady;
    return {ok:()=>true,status:()=>200,url:()=>'https://ys.learnus.org/',dispose:async()=>undefined,
      text:async()=>'<body class="loggedin"><script>M.cfg={sesskey:"fixture"}</script></body>'};
  });
  vi.spyOn(auth.session,'getDataContext').mockResolvedValue({request:{get}} as never);
  const probe=auth.ensureAuthenticated();
  const request=vi.fn(async()=>{throw new LearnUsError('SESSION_EXPIRED');});
  const recovered=expect(auth.withSessionRetry(request)).rejects.toMatchObject({code:'AUTH_REQUIRED'});
  reply();
  await probe;
  await recovered;
  expect(provider.getCredentials).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
});

it('reuses the headless playback context per session and replaces it when the browser mode changes',async()=>{
  const session=new SessionManager(),openBrowser=vi.spyOn(session,'getContext');
  session.useDataSession(session.newDataSession([{name:'MoodleSession',value:'synthetic',domain:'ys.learnus.org',path:'/',secure:true,httpOnly:true,sameSite:'Lax',expires:-1}]));
  const context=()=>{
    const events=new EventEmitter();
    return Object.assign(events,{close:vi.fn(async()=>{events.emit('close');})});
  };
  const first=context(),second=context(),visible=context();
  const newContext=vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const close=vi.fn().mockResolvedValue(undefined);
  const visibleClose=vi.fn().mockResolvedValue(undefined);
  const launch=vi.spyOn(chromium,'launch')
    .mockResolvedValueOnce({newContext,close,isConnected:()=>true} as never)
    .mockResolvedValueOnce({newContext:vi.fn().mockResolvedValue(visible),close:visibleClose,isConnected:()=>true} as never);
  try{
    expect(await Promise.all([session.openPlaybackContext(),session.openPlaybackContext()])).toEqual([first,first]);
    expect(await session.openPlaybackContext()).toBe(first);
    expect(newContext).toHaveBeenCalledTimes(1);
    expect(newContext).toHaveBeenCalledWith(expect.objectContaining({locale:'ko-KR',timezoneId:'Asia/Seoul',
      storageState:{cookies:[expect.objectContaining({name:'MoodleSession',domain:'ys.learnus.org'})],origins:[]}}));
    session.generation++;
    expect(await session.openPlaybackContext()).toBe(second);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenNthCalledWith(1,{headless:true,timeout:15000,args:['--autoplay-policy=no-user-gesture-required']});
    expect(await session.openPlaybackContext('visible')).toBe(visible);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenNthCalledWith(2,{headless:false,timeout:15000});
  }finally{await session.close();launch.mockRestore();}
  expect(close).toHaveBeenCalledTimes(1);
  expect(visibleClose).toHaveBeenCalledTimes(1);
});
