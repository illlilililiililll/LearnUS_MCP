import type { Page } from 'playwright';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { CredentialProvider, Credentials } from './CredentialProvider.js';
import { SessionManager } from './SessionManager.js';
import { assertActiveSession, authenticatedHtml, extractSesskey } from '../parser/session.js';
import { ORIGIN } from '../parser/dashboard.js';
import { LearnUsError, safeCode, SubmissionError, type ErrorCode } from '../errors.js';
import { seoulTimestamp } from '../normalize.js';
import { SSO_ORIGIN, trustedUrl } from './FetchSession.js';
import { challengeControls, HttpAuthManager, type HttpLoginDiagnostic } from './HttpAuthManager.js';
export type LoginMode='auto'|'http'|'browser';
type LoginStage = 'starting' | 'sso_entry' | 'sso_login' | 'sso_result' | 'callback' | 'learnus' | 'other';
type LoginReason = 'pending' | 'authenticated' | 'challenge' | 'dialog' | 'sso_rejected' | 'submit_not_sent' | 'redirect_timeout' | 'login_page_timeout' | 'unexpected_origin' | 'browser_error' | 'unsupported_page' | 'http_error' | 'network_error';
type SsoResultPage = { loaded: boolean; relayForm: boolean; verificationMessage: boolean; rejectionMessage: boolean };
function loginStage(value: string): LoginStage {
  const url = new URL(value);
  if (url.origin === 'https://infra.yonsei.ac.kr') return url.pathname === '/sso/PmSSOService' ? 'sso_login' : url.pathname === '/sso/PmSSOAuthService' ? 'sso_result' : 'other';
  if (url.origin !== ORIGIN) return 'other';
  if (url.pathname === '/passni/sso/spLogin2.php') return 'sso_entry';
  return url.pathname.startsWith('/passni/') ? 'callback' : 'learnus';
}
export class PlaywrightAuthManager {
  private flight?: Promise<void>;
  private recovery?:{generation:number;result:Promise<void>};
  private readonly retryScope=new AsyncLocalStorage<{expiredGeneration?:number}>();
  private account?:string;
  private lastLoginAt:string|null=null;
  private lastLoginDurationMs:number|null=null;
  private lastLoginMode?:Exclude<LoginMode,'auto'>;
  private httpLogin?:HttpLoginDiagnostic&{attempt:'cold'|'renewal';error?:ErrorCode};
  private httpFallbacks=0;
  private browserPinned=false;
  get accountKey() { return this.account; }
  // Only enums, booleans and counts: never URLs, HTML, dialogs or exception text.
  private diagnostic = {stage:'starting' as LoginStage, reason:'pending' as LoginReason,
    clicked:false, ssoPostSent:false, ssoHasEncryptedField:false, callbackSeen:false, pageErrors:0, requestFailures:0, httpErrors:0, documentStatus:0,
    ssoResultPage:undefined as SsoResultPage | undefined};
  private get fallbackStatus(){return {consecutiveHttpFallbacks:this.httpFallbacks,...(this.browserPinned?{pinnedLoginMode:'browser' as const}:{})};}
  get loginDiagnostics() { return structuredClone({...this.diagnostic,...this.fallbackStatus,...(this.httpLogin?{httpLogin:this.httpLogin}:{})}); }
  constructor(private credentials: CredentialProvider, readonly session = new SessionManager(),
    private readonly autoReloginEnabled=()=>true,
    private readonly mode:()=>LoginMode=()=>process.env.LEARNUS_LOGIN_MODE==='browser'?'browser':process.env.LEARNUS_LOGIN_MODE==='http'?'http':'auto',
    private readonly allowBrowserFallback=true) {}
  async status() {
    const result=(authenticated:boolean,reason?:'AUTH_REQUIRED',error?:ErrorCode)=>({
      authenticated,lastLoginAt:this.lastLoginAt,loginMode:this.lastLoginMode??(this.browserPinned?'browser':this.mode()),
      lastLoginDurationMs:this.lastLoginDurationMs,autoReloginEnabled:this.autoReloginEnabled(),...(reason?{reason}:{}),
      ...this.fallbackStatus,...(error?{error}:{}),...(this.httpLogin?{httpLogin:structuredClone(this.httpLogin)}:{}),
    });
    try {
      if(this.flight){await this.flight;if(this.session.sesskey)return result(true);}
      if(!this.session.active&&!this.lastLoginAt){
        await this.ensureAuthenticated();
        return result(true);
      }
      const generation=this.session.generation;
      const key=this.session.active?await this.probe():undefined;
      if(key){
        if(generation===this.session.generation&&!this.flight)this.session.sesskey=key;
        return result(true);
      }
      await this.ensureAuthenticated(generation);
      return result(!!this.session.sesskey,this.session.sesskey?undefined:'AUTH_REQUIRED');
    }catch(error){
      const code=safeCode(error);
      if(['AUTH_REQUIRED','AUTH_FAILED','AUTH_CHALLENGE_REQUIRED','CREDENTIALS_MISSING'].includes(code))
        return result(false,'AUTH_REQUIRED');
      if(code==='SETUP_REQUIRED')throw error;
      if(this.httpLogin&&this.httpLogin.reason!=='authenticated')return result(false,'AUTH_REQUIRED',code);
      if(code==='UNTRUSTED_AUTH_ORIGIN'||code==='LEARNUS_LOCALE_UNVERIFIED')throw error;
      throw new LearnUsError('NETWORK_ERROR');
    }
  }
  private async probe(): Promise<string|undefined> {
    const {request}=await this.session.getDataContext();
    const response=await request.get(ORIGIN+'/my/',{timeout:30000});
    try {
      if(response.status()>=500)throw new LearnUsError('NETWORK_ERROR');
      const html=await response.text();
      assertActiveSession(response.status(),response.url(),html);
      if(response.ok()&&authenticatedHtml(html,response.url()))return extractSesskey(html);
    }catch(error){
      if(safeCode(error)==='SESSION_EXPIRED')return;
      throw error;
    }finally {await response.dispose();}
  }
  async ensureAuthenticated(expiredGeneration?: number): Promise<void> {
    if(expiredGeneration!==undefined){
      if(!this.autoReloginEnabled())throw new LearnUsError('AUTH_REQUIRED');
      if(this.recovery?.generation===expiredGeneration)return this.recovery.result;
      if(this.session.generation!==expiredGeneration){
        if(this.session.sesskey)return;
        throw new LearnUsError('AUTH_REQUIRED');
      }
    }
    if(this.flight){
      const generation=this.session.generation,renewing=!!this.account;
      await this.flight;
      // A probe may have completed while a request was already reporting expiry.
      if(expiredGeneration!==undefined&&this.session.generation===expiredGeneration)
        return this.ensureAuthenticated(expiredGeneration);
      const scope=this.retryScope.getStore();
      if(renewing&&scope&&generation!==this.session.generation)scope.expiredGeneration??=generation;
      return;
    }
    if(expiredGeneration===undefined&&this.session.active&&this.session.sesskey)return;
    let renewing=expiredGeneration!==undefined;
    const generation=this.session.generation;
    this.flight = (async () => {
      if(expiredGeneration===undefined&&this.session.active){
        renewing=!!this.account;
        const key=await this.probe();
        if(key){this.session.sesskey=key;return;}
      }
      renewing||=!!this.account;
      if(renewing&&!this.autoReloginEnabled())throw new LearnUsError('AUTH_REQUIRED');
      const scope=this.retryScope.getStore();
      if(renewing&&scope)scope.expiredGeneration??=generation;
      this.session.invalidate();
      const started=performance.now();
      try{await this.login(renewing);}
      finally{this.lastLoginDurationMs=Math.round(performance.now()-started);}
      this.lastLoginAt=seoulTimestamp(Date.now());
      this.session.generation++;
    })().catch((error: unknown) => {
      this.session.invalidate();
      if(renewing){this.session.generation++;throw new LearnUsError('AUTH_REQUIRED');}
      throw error instanceof LearnUsError ? error : new LearnUsError(safeCode(error));
    })
      .finally(() => { this.flight = undefined; });
    if(expiredGeneration!==undefined)this.recovery={generation:expiredGeneration,result:this.flight};
    return this.flight;
  }
  async withSessionRetry<T>(request:()=>Promise<T>):Promise<T> {
    const scope=this.retryScope.getStore();
    if(!scope)return this.retryScope.run({},()=>this.withSessionRetry(request));
    const generation=this.session.generation;
    try{return await request();}catch(error){
      if(safeCode(error)!=='SESSION_EXPIRED')throw error;
      if(!this.autoReloginEnabled())throw this.authRequired(error,generation);
      if(scope.expiredGeneration!==undefined&&scope.expiredGeneration!==generation)
        throw this.authRequired(error,generation);
      scope.expiredGeneration=generation;
      try{await this.ensureAuthenticated(generation);}catch{throw this.authRequired(error);}
      const restored=this.session.generation;
      try{return await request();}catch(retryError){
        if(safeCode(retryError)!=='SESSION_EXPIRED')throw retryError;
        throw this.authRequired(retryError,restored);
      }
    }
  }
  private authRequired(error:unknown,generation?:number) {
    if(generation===this.session.generation)this.session.invalidate();
    return error instanceof SubmissionError?new SubmissionError('AUTH_REQUIRED',error.draftStatus,error.cmid):new LearnUsError('AUTH_REQUIRED');
  }
  private async challenge(page: Page) {
    // A recaptcha script alone is not a challenge. Only visible interactive UI counts.
    return await page.locator(`:is(${challengeControls},iframe[src*="recaptcha/api2/anchor"]):visible:not(input[type="hidden" i]):not(input[disabled])`).count() > 0;
  }
  private async login(renewing:boolean) {
    this.diagnostic = {stage:'starting', reason:'pending', clicked:false, ssoPostSent:false, ssoHasEncryptedField:false,
      callbackSeen:false, pageErrors:0, requestFailures:0, httpErrors:0, documentStatus:0, ssoResultPage:undefined};
    const credentials = await this.credentials.getCredentials();
    const account=createHash('sha256').update(credentials.id).digest('hex');
    const sameAccount=this.account===account,mode=this.mode();
    let fallback=false;
    if(mode!=='browser'&&!this.browserPinned){
      // A fresh jar avoids both a stale Moodle cookie and Yonsei's existing-SSO relay variant.
      const next=this.session.newDataSession();
      const http=new HttpAuthManager(next);
      let failure:ErrorCode|undefined;
      this.lastLoginMode='http';
      try{
        await http.login(credentials);
        const sesskey=await next.pinKorean();
        this.session.useDataSession(next);
        this.session.sesskey=sesskey;
        this.account=account;
        this.httpFallbacks=0;
        this.diagnostic.stage='learnus';
        this.diagnostic.reason='authenticated';
        return;
      }catch(error){
        const code=error instanceof LearnUsError?error.code:'PARSE_ERROR';
        failure=code;
        this.diagnostic.reason=code==='AUTH_CHALLENGE_REQUIRED'?'challenge':code==='AUTH_FAILED'?'sso_rejected':
          code==='UNTRUSTED_AUTH_ORIGIN'?'unexpected_origin':code==='SSO_UNEXPECTED'?'unsupported_page':'network_error';
        if(code==='AUTH_FAILED'||code==='AUTH_CHALLENGE_REQUIRED'){
          this.httpFallbacks=0;
          throw error;
        }
        if(!this.allowBrowserFallback)throw error;
        fallback=true;
        this.browserPinned=++this.httpFallbacks>=2;
      }finally{
        const diagnostic=http.diagnostics;
        this.httpLogin={...diagnostic,reason:diagnostic.reason==='pending'&&failure==='PARSE_ERROR'?'parse_error':diagnostic.reason,
          attempt:renewing?'renewal':'cold',...(failure?{error:failure}:{})};
      }
    }
    this.lastLoginMode='browser';
    await this.browserLogin(credentials,account,sameAccount&&!fallback);
  }
  private async browserLogin(credentials:Credentials,account:string,sameAccount:boolean) {
    const context=await this.session.getContext();
    await this.session.prepareBrowserLogin(context,sameAccount);
    const page = await context.newPage();
    let dialogChallenge = false;
    let dialogSeen = false;
    page.on('pageerror', () => { this.diagnostic.pageErrors++; });
    page.on('requestfailed', () => { this.diagnostic.requestFailures++; });
    page.on('response', response => {
      if (response.status() >= 400) this.diagnostic.httpErrors++;
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        this.diagnostic.documentStatus = response.status();
        this.diagnostic.stage = loginStage(response.url());
      }
    });
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === 'https://infra.yonsei.ac.kr' && url.pathname === '/sso/PmSSOAuthService' && request.method() === 'POST') {
        this.diagnostic.ssoPostSent = true;
        this.diagnostic.ssoHasEncryptedField = !!new URLSearchParams(request.postData() ?? '').get('E2');
      }
      if (url.origin === ORIGIN && url.pathname === '/passni/sso/spLoginData.php') this.diagnostic.callbackSeen = true;
    });
    page.on('dialog', async dialog => {
      dialogSeen = true;
      dialogChallenge ||= /captcha|인증번호|추가 인증|자동.?입력|보안.?문자|multi.factor|one.time/i.test(dialog.message());
      await dialog.dismiss().catch(() => undefined);
    });
    const checkHttp = () => {
      if (this.diagnostic.documentStatus >= 400) {
        this.diagnostic.reason = 'http_error';
        throw new LearnUsError('NETWORK_ERROR');
      }
    };
    try {
      const cdp=await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setBypassServiceWorker',{bypass:true});
      // Request interception covers each redirect hop. Load the captured static dependency without browser headers.
      const jquery='https://code.jquery.com/jquery-1.12.1.min.js';
      const intercept=async({requestId,request,resourceType}:{requestId:string;request:{url:string;method:string};resourceType?:string})=>{
        if(trustedUrl(request.url))return cdp.send('Fetch.continueRequest',{requestId});
        if(request.url===jquery&&request.method==='GET'&&resourceType==='Script'){
          try{
            const asset=await fetch(jquery,{redirect:'error',signal:AbortSignal.timeout(5000)});
            if(asset.ok)return cdp.send('Fetch.fulfillRequest',{requestId,responseCode:200,
              responseHeaders:[{name:'content-type',value:'application/javascript'}],
              body:Buffer.from(await asset.arrayBuffer()).toString('base64')});
            await asset.body?.cancel();
          }catch{/* A missing optional asset follows the blocked-resource path. */}
        }
        if(resourceType==='Document')this.diagnostic.reason='unexpected_origin';
        return cdp.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
      };
      cdp.on('Fetch.requestPaused',event=>{void intercept(event).catch(()=>undefined);});
      await cdp.send('Fetch.enable');
      // Start on LearnUs so the browser can establish its session before entering SSO.
      await page.goto(`${ORIGIN}/?lang=ko`, {waitUntil:'domcontentloaded', timeout:30000});
      checkHttp();
      await page.goto(`${ORIGIN}/passni/sso/spLogin2.php`, {
        referer: `${ORIGIN}/`, waitUntil:'domcontentloaded', timeout:45000,
      });
      const deadline = Date.now() + 60000;
      let submitted = false;
      while (Date.now() < deadline) {
        this.diagnostic.stage = loginStage(page.url());
        if (dialogChallenge || await this.challenge(page)) {
          this.diagnostic.reason = 'challenge';
          throw new LearnUsError('AUTH_CHALLENGE_REQUIRED');
        }
        checkHttp();
        if (dialogSeen) { this.diagnostic.reason = 'dialog'; throw new LearnUsError('AUTH_FAILED'); }
        if (this.diagnostic.stage === 'sso_result' && this.diagnostic.ssoPostSent && !this.diagnostic.callbackSeen) {
          const result = await page.evaluate(callbackUrl => {
            const message = document.body?.innerText ?? '';
            return {
              loaded: document.readyState === 'complete',
              relayForm: Array.from(document.forms).some(form => form.method === 'post' && form.action === callbackUrl &&
                !!form.querySelector('input[name="S2"]')),
              verificationMessage: /2\s*차\s*인증|추가\s*(?:본인\s*)?인증|인증번호|보안문자|two[- ]factor|verification code/i.test(message),
              rejectionMessage: /로그인\s*실패|일치하지\s*않|invalid (?:credentials|username|password)|authentication failed/i.test(message),
            };
          }, `${ORIGIN}/passni/sso/spLoginData.php`).catch(() => undefined);
          this.diagnostic.ssoResultPage = result ?? this.diagnostic.ssoResultPage;
          if(result?.verificationMessage&&!result.relayForm){
            this.diagnostic.reason='challenge';
            throw new LearnUsError('AUTH_CHALLENGE_REQUIRED');
          }
          if (result?.loaded && result.rejectionMessage && !result.relayForm && !result.verificationMessage &&
              !this.diagnostic.callbackSeen && loginStage(page.url()) === 'sso_result') {
            this.diagnostic.reason = 'sso_rejected';
            throw new LearnUsError('AUTH_FAILED');
          }
        }
        const html = await page.content().catch(() => '');
        if (authenticatedHtml(html, page.url())) {
          const key=extractSesskey(html);
          if(key){
            const next=this.session.newDataSession(await context.cookies());
            this.session.sesskey=await next.pinKorean();
            this.session.useDataSession(next);
            this.account=account;
            this.diagnostic.reason='authenticated';
            return;
          }
        }
        if (!submitted && await page.locator('#loginId').isVisible()) {
          // Never enter credentials on an unexpected host.
          if (new URL(page.url()).origin !== 'https://infra.yonsei.ac.kr') {
            this.diagnostic.reason = 'unexpected_origin'; throw new LearnUsError('AUTH_FAILED');
          }
          const action=await page.locator('#loginId').evaluate((input:HTMLInputElement)=>input.form?.action).catch(()=>undefined);
          if(!action||!URL.canParse(action)||new URL(action).origin!==SSO_ORIGIN||new URL(action).pathname!=='/sso/PmSSOAuthService'){
            this.diagnostic.reason='unexpected_origin';
            throw new LearnUsError('UNTRUSTED_AUTH_ORIGIN');
          }
          // The captured SSO page initializes in body.onload, after DOMContentLoaded.
          const ready = await page.evaluate(() => document.readyState === 'complete').catch(() => false);
          if (!ready) { await page.waitForTimeout(250); continue; }
          await page.locator('#loginId').fill(credentials.id);
          await page.locator('#loginPasswd').fill(credentials.password);
          await page.locator('#loginBtn').click();
          submitted = true;
          this.diagnostic.clicked = true;
        }
        await page.waitForTimeout(250);
      }
      this.diagnostic.reason = !submitted ? 'login_page_timeout' : !this.diagnostic.ssoPostSent ? 'submit_not_sent' : 'redirect_timeout';
      throw new LearnUsError('AUTH_FAILED');
    } catch (error) {
      if (error instanceof LearnUsError) throw error;
      if(this.diagnostic.reason==='unexpected_origin')throw new LearnUsError('UNTRUSTED_AUTH_ORIGIN');
      if (error instanceof Error && /^page\.goto: net::ERR_(?!ABORTED\b)[A-Z0-9_]+\b/.test(error.message)) {
        this.diagnostic.reason = 'network_error';
        throw new LearnUsError('NETWORK_ERROR');
      }
      this.diagnostic.reason = 'browser_error';
      throw new LearnUsError('AUTH_FAILED');
    } finally { await page.close().catch(() => undefined); }
  }
  async clearSession() {
    await this.flight?.catch(()=>undefined);
    await this.session.close();
    this.session.generation++;
    this.account=undefined;
    this.lastLoginAt=null;
    this.lastLoginDurationMs=null;
    this.lastLoginMode=undefined;
    this.httpLogin=undefined;
    this.recovery=undefined;
  }
  async close() { await this.flight?.catch(() => undefined); await this.session.close(); }
}
