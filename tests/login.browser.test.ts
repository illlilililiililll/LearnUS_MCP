import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { SessionManager } from '../src/auth/SessionManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { cacheAccount } from '../src/client/DiskCache.js';

vi.mock('../src/setup/EnvFile.js',async importOriginal=>{
  const actual=await importOriginal<typeof import('../src/setup/EnvFile.js')>();
  return process.platform!=='win32'||process.env.LEARNUS_VERIFY_WINDOWS_ACL==='1'?actual:
    {...actual,privateCacheDirectory:async(root:string)=>{await mkdir(root,{recursive:true});}};
});
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({headless:true}); });
afterAll(async () => { await browser?.close(); });

it.each(['success', 'restart', 'fallback', 'rejected', 'challenge', 'result_challenge', 'result_rejected', 'http_error', 'network_error', 'untrusted_redirect'] as const)('runs the actual browser SSO flow: %s', async mode => {
  const context = await browser.newContext();
  const getCredentials=vi.fn(async () => ({id:'synthetic-id',password:'synthetic-private'}));
  const authenticated = '<script>M.cfg={sesskey:"synthetic-session"}</script><a href="/login/logout.php">Logout</a>';
  let language='en';
  const fetcher=vi.fn<typeof fetch>().mockImplementation(async (input,init)=>{
    const url=new URL(String(input)),path=url.pathname;
    if(path==='/my/'||path==='/fixture-data'){
      expect(new Headers(init?.headers).get('cookie')).toBe('MoodleSession=fixture-home');
      if(url.searchParams.get('lang')==='ko')language='ko';
      return new Response(`<html lang="${language}">${authenticated}</html>`);
    }
    if(path==='/passni/sso/spLogin2.php')return new Response('<form name="frmSSO" method="post" action="https://infra.yonsei.ac.kr/sso/PmSSOService"><input name="app_id" value="fixture-app"><input name="S1" value="fixture-s1"></form>');
    if(path==='/sso/PmSSOService')return new Response('<form name="ssoLoginForm" method="post" action="/sso/PmSSOAuthService"><input type="hidden" name="captcha_yn" value="Y"><div id="g-recaptcha"></div></form>');
    return new Response('<main>LearnUs home</main>');
  });
  const auth = new PlaywrightAuthManager({getCredentials},new SessionManager(undefined,fetcher),undefined,()=>mode==='fallback'?'auto':'browser');
  vi.spyOn(auth.session,'getContext').mockResolvedValue(context);
  const api=vi.fn();
  const dataContext=vi.spyOn(auth.session,'getDataContext');
  let callbackReached = false;
  let entryFromHome = false;
  let entryHasSession = false;
  let initialLanguage:string|null|undefined;
  let contactedOutside=false;
  const navigations: string[] = [];
  // All browser requests are synthetic; no actual LearnUs/SSO requests or credentials.
  await context.route('**/*', async route => {
    const url=new URL(route.request().url()),path=url.pathname;
    if(url.hostname==='outside.example'){contactedOutside=true;return route.abort();}
    if(path==='/'&&route.request().isNavigationRequest()&&initialLanguage===undefined)initialLanguage=url.searchParams.get('lang');
    if (route.request().isNavigationRequest()) navigations.push(path);
    if (path === '/' && mode === 'network_error') return route.abort('namenotresolved');
    if(path === '/passni/sso/spLogin2.php') {
      entryFromHome = route.request().headers().referer === 'https://ys.learnus.org/';
      entryHasSession = (await route.request().allHeaders()).cookie?.includes('MoodleSession=fixture-home') ?? false;
      if (!entryFromHome || !entryHasSession || mode === 'http_error') return route.fulfill({status:403,body:'Denied'});
      if(mode==='untrusted_redirect')return route.fulfill({status:307,headers:{location:'https://outside.example/'}});
      return route.fulfill({contentType:'text/html; charset=utf-8',body:'<body onload="document.forms[0].submit()"><form method="post" action="https://infra.yonsei.ac.kr/sso/PmSSOService"></form></body>'});
    }
    if(path === '/sso/PmSSOService') return route.fulfill({contentType:'text/html; charset=utf-8',body:`
      <form method="post" action="/sso/PmSSOAuthService"><input id="loginId"><input id="loginPasswd" type="password"><input type="hidden" name="E2" value="synthetic-encrypted"><a id="loginBtn" href="#">Login</a>${mode==='fallback'?'<input type="hidden" name="captcha_yn" value="Y"><div id="g-recaptcha"></div>':''}</form>
      <img src="/delayed-image">
      <script>window.onload=()=>{ document.querySelector('#loginBtn').onclick=()=>{
        ${mode === 'success' || mode==='restart' || mode==='fallback' || mode.startsWith('result_') ? 'document.querySelector("form").submit();' : `alert('${mode === 'challenge' ? '추가 인증번호' : 'synthetic-private rejection'}');`}
        return false;
      }; };</script>`});
    if(path === '/delayed-image') { await new Promise(resolve => setTimeout(resolve,300)); return route.fulfill({status:204}); }
    if(path === '/sso/PmSSOAuthService') {
      if (mode === 'result_rejected') return route.fulfill({contentType:'text/html; charset=utf-8',body:'<main>로그인 실패: synthetic-private</main>'});
      const body = mode === 'result_challenge'
        ? '<label>Verification code <input autocomplete="one-time-code"></label>'
        : '<body onload="document.forms[0].submit()"><form method="post" action="https://ys.learnus.org/passni/sso/spLoginData.php"></form></body>';
      return route.fulfill({contentType:'text/html; charset=utf-8',body});
    }
    if(path === '/passni/sso/spLoginData.php') { callbackReached = true; language='en'; return route.fulfill({contentType:'text/html; charset=utf-8',body:'<body onload="location.href=\'/\'"></body>'}); }
    if(path === '/') return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'set-cookie':'MoodleSession=fixture-home; Path=/; Secure; HttpOnly'},body:callbackReached ? authenticated : '<a href="/passni/sso/spLogin2.php">Login</a>'});
    return route.abort();
  });
  try {
    if (mode === 'network_error') {
      await expect(auth.ensureAuthenticated()).rejects.toThrow('NETWORK_ERROR');
      expect(auth.loginDiagnostics).toMatchObject({reason:'network_error',requestFailures:1,ssoPostSent:false,documentStatus:0});
      expect(navigations).toEqual(['/']);
      expect(initialLanguage).toBe('ko');
      return;
    }
    if(mode==='fallback'){
      await expect(auth.status()).resolves.toMatchObject({authenticated:true,loginMode:'browser',lastLoginDurationMs:expect.any(Number),
        httpLogin:{stage:'sso_form',reason:'captcha_field',httpStatuses:{entry:[200,200],sso_form:[200]}}});
      expect(fetcher).toHaveBeenCalledTimes(5);
      expect(language).toBe('ko');
      expect(getCredentials).toHaveBeenCalledOnce();
      expect(navigations.filter(path=>path==='/sso/PmSSOAuthService')).toHaveLength(1);
    } else if(mode==='restart'){
      const root=await mkdtemp(path.join(tmpdir(),'learnus-browser-restart-'));
      const nextAuth=new PlaywrightAuthManager({getCredentials},new SessionManager(undefined,fetcher),undefined,()=> 'browser');
      vi.spyOn(nextAuth.session,'getContext').mockResolvedValue(context);
      const weeklyClient=(manager:PlaywrightAuthManager,cmid:number)=>{
        const client=new LearnUsClient(manager,{persistent:{root,account:()=>cacheAccount('fixture')}});
        vi.spyOn(client,'listActivities').mockImplementation(async()=>{
          await manager.ensureAuthenticated();
          const response=await (await manager.session.getDataContext()).request.get('https://ys.learnus.org/fixture-data');
          expect(await response.text()).toContain('lang="ko"');
          return {activities:[{id:cmid,type:'unknown',module:'resource'}]};
        });
        vi.spyOn(client,'upcoming').mockResolvedValue({events:[],warnings:[],truncated:false});
        vi.spyOn(client,'listAnnouncements').mockResolvedValue({items:[],warnings:[],diagnostics:{
          courseCount:0,announcementWidgetCount:0,emptyCourseCount:0,boardCount:0,boardRequestCount:0,announcementCount:0,parserMismatchCount:0,
        }});
        vi.spyOn(client,'getVideoAttendance').mockResolvedValue({mode:'unknown',items:[],warnings:[],currentWeek:undefined,semester:undefined});
        return client;
      };
      try{
        const input={courseId:'7'},first=weeklyClient(auth,12),second=weeklyClient(nextAuth,13);
        expect(await first.getWeeklyTasks(input)).toMatchObject({resources:[{cmid:12}]});
        await auth.close();
        callbackReached=false;
        expect(await second.getWeeklyTasks(input)).toMatchObject({stale:true,resources:[{cmid:12}]});
        expect(second.performanceMetrics().tools.get_weekly_tasks.requests).toBe(0);
        await second.finishWeeklyRefresh();
        expect(nextAuth.session.generation).toBe(1);
        expect(await second.getWeeklyTasks(input)).toMatchObject({resources:[{cmid:13}]});
      }finally{
        await nextAuth.close();
        await rm(root,{recursive:true,force:true});
      }
    } else if(mode === 'success') {
      const [status]=await Promise.all([auth.status(),auth.ensureAuthenticated(),auth.ensureAuthenticated()]);
      expect(status).toMatchObject({authenticated:true,lastLoginAt:expect.stringMatching(/\+09:00$/),autoReloginEnabled:true});
      expect(auth.session.generation).toBe(1);
      expect(language).toBe('ko');
      expect(auth.loginDiagnostics).toMatchObject({reason:'authenticated',ssoPostSent:true,callbackSeen:true});
      dataContext.mockResolvedValue({request:{get:api}} as never);
      callbackReached=false;
      const articleRequests:number[]=[];
      api.mockImplementation(async value=>{
        const url=new URL(String(value)),isArticle=url.pathname==='/mod/ubboard/article.php';
        const status=!callbackReached?isArticle?303:401:200;
        if(isArticle)articleRequests.push(status);
        return {ok:()=>status===200,status:()=>status,url:()=>url.href,dispose:async()=>undefined,
          text:async()=>isArticle?'<article><h2>Notice</h2><div class="content">Fixture</div></article>':authenticated} as never;
      });
      const client=new LearnUsClient(auth);
      const notices=await Promise.all([client.getAnnouncement('11','21'),client.getAnnouncement('11','22')]);
      expect(notices.map(notice=>notice.item?.title)).toEqual(['Notice','Notice']);
      expect(articleRequests.sort()).toEqual([200,200,303,303]);
      expect(auth.session.generation).toBe(2);
      expect(getCredentials).toHaveBeenCalledTimes(2);
      const previous=await auth.status();
      expect(previous).toMatchObject({authenticated:true,lastLoginAt:expect.stringMatching(/\+09:00$/),autoReloginEnabled:true});
      callbackReached=false;
      expect(await auth.status()).toMatchObject({authenticated:true,lastLoginAt:expect.any(String),autoReloginEnabled:true});
      expect(auth.session.generation).toBe(3);
      expect(getCredentials).toHaveBeenCalledTimes(3);
    } else if(mode==='untrusted_redirect'){
      await expect(auth.ensureAuthenticated()).rejects.toMatchObject({code:'UNTRUSTED_AUTH_ORIGIN'});
      expect(contactedOutside).toBe(false);
    } else if (mode === 'http_error') {
      await expect(auth.ensureAuthenticated()).rejects.toThrow('NETWORK_ERROR');
      expect(auth.loginDiagnostics).toMatchObject({stage:'sso_entry',reason:'http_error',documentStatus:403,clicked:false});
    } else if (mode === 'result_challenge') {
      await expect(auth.ensureAuthenticated()).rejects.toThrow('AUTH_CHALLENGE_REQUIRED');
      expect(auth.loginDiagnostics).toMatchObject({stage:'sso_result',reason:'challenge',ssoPostSent:true,callbackSeen:false});
    } else if (mode === 'result_rejected') {
      await expect(auth.ensureAuthenticated()).rejects.toThrow('AUTH_FAILED');
      expect(auth.loginDiagnostics).toMatchObject({stage:'sso_result',reason:'sso_rejected',ssoPostSent:true,ssoHasEncryptedField:true,callbackSeen:false,documentStatus:200,
        ssoResultPage:{loaded:true,relayForm:false,verificationMessage:false,rejectionMessage:true}});
      expect(navigations.filter(path => path === '/sso/PmSSOAuthService')).toHaveLength(1);
      expect(auth.session.generation).toBe(0);
    } else {
      await expect(auth.ensureAuthenticated()).rejects.toThrow(mode === 'challenge' ? 'AUTH_CHALLENGE_REQUIRED' : 'AUTH_FAILED');
      expect(auth.loginDiagnostics).toMatchObject({reason:mode === 'challenge' ? 'challenge' : 'dialog',ssoPostSent:false});
    }
    expect(entryFromHome).toBe(true);
    expect(entryHasSession).toBe(true);
    expect(initialLanguage).toBe('ko');
    expect(navigations.slice(0, 2)).toEqual(['/', '/passni/sso/spLogin2.php']);
    expect(JSON.stringify(auth.loginDiagnostics)).not.toMatch(/synthetic|password|sesskey/);
  } finally { await context.close(); }
}, 15000);

