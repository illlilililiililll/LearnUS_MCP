import { constants, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { FetchSession, SSO_ORIGIN } from '../src/auth/FetchSession.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { SessionManager } from '../src/auth/SessionManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { ORIGIN } from '../src/normalize.js';

const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk=pair.publicKey.export({format:'jwk'});
const hex=(value:string)=>Buffer.from(value,'base64url').toString('hex');
const credentials={id:'synthetic-"학번',password:'synthetic-\\비밀\n'};
const challenge='123ABC';
const form=(name:string,action:string,fields:Record<string,string>)=>
  `<form name="${name}" method="post" action="${action}">`+
  Object.entries(fields).map(([key,value])=>`<input type="hidden" name="${key}" value="${value}">`).join('')+'</form>';
const entry=form('frmSSO',SSO_ORIGIN+'/sso/PmSSOService',{app_id:'fixture-app',S1:'fixture-s1',retUrl:'/'});
const incompleteEntry=form('frmSSO',SSO_ORIGIN+'/sso/PmSSOService',{app_id:'fixture-app',other:'private-field-value'});
const authForm=(flag='N')=>form('ssoLoginForm','/sso/PmSSOAuthService',{
  E2:'',E3:'',E4:'',captcha_yn:flag,loginId:'ignored-user',loginPasswd:'ignored-password',
});
const ssoChallenge=`var ssoChallenge='${challenge}';`;
const publicKey=`rsa.setPublic('${hex(jwk.n!)}','${hex(jwk.e!)}');`;
const loginPage=(flag='N',script=ssoChallenge+publicKey)=>authForm(flag)+`<script>${script}</script><div id="g-recaptcha"></div>`;
const sparsePage='<form name="ssoLoginForm" action="/sso/PmSSOAuthService"><input name="loginId"><input name="loginPasswd"></form>'+
  `<script>${ssoChallenge+publicKey}</script>`;
const formOwnerPage='<div id=botCheck"></div><form id="ssoLoginForm" method="post" action="/sso/PmSSOAuthService">'+
  '<input type="hidden" name="E2"><input name="loginId"><input name="loginPasswd"><input name="unrelated" form="other">'+
  '<form action=""><input type="hidden" name="retUrl" value="/"></form></form>'+
  '<form id="other"><input type="hidden" name="captcha_yn" value="Y"></form>'+
  '<input type="hidden" name="captcha_yn" form="ssoLoginForm" value="N">'+`<script>${ssoChallenge+publicKey}</script>`;
const fields={E3:'fixture-e3',E4:'fixture-e4',S2:'fixture-s2',CLTID:'fixture-client',captcha_yn:'N'};
const callback=ORIGIN+'/passni/sso/spLoginData.php';
const relay=form('ssoLoginForm',callback,fields)+`<script>function rejectLogin(){ alert('Invalid password'); }</script>`;
const callbackPage=`<script>
  var errorCode = '';
  var loginType = 'redirect';
  if (errorCode == '') {
    if (loginType == 'popup') document.location.href = '/passni/sso/spLoginResponse.php';
    else document.location.href = '/passni/spLoginProcess.php';
  } else document.location.href = '/passni/sso/spError.php?code=' + errorCode;
</script>`;
const dashboard='<script>M.cfg={sesskey:"fixture-key"}</script><a href="/login/logout.php">Logout</a><a href="/course/view.php?id=7">Course</a>';
const html=(value:string,headers:HeadersInit={})=>new Response(value,{headers});
type Variant='ok'|'legacy'|'emptyFlag'|'hiddenHelp'|'relayFlag'|'password'|'captcha'|'captchaImage'|'otp'|'challengeMessage'|
  'flagOnly'|'repeated'|'mapping'|'missingChallenge'|'missingKey'|'externalForm'|'externalRedirect'|'insecureRedirect'|'unsafeRelay'|'httpError'|'jsEntry'|
  'sparseForm'|'formOwner'|'missingEntryField'|'missingRelayFields';

function fixture(variant:Variant='ok',mode:'auto'|'http'='auto',fallback=mode==='auto'){
  let loggedIn=false;
  let language='en';
  const fetcher=vi.fn<typeof fetch>(async(input,init)=>{
    const url=new URL(String(input)),path=url.pathname,headers=new Headers(init?.headers);
    const posted=new URLSearchParams(String(init?.body??''));
    expect(init?.redirect).toBe('manual');
    switch(path){
      case '/':
        if(url.searchParams.has('lang'))expect(headers.has('cookie')).toBe(false);
        return url.searchParams.has('lang')?html('Home',{'set-cookie':'MoodleSession=fixture-home; Path=/; Secure; HttpOnly'}):html(loggedIn?`<html lang="${language}">${dashboard}</html>`:'Logged out');
      case '/my/':
        expect(headers.get('cookie')).toBe('MoodleSession=fixture-authenticated');
        if(url.searchParams.get('lang')==='ko')language='ko';
        return html(`<html lang="${language}">${dashboard}</html>`);
      case '/passni/sso/spLogin2.php':
        expect(headers.get('cookie')).toBe('MoodleSession=fixture-home');
        if(variant==='externalRedirect'||variant==='insecureRedirect')
          return new Response(null,{status:302,headers:{location:variant==='externalRedirect'?'https://outside.example/?token=private-query':'http://infra.yonsei.ac.kr/sso/'}});
        if(variant==='externalForm')return html(form('frmSSO','https://outside.example/',{S1:'fixture-s1'}));
        if(variant==='missingEntryField')return html(incompleteEntry,{'content-type':'application/x-private-fixture; token=private-token'});
        if(variant==='jsEntry')return html(`<script>location.href='${SSO_ORIGIN}/sso/PmSSOService';</script>`);
        return html(entry);
      case '/sso/PmSSOService':{
        expect(headers.get('cookie')??'').not.toContain('MoodleSession=');
        expect(posted.get('S1')).toBe(variant==='jsEntry'?null:'fixture-s1');
        const cookies=new Headers({'set-cookie':'Infra=fixture-infra; Path=/sso; Secure'});
        cookies.append('set-cookie','Other=fixture-foreign; Domain=learnus.org');
        if(variant==='httpError')return new Response('private-body',{status:403,headers:cookies});
        if(variant==='captcha')return html(loginPage('Y')+'<label>CAPTCHA <input name="captcha"></label>',cookies);
        if(variant==='captchaImage')return html(loginPage('N')+'<img id="captchaImage" src="/captcha.png">',cookies);
        if(variant==='flagOnly')return html(loginPage('Y')+'<div style="display: none !important"><input name="captcha"></div>',cookies);
        if(variant==='hiddenHelp')return html(loginPage()+'<footer>To reset your password, enter your verification code on the reset page.</footer><div hidden><input name="otp"></div>',cookies);
        if(variant==='emptyFlag')return html(loginPage(''),cookies);
        if(variant==='sparseForm')return html(sparsePage,cookies);
        if(variant==='formOwner')return html(formOwnerPage,cookies);
        if(variant==='missingChallenge')return html(loginPage('N',publicKey),cookies);
        if(variant==='missingKey')return html(loginPage('N',ssoChallenge),cookies);
        return html(loginPage(),cookies);
      }
      case '/sso/PmSSOAuthService':{
        expect(headers.get('cookie')).toBe('Infra=fixture-infra');
        const block=privateDecrypt({key:pair.privateKey,padding:constants.RSA_NO_PADDING},Buffer.from(posted.get('E2')!,'hex'));
        expect(block.subarray(0,2)).toEqual(Buffer.from([0,2]));
        expect(block.subarray(block.indexOf(0,2)+1).toString())
          .toBe(`{"userid": ${JSON.stringify(credentials.id)}, "userpw": ${JSON.stringify(credentials.password)}, "ssoChallenge": "${challenge}"}`);
        expect(posted.get('loginId')).toBe('');
        expect(posted.get('loginPasswd')).toBe('');
        if(variant==='sparseForm')expect(posted.has('captcha_yn')).toBe(false);
        if(variant==='formOwner'){
          expect(posted.getAll('captcha_yn')).toEqual(['N']);
          expect(posted.get('retUrl')).toBe('/');
          expect(posted.has('unrelated')).toBe(false);
        }
        if(variant==='password')return html(authForm()+'<script>var returnMessage="Invalid " + "password";</script>');
        if(variant==='otp')return html('<input autocomplete="one-time-code">');
        if(variant==='challengeMessage')return html(authForm()+'<script>var returnMessage="Additional verification is required";</script>');
        if(variant==='repeated')return html(loginPage());
        if(variant==='mapping')return html(relay+`<script>var appSyncMapCnt='0';</script>`);
        if(variant==='unsafeRelay')return new Response(null,{status:307,headers:{location:callback}});
        if(variant==='missingRelayFields')return html(form('ssoLoginForm',callback,{E3:fields.E3,E4:fields.E4,S2:''}));
        if(variant==='relayFlag')return html(form('ssoLoginForm',callback,{...fields,captcha_yn:'Y'}));
        return html(variant==='legacy'?form('ssoLoginForm','/sso/SSOLegacy.do',fields):relay);
      }
      case '/sso/SSOLegacy.do':return html(relay);
      case '/passni/sso/spLoginData.php':
        expect(posted.get('S2')).toBe(fields.S2);
        expect(headers.get('cookie')).toBe('MoodleSession=fixture-home');
        expect(headers.get('origin')).toBe(SSO_ORIGIN);
        return html(callbackPage);
      case '/passni/spLoginProcess.php':
        loggedIn=true;
        language='en';
        return html('<script>location.href="/";</script>',{'set-cookie':'MoodleSession=fixture-authenticated; Path=/; Secure'});
      default:throw Error('UNEXPECTED_FIXTURE_REQUEST');
    }
  });
  const session=new SessionManager(undefined,fetcher);
  const auth=new PlaywrightAuthManager({getCredentials:async()=>credentials},session,()=>true,()=>mode,fallback);
  return {auth,session,fetcher,switchToEnglish:()=>{language='en';}};
}

it.each(['ok','legacy','emptyFlag','hiddenHelp','relayFlag','jsEntry','sparseForm','formOwner'] as const)('logs in and reads courses without Chromium (%s)',async variant=>{
  const {auth,session,fetcher}=fixture(variant);
  const browser=vi.spyOn(session,'getContext');
  const cold=await Promise.all([auth.status(),auth.ensureAuthenticated(),auth.ensureAuthenticated()]);
  expect(cold[0]).toMatchObject({authenticated:true,loginMode:'http',lastLoginDurationMs:expect.any(Number)});
  expect(cold[0].httpLogin).toEqual({stage:'learnus',reason:'authenticated',attempt:'cold',httpStatuses:{
    entry:[200,200],sso_form:[200],auth_post:[200],relay:variant==='legacy'?[200,200]:[200],callback:[200],learnus:[200],
  },response:{contentType:'text/plain',bodyBytes:Buffer.byteLength(`<html lang="en">${dashboard}</html>`)}});
  expect(session.generation).toBe(1);
  expect(session.sesskey).toBe('fixture-key');
  expect(fetcher.mock.calls.slice(-2).map(([url])=>new URL(String(url)).pathname+new URL(String(url)).search)).toEqual(['/my/?lang=ko','/my/']);
  expect(await new LearnUsClient(auth).listCourses()).toMatchObject({courses:[{id:7}]});
  expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get('cookie')).toBe('MoodleSession=fixture-authenticated');
  await auth.ensureAuthenticated(1);
  expect(session.generation).toBe(2);
  expect(auth.loginDiagnostics.httpLogin).toMatchObject({attempt:'renewal',reason:'authenticated'});
  expect(browser).not.toHaveBeenCalled();
  expect(JSON.stringify(auth.loginDiagnostics)).not.toMatch(/synthetic|fixture/);
  await auth.close();
});

it('restores Korean before returning a read after the server changes language',async()=>{
  const {auth,session,fetcher,switchToEnglish}=fixture('ok','http');
  await auth.ensureAuthenticated();
  switchToEnglish();
  const data=await session.getDataContext();
  const results=await Promise.all([data.request.get(ORIGIN+'/'),data.request.get(ORIGIN+'/')]);
  for(const result of results)expect(await result.text()).toContain('<html lang="ko">');
  expect(fetcher.mock.calls.filter(([url])=>new URL(String(url)).search==='?lang=ko'&&new URL(String(url)).pathname==='/my/')).toHaveLength(2);
  await auth.close();
});

it('rejects a language change that only appears on the explicit language URL',async()=>{
  const data=new FetchSession(async input=>{
    const url=new URL(String(input)),locale=url.searchParams.has('lang')?'ko':'en';
    return html(`<html lang="${locale}">${dashboard}</html>`);
  });
  await expect(data.pinKorean()).rejects.toMatchObject({code:'LEARNUS_LOCALE_UNVERIFIED'});
});

it.each([
  ['password','AUTH_FAILED','auth_post','account_rejected',200],
  ['captcha','AUTH_CHALLENGE_REQUIRED','sso_form','captcha_ui',200],
  ['captchaImage','AUTH_CHALLENGE_REQUIRED','sso_form','captcha_ui',200],
  ['otp','AUTH_CHALLENGE_REQUIRED','auth_post','captcha_ui',200],
  ['challengeMessage','AUTH_CHALLENGE_REQUIRED','auth_post','challenge_message',200],
  ['externalForm','UNTRUSTED_AUTH_ORIGIN','entry','host_blocked',200],
  ['externalRedirect','UNTRUSTED_AUTH_ORIGIN','entry','host_blocked',302],
  ['insecureRedirect','UNTRUSTED_AUTH_ORIGIN','entry','host_blocked',302],
  ['unsafeRelay','UNTRUSTED_AUTH_ORIGIN','auth_post','host_blocked',307],
  ['httpError','NETWORK_ERROR','sso_form','http_error',403],
] as const)('reports %s without a browser fallback',async (variant,code,stage,reason,lastStatus)=>{
  const {auth,session,fetcher}=fixture(variant,code==='AUTH_FAILED'||code==='AUTH_CHALLENGE_REQUIRED'?'auto':'http');
  const browser=vi.spyOn(session,'getContext');
  await expect(auth.ensureAuthenticated()).rejects.toMatchObject({code});
  expect(auth.loginDiagnostics.httpLogin).toMatchObject({stage,reason,httpStatuses:{[stage]:expect.arrayContaining([lastStatus])}});
  expect(browser).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([url])=>new URL(String(url)).origin).every(origin=>[ORIGIN,SSO_ORIGIN].includes(origin))).toBe(true);
});

it.each([
  ['flagOnly','sso_form','captcha_field'],
  ['repeated','auth_post','same_form_repeated'],
  ['mapping','auth_post','account_mapping'],
  ['missingChallenge','sso_form','missing_challenge'],
  ['missingKey','sso_form','missing_key'],
] as const)('falls back once for ambiguous HTTP response %s and keeps HTTP mode strict',async(variant,stage,reason)=>{
  const {auth,session}=fixture(variant);
  const browser=vi.spyOn(session,'getContext').mockRejectedValue(new Error('SYNTHETIC_BROWSER'));
  await expect(auth.ensureAuthenticated()).rejects.toMatchObject({code:'NETWORK_ERROR'});
  expect(browser).toHaveBeenCalledOnce();
  expect(auth.loginDiagnostics.httpLogin).toMatchObject({stage,reason});
  const forced=fixture(variant,'http');
  const getContext=vi.spyOn(forced.session,'getContext');
  await expect(forced.auth.status()).resolves.toMatchObject({authenticated:false,loginMode:'http',error:'SSO_UNEXPECTED',httpLogin:{stage,reason}});
  await expect(forced.auth.ensureAuthenticated()).rejects.toMatchObject({code:'SSO_UNEXPECTED'});
  expect(getContext).not.toHaveBeenCalled();
  if(variant==='flagOnly')expect(forced.fetcher.mock.calls.some(([url])=>new URL(String(url)).pathname==='/sso/PmSSOAuthService')).toBe(false);
});

it('exposes only the stage, enum and response statuses for a blocked transfer',async()=>{
  const {auth}=fixture('externalRedirect','http');
  const status=await auth.status();
  expect(status).toMatchObject({authenticated:false,loginMode:'http',error:'UNTRUSTED_AUTH_ORIGIN',
    httpLogin:{stage:'entry',reason:'host_blocked',httpStatuses:{entry:[200,302]}}});
  expect(Object.keys(status.httpLogin??{}).sort()).toEqual(['attempt','error','httpStatuses','reason','stage']);
  expect(JSON.stringify(status)).not.toMatch(/https:|outside\.example|private-query|fixture|synthetic|Set-Cookie/i);
});

it('sends the captured browser navigation headers with referrers scoped to the destination origin',async()=>{
  const {auth,fetcher}=fixture();
  await auth.ensureAuthenticated();
  const calls=fetcher.mock.calls.filter(([url])=>new URL(String(url)).pathname!=='/my/')
    .map(([,init])=>({method:init?.method,headers:new Headers(init?.headers)}));
  for(const {headers} of calls){
    expect(headers.get('user-agent')).toMatch(/Chrome\/152\.0\.0\.0 Safari\/537\.36$/);
    expect(headers.get('accept')).toContain('application/xhtml+xml,application/xml;q=0.9');
    expect(headers.get('accept-language')).toBe('ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7');
  }
  expect(calls.map(({headers})=>headers.get('referer'))).toEqual([
    null,ORIGIN+'/',ORIGIN+'/',SSO_ORIGIN+'/sso/PmSSOService',SSO_ORIGIN+'/',
    ORIGIN+'/passni/sso/spLoginData.php',ORIGIN+'/passni/spLoginProcess.php',
  ]);
  expect(calls.map(({headers})=>headers.get('origin'))).toEqual([null,null,ORIGIN,SSO_ORIGIN,SSO_ORIGIN,null,null]);
  expect(calls.filter(({method})=>method==='POST').map(({headers})=>headers.get('content-type')))
    .toEqual(Array(3).fill('application/x-www-form-urlencoded'));
});

it('reports missing required names and allowlisted response metadata without server-provided text',async()=>{
  const {auth}=fixture('missingEntryField','http');
  const status=await auth.status();
  expect(status.httpLogin).toEqual({
    stage:'entry',reason:'missing_form_fields',httpStatuses:{entry:[200,200]},missingFields:['S1'],
    response:{contentType:'other',bodyBytes:Buffer.byteLength(incompleteEntry)},attempt:'cold',error:'SSO_UNEXPECTED',
  });
  expect(JSON.stringify(status)).not.toMatch(/private|fixture|<form|app_id|https:/);
});

it('identifies blank and absent relay fields before sending the relay',async()=>{
  const {auth,fetcher}=fixture('missingRelayFields','http');
  expect((await auth.status()).httpLogin).toMatchObject({stage:'auth_post',reason:'missing_relay_fields',missingFields:['S2','CLTID']});
  expect(fetcher.mock.calls.map(([input])=>new URL(String(input)).pathname)).not.toContain('/passni/sso/spLoginData.php');
});

it('holds cookie path, domain, and expiry boundaries for all HTTP requests',async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(html('Home',{'set-cookie':'Test=private; Path=/private; Secure; HttpOnly'}))
    .mockResolvedValueOnce(html('Home')).mockResolvedValueOnce(html('Gone',{'set-cookie':'Test=x; Path=/private; Max-Age=0'}))
    .mockResolvedValueOnce(html('Home'));
  const transport=new FetchSession(fetcher);
  for(const path of ['/private','/private-other','/private/one','/private/two'])await transport.send(ORIGIN+path);
  expect(fetcher.mock.calls.map(([,init])=>new Headers(init?.headers).get('cookie'))).toEqual([null,null,'Test=private',null]);
  await expect(transport.send('https://outside.example/')).rejects.toMatchObject({code:'UNTRUSTED_AUTH_ORIGIN'});
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('falls back after renewal transport errors and pins Chromium after two consecutive fallbacks',async()=>{
  const {auth,session,fetcher}=fixture('ok','http',true);
  await auth.ensureAuthenticated();
  const browser=vi.spyOn(auth as unknown as {browserLogin:()=>Promise<void>},'browserLogin').mockImplementation(async()=>{
    session.sesskey='browser-fixture';
  });
  for(let i=1;i<=2;i++){
    fetcher.mockRejectedValueOnce(new Error('private-fetch-error'));
    await auth.ensureAuthenticated(session.generation);
    expect(auth.loginDiagnostics).toMatchObject({consecutiveHttpFallbacks:i,httpLogin:{
      attempt:'renewal',stage:'entry',reason:'network_error',error:'NETWORK_ERROR',
    }});
  }
  expect((await auth.status()).pinnedLoginMode).toBe('browser');
  const requests=fetcher.mock.calls.length;
  await auth.ensureAuthenticated(session.generation);
  expect(fetcher).toHaveBeenCalledTimes(requests);
  expect(browser).toHaveBeenCalledTimes(3);
});
