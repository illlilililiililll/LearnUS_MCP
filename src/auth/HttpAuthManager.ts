import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import { parseExpressionAt } from 'acorn';
import { load } from 'cheerio';
import type { Credentials } from './CredentialProvider.js';
import { FetchSession, redirectStatuses, SSO_ORIGIN, trustedUrl } from './FetchSession.js';
import { authenticatedHtml, extractSesskey } from '../parser/session.js';
import { ORIGIN } from '../normalize.js';
import { LearnUsError, type ErrorCode } from '../errors.js';

const entry = '/passni/sso/spLogin2.php';
const callback = '/passni/sso/spLoginData.php';
const authService = '/sso/PmSSOAuthService';
const requiredEntry = ['app_id','S1'] as const;
const requiredRelay = ['E3','E4','S2','CLTID'] as const;
const legacyPaths = new Set(['/SSOLegacy.do','/sso/SSOLegacy.do']);
const documentHeaders = {
  'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
  Accept:'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
  'Accept-Language':'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
};
const responseTypes = ['text/html','application/xhtml+xml','text/plain','application/json','text/xml','application/xml','application/octet-stream'] as const;
const rejected = /아이디.{0,30}비밀번호|비밀번호.{0,30}아이디|비밀번호.{0,20}(?:틀|일치하지|잘못|오류)|(?:없는|존재하지\s*않는)\s*아이디|(?:incorrect|wrong|invalid)\s*(?:password|username|credentials?)|account (?:is )?(?:locked|disabled)/i;
const verificationPrompt = /(?:보안문자|인증번호)\s*(?:를|을)?\s*(?:입력하|입력해|입력이\s*필요)|(?:2\s*차\s*인증|추가\s*(?:본인\s*)?인증)(?:이|가)?\s*필요|(?:captcha|(?:additional|two[- ]factor) (?:verification|authentication)|verification code|account mapping)\s+(?:is\s+)?required|(?:enter|complete|solve)\s+(?:the\s+|your\s+)?(?:captcha|verification code|one[- ]time (?:code|password))\b/i;
export const challengeControls = 'input[autocomplete~="one-time-code"],input[name="otp" i],input[id="otp" i],input[name="captcha" i],input[id="captcha" i],input[name="captcha_code" i],img[id="captcha" i],img[id="captchaImage" i],img[src*="/captcha/" i],img[src*="/captcha." i],iframe[src*="recaptcha/api2/bframe"]';
const hiddenMarkup = 'script,style,noscript,template,[hidden],[aria-hidden="true" i],.d-none,.hidden,input[type="hidden" i],input[disabled]';
const hiddenStyle = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i;

type HttpLoginStage='entry'|'sso_form'|'auth_post'|'relay'|'callback'|'learnus';
type HttpLoginReason='pending'|'authenticated'|'captcha_field'|'captcha_ui'|'challenge_message'|'account_rejected'|
  'account_mapping'|'same_form_repeated'|'missing_challenge'|'missing_key'|'encryption_failed'|'missing_form_fields'|'missing_relay_fields'|
  'invalid_form'|'unexpected_page'|'unexpected_callback'|'redirect_limit'|'host_blocked'|'http_error'|'network_error'|'parse_error';
type RequiredField=typeof requiredEntry[number]|typeof requiredRelay[number];
export interface HttpLoginDiagnostic {
  stage:HttpLoginStage;
  reason:HttpLoginReason;
  httpStatuses:Partial<Record<HttpLoginStage,number[]>>;
  missingFields?:RequiredField[];
  response?:{contentType?:typeof responseTypes[number]|'other';bodyBytes?:number};
}

function stageFor(url:URL,initialVisit:boolean):HttpLoginStage {
  if(url.origin===SSO_ORIGIN){
    if(url.pathname===authService)return 'auth_post';
    return legacyPaths.has(url.pathname)?'relay':'sso_form';
  }
  if(url.pathname===entry)return 'entry';
  if(url.pathname===callback)return 'relay';
  if(url.pathname.startsWith('/passni/'))return 'callback';
  return initialVisit?'entry':'learnus';
}

type StringExpression={type:string;value?:unknown;operator?:string;left?:StringExpression;right?:StringExpression};
function stringLiteral(node?:StringExpression):string|undefined {
  if(node?.type==='Literal'&&typeof node.value==='string')return node.value;
  if(node?.type==='BinaryExpression'&&node.operator==='+'){
    const left=stringLiteral(node.left),right=stringLiteral(node.right);
    if(left!==undefined&&right!==undefined)return left+right;
  }
}
function scriptValue(source:string,name:string) {
  const match=new RegExp(`\\b${name}\\s*=\\s*(?=['"])`).exec(source);
  if(match)try{return stringLiteral(parseExpressionAt(source,match.index+match[0].length,{ecmaVersion:'latest'}));}
  catch{/* A changed script is handled as missing SSO evidence. */}
}
function encodeHex(hex:string) {
  const normalized=hex.replace(/^0+(?=.)/,'');
  return Buffer.from(normalized.length%2?'0'+normalized:normalized,'hex').toString('base64url');
}
function encrypt(credentials:Credentials,challenge:string,modulus:string,exponent:string) {
  const payload=`{"userid": ${JSON.stringify(credentials.id)}, "userpw": ${JSON.stringify(credentials.password)}, "ssoChallenge": ${JSON.stringify(challenge)}}`;
  const key=createPublicKey({format:'jwk',key:{kty:'RSA',n:encodeHex(modulus),e:encodeHex(exponent)}});
  return publicEncrypt({key,padding:constants.RSA_PKCS1_PADDING},Buffer.from(payload)).toString('hex');
}
function referer(from:URL,to:URL) {
  return from.origin===to.origin?from.href:from.origin+'/';
}

export class HttpAuthManager {
  private readonly diagnostic:HttpLoginDiagnostic={stage:'entry',reason:'pending',httpStatuses:{}};
  get diagnostics(){return structuredClone(this.diagnostic);}
  constructor(private readonly session:FetchSession) {}

  private fail(code:ErrorCode,reason:HttpLoginReason):never {
    this.diagnostic.reason=reason;
    throw new LearnUsError(code);
  }
  private destination(value:string,base:URL):URL {
    return trustedUrl(value,base.href)??this.fail('UNTRUSTED_AUTH_ORIGIN','host_blocked');
  }
  private requireFields(fields:URLSearchParams,names:readonly RequiredField[],reason:'missing_form_fields'|'missing_relay_fields') {
    const missing=names.filter(name=>!fields.get(name));
    if(missing.length){
      this.diagnostic.missingFields=missing;
      this.fail('SSO_UNEXPECTED',reason);
    }
  }

  async login(credentials:Credentials) {
    const signal=AbortSignal.timeout(60000);
    let submitted=false;
    const read=async(initial:URL,from?:URL,fields?:URLSearchParams)=>{
      let url=initial;
      let previous=from;
      for(let hop=0;hop<=6;hop++){
        const stage=stageFor(url,from===undefined);
        this.diagnostic.stage=stage;
        delete this.diagnostic.response;
        const headers=new Headers(documentHeaders);
        if(previous)headers.set('referer',referer(previous,url));
        if(fields&&from){
          headers.set('origin',from.origin);
          headers.set('content-type','application/x-www-form-urlencoded');
        }
        const response=await this.session.send(url.href,{method:fields?'POST':'GET',headers,body:fields,signal})
          .catch(()=>this.fail('NETWORK_ERROR','network_error'));
        (this.diagnostic.httpStatuses[stage]??=[]).push(response.status);
        const mediaType=response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
        if(mediaType)this.diagnostic.response={contentType:responseTypes.find(type=>type===mediaType)??'other'};
        const location=response.headers.get('location');
        if(redirectStatuses.has(response.status)&&location){
          await response.body?.cancel();
          const next=this.destination(location,url);
          if([301,302,303].includes(response.status))fields=undefined;
          if(fields&&url.origin!==next.origin)this.fail('UNTRUSTED_AUTH_ORIGIN','host_blocked');
          previous=url;
          url=next;
          continue;
        }
        if(!response.ok){
          await response.body?.cancel();
          this.fail('NETWORK_ERROR','http_error');
        }
        try{
          const bytes=await response.arrayBuffer();
          this.diagnostic.response={...this.diagnostic.response,bodyBytes:bytes.byteLength};
          return {url,html:new TextDecoder().decode(bytes)};
        }
        catch{this.fail('NETWORK_ERROR','network_error');}
      }
      this.fail('SSO_UNEXPECTED','redirect_limit');
    };
    await read(new URL('/?lang=ko',ORIGIN));
    let page=await read(new URL(entry,ORIGIN),new URL('/',ORIGIN));
    for(let step=0;step<12;step++){
      const {url,html}=page;
      if(authenticatedHtml(html,url.href)){
        this.diagnostic.stage='learnus';
        this.diagnostic.reason='authenticated';
        return extractSesskey(html)!;
      }
      const $=load(html),scripts=$('script:not([src])').toArray().map(node=>$(node).text()).join('\n');
      const message=scriptValue(scripts,'returnMessage')??'';
      const transfer=$('form[name="frmSSO"],form#frmSSO').first();
      const login=$('form[name="ssoLoginForm"],form#ssoLoginForm').first();
      const form=transfer.length?transfer:login;
      const action=form.attr('action');
      const target=action?this.destination(action,url):undefined;
      const credentialForm=!!target&&target.origin===SSO_ORIGIN&&target.pathname===authService&&url.origin===SSO_ORIGIN&&!transfer.length;
      const fields=new URLSearchParams();
      if(form.length){
        const formId=form.attr('id');
        const namedOwner=formId?$('[id]').toArray().find(node=>$(node).attr('id')===formId):undefined;
        for(const input of $('input[name]:not(:disabled)').toArray()){
          const control=$(input),explicitOwner=control.attr('form');
          const belongsToForm=explicitOwner===undefined
            ?control.closest('form')[0]===form[0]
            :namedOwner===form[0]&&explicitOwner===formId;
          if(!belongsToForm)continue;
          const type=(control.attr('type')??'text').toLowerCase();
          if(['submit','button','reset','file','image'].includes(type)||(['checkbox','radio'].includes(type)&&!control.is('[checked]')))continue;
          const name=control.attr('name')!;
          fields.append(name,(name==='loginId'||name==='loginPasswd')?'':control.attr('value')??'');
        }
      }
      const relayTarget=submitted&&url.origin===SSO_ORIGIN&&
        (target?.origin===SSO_ORIGIN&&legacyPaths.has(target.pathname)||target?.origin===ORIGIN&&target.pathname===callback);
      const hasRelay=relayTarget&&requiredRelay.every(name=>fields.get(name));
      const body=$('body').clone();
      body.find(hiddenMarkup).remove();
      body.find('[style]').filter((_,node)=>hiddenStyle.test($(node).attr('style')??'')).remove();
      const bodyText=body.text().replace(/\s+/g,' ');
      const flags=fields.getAll('captcha_yn').map(value=>value.trim().toUpperCase());
      const mapping=['appSyncMapCnt','appMySSOMapCnt'].some(name=>scriptValue(scripts,name)==='0');
      if(body.find(challengeControls).length)this.fail('AUTH_CHALLENGE_REQUIRED','captcha_ui');
      // Login templates can mention verification in instructions. Use an alert, heading, or SSO message on the credential form.
      const prompt=credentialForm?body.find('[role="alert"],.alert-danger,.errorbox,h1,h2').text():bodyText;
      if((!hasRelay||mapping)&&(verificationPrompt.test(message)||verificationPrompt.test(prompt)))
        this.fail('AUTH_CHALLENGE_REQUIRED','challenge_message');
      if(!hasRelay){
        if(submitted&&(rejected.test(message)||rejected.test(prompt)))this.fail('AUTH_FAILED','account_rejected');
        if(submitted&&credentialForm)this.fail('SSO_UNEXPECTED','same_form_repeated');
        if(flags.some(flag=>flag&&flag!=='N')||!flags.includes('N')&&body.find('.g-recaptcha[data-sitekey],#g-recaptcha[data-sitekey]').length)
          this.fail('SSO_UNEXPECTED','captcha_field');
      }
      if(mapping)this.fail('SSO_UNEXPECTED','account_mapping');

      if(form.length){
        if(!target||(!credentialForm&&form.attr('method')?.toLowerCase()!=='post'))this.fail('SSO_UNEXPECTED','invalid_form');
        if(credentialForm){
          const challenge=scriptValue(scripts,'ssoChallenge');
          const key=scripts.match(/\brsa\.setPublic\(\s*['"]([0-9a-f]+)['"]\s*,\s*['"]([0-9a-f]+)['"]\s*\)/i);
          if(!challenge)this.fail('SSO_UNEXPECTED','missing_challenge');
          if(!key)this.fail('SSO_UNEXPECTED','missing_key');
          try{fields.set('E2',encrypt(credentials,challenge,key[1],key[2]));}
          catch{this.fail('SSO_UNEXPECTED','encryption_failed');}
          submitted=true;
        }else if(target.pathname===callback||legacyPaths.has(target.pathname)){
          if(!relayTarget)this.fail('SSO_UNEXPECTED','invalid_form');
          this.requireFields(fields,requiredRelay,'missing_relay_fields');
        }else if(!transfer.length||url.origin!==ORIGIN||target.origin!==SSO_ORIGIN||target.pathname!=='/sso/PmSSOService'){
          this.fail('SSO_UNEXPECTED','invalid_form');
        }else this.requireFields(fields,requiredEntry,'missing_form_fields');
        page=await read(target,url,fields);
        continue;
      }

      const redirects=[...new Set([...scripts.matchAll(/\b(?:parent\.|document\.)?location\.href\s*=\s*(['"])([^'"\n]+)\1(?!\s*\+)/g)].map(match=>match[2]))];
      let next=redirects.length===1?redirects[0]:undefined;
      if(url.origin===ORIGIN&&url.pathname===callback&&redirects.length>1){
        // LearnUs emits both branches of the popup/redirect callback in the same script.
        const loginType=scriptValue(scripts,'loginType'),errorCode=scriptValue(scripts,'errorCode');
        if(errorCode!==''||!['redirect','popup'].includes(loginType??''))this.fail('SSO_UNEXPECTED','unexpected_callback');
        const expected=loginType==='popup'?'/passni/sso/spLoginResponse.php':'/passni/spLoginProcess.php';
        next=redirects.find(path=>path===expected);
      }
      if(!next)this.fail('SSO_UNEXPECTED',this.diagnostic.stage==='relay'||this.diagnostic.stage==='callback'?'unexpected_callback':'unexpected_page');
      page=await read(this.destination(next,url),url);
    }
    this.fail('SSO_UNEXPECTED','redirect_limit');
  }
}
