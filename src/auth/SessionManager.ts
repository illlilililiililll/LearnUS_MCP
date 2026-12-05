import { chromium, type Browser, type BrowserContext } from 'playwright';
import { learnUsLocale, ORIGIN } from '../normalize.js';
import { FetchSession, type SessionCookie } from './FetchSession.js';
export type PlaybackMode='headless'|'visible';
export class SessionManager {
  private browser?: Browser;
  private context?: BrowserContext;
  private opening?: Promise<BrowserContext>;
  private data:FetchSession;
  private browserSession?:FetchSession;
  private authenticated=false;
  private playbackBrowser?:Browser;
  private playbackContext?:BrowserContext;
  private playbackGeneration?:number;
  private playbackMode?:PlaybackMode;
  private playbackOpening?:Promise<BrowserContext>;
  sesskey?: string;
  generation = 0;
  constructor(private readonly executablePath=():string|null=>null,private readonly fetcher:typeof fetch=fetch) {
    this.data=this.newDataSession();
  }
  private browserPath() {
    const executablePath=this.executablePath();
    return executablePath?{executablePath}:{};
  }
  get active() { return this.authenticated; }
  async getDataContext() {return this.data;}
  newDataSession(cookies:SessionCookie[]=[]){return new FetchSession(this.fetcher,cookies);}
  useDataSession(data:FetchSession,browserSynced=false) {
    this.data=data;
    this.authenticated=true;
    if(browserSynced)this.browserSession=data;
  }
  private browserCookies(cookies:SessionCookie[]) {
    return cookies.flatMap(cookie=>{
      const domain=cookie.domain.replace(/^\./,'');
      const host=domain==='learnus.org'||domain==='ys.learnus.org'?'ys.learnus.org':'infra.yonsei.ac.kr';
      if(cookies.some(other=>other!==cookie&&other.domain===host&&other.path===cookie.path&&other.name===cookie.name))return [];
      return [{...cookie,domain:host,secure:true}];
    });
  }
  async prepareBrowserLogin(context:BrowserContext,keepCookies:boolean) {
    await context.clearCookies();
    if(keepCookies)await context.addCookies(this.browserCookies(this.data.cookies()));
    this.browserSession=undefined;
  }
  async getContext(): Promise<BrowserContext> {
    if (this.context&&this.browserSession===this.data) return this.context;
    if (!this.opening) this.opening = (async () => {
      const data=this.data,cookies=this.browserCookies(data.cookies());
      if(!this.context){
        this.browser = await chromium.launch({headless:true,...this.browserPath()});
        this.context = await this.browser.newContext({...learnUsLocale,serviceWorkers:'block',storageState:{cookies,origins:[]}});
      }else{
        await this.context.clearCookies();
        await this.context.addCookies(cookies);
      }
      this.browserSession=data;
      return this.context;
    })().finally(() => {this.opening = undefined;});
    return this.opening;
  }
  async openPlaybackContext(mode:PlaybackMode='headless'):Promise<BrowserContext> {
    if(this.playbackOpening){
      await this.playbackOpening;
      return this.openPlaybackContext(mode);
    }
    if(this.playbackContext&&this.playbackBrowser?.isConnected()&&this.playbackGeneration===this.generation&&this.playbackMode===mode)
      return this.playbackContext;
    this.playbackOpening=(async()=>{
      await this.playbackContext?.close().catch(()=>undefined);
      const cookies=this.browserCookies(this.data.cookies()).filter(cookie=>cookie.domain===new URL(ORIGIN).hostname);
      const generation=this.generation;
      if(this.playbackMode!==mode){
        await this.playbackBrowser?.close().catch(()=>undefined);
        this.playbackBrowser=undefined;
      }
      const browser=this.playbackBrowser?.isConnected()?this.playbackBrowser:await chromium.launch({
        headless:mode==='headless',timeout:15000,...this.browserPath(),
        ...(mode==='headless'?{args:['--autoplay-policy=no-user-gesture-required']}:{}),
      });
      this.playbackBrowser=browser;
      this.playbackMode=mode;
      try {
        const context=await browser.newContext({...learnUsLocale,storageState:{cookies,origins:[]}});
        this.playbackContext=context;
        this.playbackGeneration=generation;
        context.once('close',()=>{
          if(this.playbackContext===context)this.playbackContext=undefined;
        });
        return context;
      }catch(error){
        if(!browser.isConnected())this.playbackBrowser=undefined;
        throw error;
      }
    })().finally(()=>{this.playbackOpening=undefined;});
    return this.playbackOpening;
  }
  invalidate() { this.sesskey = undefined; }
  async close() {
    await this.opening?.catch(() => undefined);
    await this.playbackOpening?.catch(()=>undefined);
    await Promise.all([this.browser?.close(),this.playbackBrowser?.close()]);
    this.playbackBrowser=undefined;
    this.playbackContext=undefined;
    this.playbackGeneration=undefined;
    this.playbackMode=undefined;
    this.browser = undefined; this.context = undefined; this.invalidate();
    this.authenticated=false;
    this.browserSession=undefined;
    this.data=this.newDataSession();
  }
}
