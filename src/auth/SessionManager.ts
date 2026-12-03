import { chromium, type Browser, type BrowserContext } from 'playwright';
import { learnUsLocale, ORIGIN } from '../normalize.js';
export type PlaybackMode='headless'|'visible';
export class SessionManager {
  private browser?: Browser;
  private context?: BrowserContext;
  private opening?: Promise<BrowserContext>;
  private playbackBrowser?:Browser;
  private playbackContext?:BrowserContext;
  private playbackGeneration?:number;
  private playbackMode?:PlaybackMode;
  private playbackOpening?:Promise<BrowserContext>;
  sesskey?: string;
  generation = 0;
  constructor(private readonly executablePath=():string|null=>null) {}
  private browserPath() {
    const executablePath=this.executablePath();
    return executablePath?{executablePath}:{};
  }
  get active() { return !!this.context; }
  async getContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (!this.opening) this.opening = (async () => {
      this.browser = await chromium.launch({headless:true,...this.browserPath()});
      this.context = await this.browser.newContext(learnUsLocale);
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
      const source=await this.getContext();
      const cookies=await source.cookies([ORIGIN,ORIGIN+'/mod/vod/view.php',ORIGIN+'/mod/vod/player.php']);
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
  }
}
