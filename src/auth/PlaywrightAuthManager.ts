import type { Page } from 'playwright';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { CredentialProvider } from './CredentialProvider.js';
import { SessionManager } from './SessionManager.js';
import { assertActiveSession, authenticatedHtml, extractSesskey } from '../parser/session.js';
import { ORIGIN } from '../parser/dashboard.js';
import { LearnUsError, safeCode, SubmissionError } from '../errors.js';
import { seoulTimestamp } from '../normalize.js';
type LoginStage = 'starting' | 'sso_entry' | 'sso_login' | 'sso_result' | 'callback' | 'learnus' | 'other';
type LoginReason = 'pending' | 'authenticated' | 'challenge' | 'dialog' | 'sso_rejected' | 'submit_not_sent' | 'redirect_timeout' | 'login_page_timeout' | 'unexpected_origin' | 'browser_error' | 'http_error' | 'network_error';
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
  get accountKey() { return this.account; }
  // Only enums, booleans and counts: never URLs, HTML, dialogs or exception text.
  private diagnostic = {stage:'starting' as LoginStage, reason:'pending' as LoginReason,
    clicked:false, ssoPostSent:false, ssoHasEncryptedField:false, callbackSeen:false, pageErrors:0, requestFailures:0, httpErrors:0, documentStatus:0,
    ssoResultPage:undefined as SsoResultPage | undefined};
  get loginDiagnostics() { return {...this.diagnostic}; }
  constructor(private credentials: CredentialProvider, readonly session = new SessionManager(),
    private readonly autoReloginEnabled=()=>true) {}
  async status() {
    const result=(authenticated:boolean,reason?:'AUTH_REQUIRED')=>({
      authenticated,lastLoginAt:this.lastLoginAt,autoReloginEnabled:this.autoReloginEnabled(),...(reason?{reason}:{}),
    });
    try {
      if(this.flight)await this.flight;
      if(!this.session.active&&!this.lastLoginAt){
        await this.ensureAuthenticated();
        return result(true);
      }
      const generation=this.session.generation;
      const key=this.session.active?await this.probe(true):undefined;
      if(key){
        if(generation===this.session.generation&&!this.flight)this.session.sesskey=key;
        return result(true);
      }
      await this.ensureAuthenticated(generation);
      const restored=await this.probe(true);
      if(restored)return result(true);
      this.session.invalidate();
      return result(false,'AUTH_REQUIRED');
    }catch(error){
      if(['AUTH_REQUIRED','AUTH_FAILED','AUTH_CHALLENGE_REQUIRED','CREDENTIALS_MISSING'].includes(safeCode(error)))
        return result(false,'AUTH_REQUIRED');
      if(safeCode(error)==='SETUP_REQUIRED')throw error;
      throw new LearnUsError('NETWORK_ERROR');
    }
  }
  private async probe(checkDashboard=false): Promise<string|undefined> {
    const context = await this.session.getContext();
    for(const path of checkDashboard?['/?lang=ko','/my/?lang=ko']:['/?lang=ko']){
      const response=await context.request.get(ORIGIN+path,{timeout:30000});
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
      await this.login();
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
    return await page.locator('iframe[src*="recaptcha/api2/bframe"]:visible, .g-recaptcha:visible, #g-recaptcha:visible, input[autocomplete="one-time-code"]:visible, input[name="otp"]:visible, input[name="captcha"]:visible, #captcha:visible').count() > 0;
  }
  private async login() {
    this.diagnostic = {stage:'starting', reason:'pending', clicked:false, ssoPostSent:false, ssoHasEncryptedField:false,
      callbackSeen:false, pageErrors:0, requestFailures:0, httpErrors:0, documentStatus:0, ssoResultPage:undefined};
    const credentials = await this.credentials.getCredentials();
    const account=createHash('sha256').update(credentials.id).digest('hex');
    const context=await this.session.getContext();
    if(this.account&&this.account!==account)await context.clearCookies();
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
          if (result?.loaded && result.rejectionMessage && !result.relayForm && !result.verificationMessage &&
              !this.diagnostic.callbackSeen && loginStage(page.url()) === 'sso_result') {
            this.diagnostic.reason = 'sso_rejected';
            throw new LearnUsError('AUTH_FAILED');
          }
        }
        const html = await page.content().catch(() => '');
        if (authenticatedHtml(html, page.url())) {
          const key=await this.probe();
          if(key){this.session.sesskey=key;this.account=account;this.diagnostic.reason='authenticated';return;}
        }
        if (!submitted && await page.locator('#loginId').isVisible()) {
          // Never enter credentials on an unexpected host.
          if (new URL(page.url()).origin !== 'https://infra.yonsei.ac.kr') {
            this.diagnostic.reason = 'unexpected_origin'; throw new LearnUsError('AUTH_FAILED');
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
    this.recovery=undefined;
  }
  async close() { await this.flight?.catch(() => undefined); await this.session.close(); }
}
