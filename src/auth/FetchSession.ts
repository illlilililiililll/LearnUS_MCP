import type { APIRequestContext, APIResponse, BrowserContext } from 'playwright';
import { LearnUsError } from '../errors.js';
import { ORIGIN } from '../normalize.js';
import { assertActiveSession, authenticatedHtml, extractSesskey, isLoginUrl, responseLanguage } from '../parser/session.js';

export const SSO_ORIGIN = 'https://infra.yonsei.ac.kr';
export const redirectStatuses = new Set([301,302,303,307,308]);
export type SessionCookie = Awaited<ReturnType<BrowserContext['cookies']>>[number];
type RequestOptions = NonNullable<Parameters<APIRequestContext['post']>[1]>;
type DataResponse = Pick<APIResponse,'ok'|'status'|'url'|'text'|'dispose'>&{headers?:APIResponse['headers']};
export interface DataContext {
  request: {
    get(url:string,options?:RequestOptions):Promise<DataResponse>;
    post(url:string,options?:RequestOptions):Promise<DataResponse>;
  };
}

export function trustedUrl(value:string,base?:string) {
  if(!URL.canParse(value,base))return;
  const url=new URL(value,base);
  if(!url.username&&!url.password&&(url.origin===ORIGIN||url.origin===SSO_ORIGIN))return url;
}

function cookieDomainAllowed(host:string,domain:string) {
  const parent=host==='ys.learnus.org'?'learnus.org':'yonsei.ac.kr';
  return domain===host||domain===parent;
}

export class FetchSession implements DataContext {
  private readonly jar=new Map<string,SessionCookie>();
  private locale?:Promise<string>;
  private koreanKey?:string;
  private localeRevision=0;

  constructor(private readonly fetcher:typeof fetch=fetch,cookies:SessionCookie[]=[]){
    for(const cookie of cookies){
      if(['ys.learnus.org','infra.yonsei.ac.kr'].some(host=>cookieDomainAllowed(host,cookie.domain.replace(/^\./,''))))
        this.save(cookie);
    }
  }

  private save(cookie:SessionCookie) {
    const key=JSON.stringify([cookie.name,cookie.domain.replace(/^\./,''),cookie.path]);
    if(cookie.expires!==-1&&cookie.expires<=Date.now()/1000)this.jar.delete(key);
    else this.jar.set(key,cookie);
  }

  cookies():SessionCookie[] {
    return [...this.jar.values()].filter(cookie=>cookie.expires===-1||cookie.expires>Date.now()/1000);
  }

  private acceptCookie(header:string,url:URL) {
    const [pair,...attributes]=header.split(';'), equals=pair.indexOf('=');
    if(equals<1)return;
    const name=pair.slice(0,equals).trim(),value=pair.slice(equals+1).trim();
    if(!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)||/[^\x21-\x7e]|[,;\\]/.test(value))return;
    const attrs=new Map(attributes.map(attribute=>{
      const [key,...parts]=attribute.trim().split('=');
      return [key.toLowerCase(),parts.join('=')];
    }));
    const suppliedDomain=attrs.get('domain')?.replace(/^\./,'').toLowerCase();
    if(attrs.has('domain')&&(!suppliedDomain||!cookieDomainAllowed(url.hostname,suppliedDomain)))return;
    const pathAttribute=attrs.get('path');
    const path=pathAttribute?.startsWith('/')?pathAttribute:url.pathname.slice(0,url.pathname.lastIndexOf('/'))||'/';
    const secure=attrs.has('secure');
    if((name.startsWith('__Secure-')&&!secure)||(name.startsWith('__Host-')&&(!secure||suppliedDomain||pathAttribute!=='/')))return;
    const expiresAt=Date.parse(attrs.get('expires')??'');
    const maxAge=attrs.get('max-age')??'';
    const expires=/^-?\d+$/.test(maxAge)?Math.max(0,Date.now()/1000+Number(maxAge)):Number.isFinite(expiresAt)?Math.max(0,expiresAt/1000):-1;
    const sameSite=attrs.get('samesite')?.toLowerCase();
    this.save({name,value,domain:suppliedDomain?'.'+suppliedDomain:url.hostname,path,expires,secure,httpOnly:attrs.has('httponly'),
      sameSite:sameSite==='none'?'None':sameSite==='strict'?'Strict':'Lax'});
  }

  async send(value:string,init:RequestInit={},timeout=30000) {
    const url=trustedUrl(value);
    if(!url)throw new LearnUsError('UNTRUSTED_AUTH_ORIGIN');
    const headers=new Headers(init.headers);
    headers.delete('cookie');
    if(!headers.has('accept-language'))headers.set('accept-language','ko-KR,ko;q=0.9');
    const cookies=this.cookies().filter(cookie=>{
      const domain=cookie.domain.replace(/^\./,'');
      return (url.hostname===domain||(cookie.domain.startsWith('.')&&url.hostname.endsWith('.'+domain)))&&
        (url.pathname===cookie.path||url.pathname.startsWith(cookie.path.endsWith('/')?cookie.path:cookie.path+'/'));
    }).sort((a,b)=>b.path.length-a.path.length);
    if(cookies.length)headers.set('cookie',cookies.map(cookie=>cookie.name+'='+cookie.value).join('; '));
    let response:Response;
    try{response=await this.fetcher(url,{...init,headers,redirect:'manual',signal:init.signal??AbortSignal.timeout(timeout)});}
    catch{throw new LearnUsError('NETWORK_ERROR');}
    for(const cookie of response.headers.getSetCookie())this.acceptCookie(cookie,url);
    return response;
  }

  private async data(value:string,method:'GET'|'POST',options:RequestOptions={}):Promise<DataResponse> {
    let url=trustedUrl(value);
    if(!url||url.origin!==ORIGIN)throw new LearnUsError('ENDPOINT_UNAVAILABLE');
    let body:string|URLSearchParams|undefined;
    if(options.form)body=new URLSearchParams(Object.entries(options.form).map(([name,item])=>[name,String(item)]));
    else if(options.data!==undefined)body=typeof options.data==='string'?options.data:JSON.stringify(options.data);
    const signal=AbortSignal.timeout(options.timeout??30000);
    for(let hops=0;hops<=5;hops++){
      const response=await this.send(url.href,{method,headers:options.headers,body,signal});
      const location=response.headers.get('location');
      if(redirectStatuses.has(response.status)&&location){
        await response.body?.cancel();
        const next=trustedUrl(location,url.href);
        if(next&&isLoginUrl(next.href))return {url:()=>next.href,status:()=>response.status,ok:()=>false,text:async()=>'',dispose:async()=>{}};
        if(!next||next.origin!==ORIGIN)throw new LearnUsError('ENDPOINT_UNAVAILABLE');
        if(response.status===303||([301,302].includes(response.status)&&method==='POST')){method='GET';body=undefined;}
        url=next;
        continue;
      }
      const finalUrl=url.href;
      let text:Promise<string>|undefined;
      return {url:()=>finalUrl,status:()=>response.status,ok:()=>response.ok,
        headers:()=>Object.fromEntries(response.headers),
        text:()=>text??=response.text().catch(()=>{throw new LearnUsError('NETWORK_ERROR');}),
        dispose:async()=>{if(!response.bodyUsed)await response.body?.cancel();}};
    }
    throw new LearnUsError('ENDPOINT_UNAVAILABLE');
  }

  pinKorean():Promise<string> {
    return this.locale??=(async()=>{
      const probe=async(path:string)=>{
        const response=await this.data(ORIGIN+path,'GET');
        try{
          const html=await response.text();
          assertActiveSession(response.status(),response.url(),html);
          if(response.status()>=500||response.status()===429)throw new LearnUsError('NETWORK_ERROR');
          if(response.ok()&&authenticatedHtml(html,response.url())&&responseLanguage(html,response.headers?.()['content-language'])==='ko')
            return extractSesskey(html);
        }finally{await response.dispose();}
      };
      for(const path of ['/my/','/']){
        await probe(path+'?lang=ko');
        const key=await probe(path);
        if(key){
          this.koreanKey=key;
          this.localeRevision++;
          return key;
        }
      }
      throw new LearnUsError('LEARNUS_LOCALE_UNVERIFIED');
    })().finally(()=>{this.locale=undefined;});
  }

  private async localizedData(value:string,method:'GET'|'POST',options?:RequestOptions):Promise<DataResponse> {
    await this.locale;
    const key=this.koreanKey;
    if(!key)return this.data(value,method,options);
    const revision=this.localeRevision;
    const url=trustedUrl(value);
    if(!url||url.origin!==ORIGIN)throw new LearnUsError('ENDPOINT_UNAVAILABLE');
    if(url.searchParams.has('lang'))url.searchParams.set('lang','ko');
    const read=()=>this.data(url.href,method,options);
    const inKorean=async(response:DataResponse)=>{
      if(!response.ok())return true;
      const headers=response.headers?.(),type=headers?.['content-type']??'';
      const html=/\b(?:html|text\/plain)\b/i.test(type)?await response.text():'';
      const language=responseLanguage(html,headers?.['content-language']);
      return !language||language==='ko';
    };
    const response=await read();
    if(await inKorean(response))return response;
    await response.dispose();
    const restored=revision===this.localeRevision?await this.pinKorean():await(this.locale??this.koreanKey);
    if(restored!==key)throw new LearnUsError('SESSION_EXPIRED');
    const retry=await read();
    if(await inKorean(retry))return retry;
    await retry.dispose();
    throw new LearnUsError('LEARNUS_LOCALE_UNVERIFIED');
  }

  readonly request={
    get:(url:string,options?:RequestOptions)=>this.localizedData(url,'GET',options),
    post:(url:string,options?:RequestOptions)=>this.localizedData(url,'POST',options),
  };
}
