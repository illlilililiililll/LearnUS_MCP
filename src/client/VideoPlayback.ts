import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, Frame, Page, Request, Response } from 'playwright';
import type { PlaybackMode, SessionManager } from '../auth/SessionManager.js';
import { LearnUsError, rethrowAuthError } from '../errors.js';
import { ORIGIN, learnUsUrl } from '../normalize.js';
import { assertActiveSession, isLoginUrl } from '../parser/session.js';

type VideoState='waiting_for_user'|'playing'|'buffering'|'paused'|'finalizing'|'ended'|'window_closed'|'stopped'|'failed';
type PlaybackFailure='session_cookies_missing'|'player_not_detected'|'autoplay_blocked'|'no_media_requests'|
  'playback_not_started'|'media_error'|'player_closed'|'playback_stalled'|'playback_browser_unavailable'|'player_page_unavailable';
type PlaybackDiagnostics={sessionCookiesPresent?:boolean;playerDetected:boolean;mediaRequestCount:number};
type HeadlessFailure={reason:PlaybackFailure;startup:PlaybackDiagnostics};
type PlaybackReading={state:VideoState;playbackRate?:number;positionSeconds?:number;durationSeconds?:number;
  reason?:PlaybackFailure};
type MediaSource={origin:string;kind:'manifest'|'stream'};
type PlaybackRun={context:BrowserContext;courseId:string;videoId:string;mode:PlaybackMode;
  diagnostics:PlaybackDiagnostics;headlessFailure?:HeadlessFailure;
  sources:Map<string,MediaSource>;finish:(closeTabs:boolean,reading?:PlaybackReading)=>Promise<void>};
type PlaybackSnapshot=PlaybackReading&{courseId:string;videoId:string;mode:PlaybackMode;mediaSources:MediaSource[];
  startup:PlaybackDiagnostics;headlessFailure?:HeadlessFailure;
  fallbackError?:'VIDEO_WINDOW_UNAVAILABLE'|'ENDPOINT_UNAVAILABLE'|'NETWORK_ERROR'};
const launchVideo=/^(?:동영상|영상)\s*(?:보기|시청|재생)(?:하기)?$|^(?:학습\s*(?:하기|시작)|시청하기|이어서?\s*보기|처음부터 보기|watch video|play video|resume playback|continue watching)$/i;
const playVideo=/^(?:재생|동영상\s*재생|Play|Play Video)$/i;
const speedButton=/^(?:재생\s*속도|배속|playback (?:rate|speed)|speed)(?::.*)?$/i;
const speed2=/^2(?:\.0)?\s*[x×배]$/i;

function localPlayer(page:Page,videoId:string) {
  const url=learnUsUrl(page.url());
  return !!url&&url.pathname.startsWith('/mod/vod/')&&
    (url.pathname!=='/mod/vod/view.php'||url.searchParams.get('id')===videoId);
}

async function playerFrame(context:BrowserContext,videoId:string) {
  for(const page of context.pages()){
    if(page.isClosed()||!localPlayer(page,videoId))continue;
    for(const frame of page.frames()){
      if(learnUsUrl(frame.url())&&await frame.locator('video:visible').count())return frame;
    }
  }
}

async function locatePlayer(context:BrowserContext,page:Page,videoId:string,waitMs:number) {
  const stop=performance.now()+waitMs;
  const launcher=page.getByRole('button',{name:launchVideo}).or(page.getByRole('link',{name:launchVideo})).first();
  let triedLaunch=false;
  do {
    const frame=await playerFrame(context,videoId).catch(()=>undefined);
    if(frame)return frame;
    if(!triedLaunch&&await launcher.isVisible().catch(()=>false)){
      triedLaunch=true;
      const href=await launcher.getAttribute('href').catch(()=>undefined);
      const placeholder=href&&(href.trim().startsWith('#')||/^javascript:\s*(?:void\s*\(\s*0\s*\))?;?$/i.test(href.trim()));
      if(!href||placeholder||learnUsUrl(href)?.pathname.startsWith('/mod/vod/'))
        await launcher.click({timeout:2000}).catch(()=>undefined);
    }
    await delay(125);
  }while(performance.now()<stop);
}

async function setSpeed(frame:Frame,speed:1|2) {
  if(speed!==2)return;
  const menu=frame.getByRole('button',{name:speedButton})
    .or(frame.locator('.vjs-playback-rate button:visible, [data-plyr="settings"]:visible')).first();
  const option=frame.getByRole('menuitemradio',{name:speed2})
    .or(frame.getByRole('menuitem',{name:speed2}))
    .or(frame.getByRole('button',{name:speed2}))
    .or(frame.locator('.vjs-menu-item:visible, button:visible').filter({hasText:speed2})).first();
  if(!await option.isVisible()&&await menu.isVisible())await menu.click({timeout:2000});
  if(await option.isVisible())await option.click({timeout:2000});
}

async function playbackState(frame:Frame|undefined):Promise<PlaybackReading> {
  if(!frame)return {state:'waiting_for_user'};
  const video=frame.locator('video:visible').first();
  return video.evaluate((element):PlaybackReading=>{
    const media=element as HTMLVideoElement;
    const state=media.error?'failed':media.ended?'ended':media.paused?'paused':media.readyState<2?'buffering':'playing';
    return {state,playbackRate:media.playbackRate,positionSeconds:media.currentTime,
      durationSeconds:Number.isFinite(media.duration)?media.duration:undefined,reason:media.error?'media_error':undefined};
  },{},{timeout:1500});
}

async function startHeadless(frame:Frame):Promise<boolean> {
  const media=frame.locator('video:visible').first();
  return media.evaluate(async element=>{
    const video=element as HTMLVideoElement;
    video.muted=true;
    video.defaultMuted=true;
    video.playsInline=true;
    if(!video.paused||video.ended)return false;
    return Promise.race([
      video.play().then(()=>false,error=>error instanceof DOMException&&error.name==='NotAllowedError'),
      new Promise<false>(resolve=>setTimeout(()=>resolve(false),1500)),
    ]);
  },{},{timeout:1500});
}

async function waitForPlayback(frame:Frame,initialPosition:number) {
  const deadline=performance.now()+3000;
  let reading:PlaybackReading={state:'waiting_for_user'};
  do {
    reading=await playbackState(frame).catch(():PlaybackReading=>({state:'waiting_for_user'}));
    if(reading.state==='ended'||reading.state==='failed'||
      reading.state==='playing'&&(reading.positionSeconds??0)>initialPosition+0.05)break;
    await delay(125);
  }while(performance.now()<deadline);
  return reading;
}

function mediaSource(request:Request,type=''):MediaSource|undefined {
  if(request.method()!=='GET'||!URL.canParse(request.url()))return;
  const url=new URL(request.url());
  if(!['http:','https:'].includes(url.protocol))return;
  if(/\.(?:m3u8|mpd)$/i.test(url.pathname)||/mpegurl|dash\+xml/i.test(type))return {origin:url.origin,kind:'manifest'};
  if(request.resourceType()==='media'||/^(?:video|audio)\//i.test(type)||/\.(?:mp4|webm|m4s|m4a|aac)$/i.test(url.pathname))
    return {origin:url.origin,kind:'stream'};
}

export class VideoPlayback {
  private active?:PlaybackRun;
  private latest?:PlaybackSnapshot;
  private opening=false;
  constructor(private readonly session:SessionManager,private readonly playbackEnded:(courseId:string)=>void) {}

  private record(run:PlaybackRun,reading:PlaybackReading) {
    this.latest={...reading,courseId:run.courseId,videoId:run.videoId,mode:run.mode,mediaSources:[...run.sources.values()],
      startup:{...run.diagnostics},headlessFailure:run.headlessFailure};
    return this.latest;
  }

  private async monitor(run:PlaybackRun,frame:Frame) {
    let lastPosition=-1,lastAdvance=performance.now();
    while(this.active===run){
      const reading=await playbackState(frame).catch(():PlaybackReading=>({state:'failed',reason:'player_closed'}));
      if(this.active!==run)return;
      if(reading.state==='failed')return run.finish(true,reading);
      if(reading.state==='ended'){
        this.record(run,{...reading,state:'finalizing'});
        // Let the player's own end handlers finish before closing its pages.
        await delay(1500,undefined,{ref:false});
        if(this.active===run){
          this.playbackEnded(run.courseId);
          await run.finish(true,reading);
        }
        return;
      }
      this.record(run,reading);
      if(reading.positionSeconds!==undefined&&Math.abs(reading.positionSeconds-lastPosition)>=0.05){
        lastPosition=reading.positionSeconds;
        lastAdvance=performance.now();
      }
      if(performance.now()-lastAdvance>=30000)
        return run.finish(true,{...reading,state:'failed',reason:'playback_stalled'});
      await delay(1000,undefined,{ref:false});
    }
  }

  async open(courseId:string,videoId:string,speed:1|2,mode:PlaybackMode='headless',visibleFallback=true) {
    if(this.opening||this.active)throw new LearnUsError('VIDEO_PLAYBACK_IN_PROGRESS');
    this.opening=true;
    const metadata={url:ORIGIN+'/mod/vod/view.php?id='+videoId,requestedSpeed:speed,verifyWith:'learnus_get_video_attendance'};
    try{
      const first=await this.start(courseId,videoId,speed,mode,metadata.url).catch(error=>{
        if(mode!=='headless'||!(error instanceof LearnUsError)||
          !['VIDEO_PLAYBACK_UNAVAILABLE','ENDPOINT_UNAVAILABLE','NETWORK_ERROR'].includes(error.code))throw error;
        if(this.latest?.courseId===courseId&&this.latest.videoId===videoId&&this.latest.mode===mode&&error.code!=='VIDEO_PLAYBACK_UNAVAILABLE')
          return this.latest={...this.latest,state:'failed',reason:'player_page_unavailable'};
        const failure:PlaybackSnapshot={courseId,videoId,mode,state:'failed',reason:'playback_browser_unavailable',
          mediaSources:[],startup:{playerDetected:false,mediaRequestCount:0}};
        return this.latest=failure;
      });
      if(mode!=='headless'||!visibleFallback||first.state!=='failed'||!first.reason)return {...first,...metadata};
      const headlessFailure={reason:first.reason,startup:first.startup};
      const visible=await this.start(courseId,videoId,speed,'visible',metadata.url,headlessFailure).catch(error=>{
        if(!(error instanceof LearnUsError)||(error.code!=='VIDEO_WINDOW_UNAVAILABLE'&&error.code!=='ENDPOINT_UNAVAILABLE'&&error.code!=='NETWORK_ERROR'))throw error;
        return this.latest={...first,headlessFailure,fallbackError:error.code};
      });
      return {...visible,...metadata};
    }finally {this.opening=false;}
  }

  private async start(courseId:string,videoId:string,speed:1|2,mode:PlaybackMode,url:string,headlessFailure?:HeadlessFailure):Promise<PlaybackSnapshot> {
    let cleanup:PlaybackRun['finish']|undefined;
    try {
      const context=await this.session.openPlaybackContext(mode).catch(error=>{
        rethrowAuthError(error);
        throw new LearnUsError(mode==='headless'?'VIDEO_PLAYBACK_UNAVAILABLE':'VIDEO_WINDOW_UNAVAILABLE');
      });
      const tabs=new Set<Page>(),sources=new Map<string,MediaSource>();
      const cookies=await context.cookies(url).catch(()=>undefined);
      const diagnostics:PlaybackDiagnostics={sessionCookiesPresent:cookies?cookies.length>0:undefined,playerDetected:false,mediaRequestCount:0};
      const counted=new WeakSet<Request>();
      let closing=false;
      const finish:PlaybackRun['finish']=async(closeTabs,reading)=>{
        if(this.active!==active||closing)return;
        closing=true;
        context.off('page',track);
        context.off('close',onContextClose);
        context.off('request',observeRequest);
        context.off('response',observeMedia);
        for(const tab of tabs)tab.off('close',closeIfEmpty);
        if(closeTabs)await Promise.all([...tabs].map(tab=>tab.close().catch(()=>undefined)));
        this.active=undefined;
        this.record(active,reading??{...this.latest,state:mode==='visible'?'window_closed':'failed',reason:mode==='headless'?'player_closed':undefined});
      };
      const closeIfEmpty=()=>{if(![...tabs].some(tab=>!tab.isClosed()))void finish(false);};
      const track=(tab:Page)=>{tabs.add(tab);tab.once('close',closeIfEmpty);};
      const onContextClose=()=>{void finish(false);};
      let expired=false;
      const observeRequest=(request:Request,type?:string)=>{
        const source=mediaSource(request,type);
        if(source&&!counted.has(request)){
          counted.add(request);
          diagnostics.mediaRequestCount++;
        }
        return source;
      };
      const observeMedia=(response:Response)=>{
        const req=response.request(),url=learnUsUrl(response.url());
        if(req.isNavigationRequest()&&(isLoginUrl(response.url())||url?.pathname.startsWith('/mod/vod/')&&
          (response.status()===401||isLoginUrl(response.headers().location??''))))expired=true;
        const source=observeRequest(req,response.headers()['content-type']);
        if(response.ok()&&source&&sources.size<8)sources.set(source.kind+':'+source.origin,source);
      };
      const active:PlaybackRun={context,courseId,videoId,mode,sources,finish,diagnostics,headlessFailure};
      this.active=active;
      cleanup=finish;
      if(mode==='headless'&&diagnostics.sessionCookiesPresent===false){
        await finish(false,{state:'failed',reason:'session_cookies_missing'});
        return this.latest!;
      }
      this.record(active,{state:'waiting_for_user'});
      context.on('page',track);
      context.once('close',onContextClose);
      context.on('request',observeRequest);
      context.on('response',observeMedia);
      const page=await context.newPage();
      const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000}).catch(()=>{
        if(expired||isLoginUrl(page.url()))throw new LearnUsError('SESSION_EXPIRED');
        throw new LearnUsError('NETWORK_ERROR');
      });
      assertActiveSession(response?.status()??0,page.url());
      assertActiveSession(response?.status()??0,page.url(),await page.content());
      if(!response?.ok()||!localPlayer(page,videoId))throw new LearnUsError('ENDPOINT_UNAVAILABLE');

      const frame=await locatePlayer(context,page,videoId,3500);
      if(expired)throw new LearnUsError('SESSION_EXPIRED');
      diagnostics.playerDetected=!!frame;
      let initialPosition=0,autoplayBlocked=false;
      if(frame){
        const player=frame.page();
        if(player!==page)player.once('close',()=>{void finish(true);});
        const media=frame.locator('video:visible').first();
        const play=frame.getByRole('button',{name:playVideo})
          .or(frame.locator('.vjs-big-play-button:visible, .jw-icon-playback:visible, .plyr__control--overlaid:visible')).first();
        const current=await playbackState(frame).catch(():PlaybackReading=>({state:'waiting_for_user'}));
        initialPosition=current.positionSeconds??0;
        if(mode==='headless')await media.evaluate(element=>{(element as HTMLVideoElement).muted=true;},{},{timeout:1000}).catch(()=>undefined);
        if(current.state==='paused'){
          if(await play.isVisible())await play.click({timeout:3000}).catch(()=>undefined);
          else if(await media.getAttribute('controls')!==null)await media.press('Space',{timeout:3000}).catch(()=>undefined);
        }
        if(mode==='headless')autoplayBlocked=await startHeadless(frame).catch(()=>false);
        await setSpeed(frame,speed).catch(()=>undefined);
        if(mode==='visible')await player.bringToFront().catch(()=>undefined);
      }else if(mode==='visible')await page.bringToFront().catch(()=>undefined);
      const observed=mode==='headless'&&frame?await waitForPlayback(frame,initialPosition):
        await playbackState(frame).catch(():PlaybackReading=>({state:'waiting_for_user'}));
      if(expired)throw new LearnUsError('SESSION_EXPIRED');
      if(this.active!==active)return this.latest!;
      if(mode==='headless'){
        const started=frame&&(observed.state==='ended'||observed.state==='playing'&&(observed.positionSeconds??0)>initialPosition+0.05);
        if(!started||!frame){
          const reason=!frame?'player_not_detected':autoplayBlocked?'autoplay_blocked':
            !diagnostics.mediaRequestCount?'no_media_requests':observed.reason??'playback_not_started';
          await finish(true,{...observed,state:'failed',reason});
          return this.latest!;
        }
        void this.monitor(active,frame).catch(()=>finish(true,{state:'failed',reason:'player_closed'}));
        return this.record(active,observed);
      }
      return this.record(active,{...observed,state:observed.state==='paused'?'waiting_for_user':observed.state});
    }catch(error){
      await cleanup?.(true);
      throw error;
    }
  }

  async stop(courseId:string,videoId:string) {
    const active=this.active;
    if(active?.courseId===courseId&&active.videoId===videoId)
      await active.finish(true,{...this.latest,state:'stopped'});
    return await this.status(courseId,videoId)??{state:'not_running'};
  }

  async status(courseId:string,videoId:string) {
    const active=this.active;
    if(active?.courseId===courseId&&active.videoId===videoId&&active.mode==='visible'){
      const frame=await playerFrame(active.context,videoId).catch(()=>undefined);
      const observed=await playbackState(frame).catch(():PlaybackReading=>({state:'waiting_for_user'}));
      if(this.active===active)this.record(active,observed);
    }
    if(this.latest?.courseId===courseId&&this.latest.videoId===videoId){
      const {state,mode,playbackRate,positionSeconds,durationSeconds,reason,mediaSources,startup,headlessFailure,fallbackError}=this.latest;
      return {state,mode,playbackRate,positionSeconds,durationSeconds,reason,mediaSources,startup,headlessFailure,fallbackError};
    }
  }
}
