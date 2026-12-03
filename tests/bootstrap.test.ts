import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveBrowser } from '../src/bootstrap.js';
import { browserCache, browserCandidates, chromiumDownloads, findSystemBrowser, launcher, ownedPaths,
  type InstallManifest } from '../src/setup/ManagedInstall.js';
import { SetupTerminal, terminalPlan } from '../src/setup/Terminal.js';

const cache=path.resolve('playwright-fixture'),root=path.resolve('install-fixture');
const chromium=path.join(cache,'chromium-123');
const cached=path.join(chromium,'chrome','chrome');
const ffmpeg=path.join(cache,'ffmpeg-23');
const url='https://example.test/chromium.zip';
const output=`Chromium
  Install location: ${chromium}
  Download url: ${url}
FFmpeg
  Install location: ${ffmpeg}
  Download url: https://example.test/ffmpeg.zip
Firefox
  Install location: ${path.join(cache,'firefox-999')}
  Download url: https://example.test/firefox.zip`;

function fixture() {
  return {
    exists:vi.fn(async (file:string)=>file===ffmpeg),
    isExecutable:vi.fn<(file:string)=>Promise<boolean>>(async ()=>true),
    findSystemBrowser:vi.fn(async ():Promise<string|undefined>=>undefined),
    playwrightInstall:vi.fn<(args:string[],cache:string)=>Promise<string>>(async ()=>output),
    downloadConsent:vi.fn<(plans:{directory:string;url:string}[],yes:boolean)=>Promise<boolean>>(async ()=>true),
    remove:vi.fn<(file:string)=>Promise<void>>(async ()=>undefined),
  };
}

afterEach(()=>vi.useRealTimers());

it('prefers configured and system browsers without contacting Playwright',async()=>{
  const deps=fixture(), configured=path.resolve('my-browser');
  await expect(resolveBrowser({cache,cached,configured,yes:false},deps)).resolves.toEqual({
    browser:{source:'configured',path:configured},owned:[],
  });
  deps.findSystemBrowser.mockResolvedValue(configured);
  await expect(resolveBrowser({cache,cached,yes:false},deps)).resolves.toEqual({
    browser:{source:'system',path:configured},owned:[],
  });
  expect(deps.playwrightInstall).not.toHaveBeenCalled();
  expect(deps.downloadConsent).not.toHaveBeenCalled();
});

it('tracks only newly downloaded Chromium components and preserves the existing cache on failure',async()=>{
  const deps=fixture();
  const input={cache,cached,yes:true};
  await expect(resolveBrowser(input,deps)).resolves.toEqual({browser:{source:'bundled',path:cached},owned:[chromium]});
  expect(deps.downloadConsent).toHaveBeenCalledExactlyOnceWith([{directory:chromium,url}],true);
  expect(deps.playwrightInstall).toHaveBeenNthCalledWith(2,['chromium'],cache);
  deps.playwrightInstall.mockResolvedValueOnce(output).mockRejectedValueOnce(new Error('offline'));
  await expect(resolveBrowser(input,deps)).rejects.toThrow('offline');
  expect(deps.remove).toHaveBeenCalledExactlyOnceWith(chromium);
  expect(chromiumDownloads(output,cache).map(plan=>plan.directory)).toEqual([chromium,ffmpeg]);
});

it('reuses a complete cache and honors a declined download',async()=>{
  const deps=fixture();
  deps.exists.mockResolvedValue(true);
  await expect(resolveBrowser({cache,cached,yes:false},deps)).resolves.toEqual({browser:{source:'cached',path:cached},owned:[]});
  expect(deps.downloadConsent).not.toHaveBeenCalled();
  deps.exists.mockResolvedValue(false);
  deps.downloadConsent.mockResolvedValue(false);
  await expect(resolveBrowser({cache,cached,yes:false},deps)).rejects.toThrow('DOWNLOAD_DECLINED');
  expect(deps.playwrightInstall.mock.calls.every(([args])=>args[0]==='--dry-run')).toBe(true);
});

it('checks Chrome before Edge and Chromium across supported browser locations',async()=>{
  const products=browserCandidates({LOCALAPPDATA:'C:\\User',ProgramFiles:'C:\\Apps'},'win32','C:\\Home');
  expect(products[0].paths[0]).toBe('C:\\User\\Google\\Chrome\\Application\\chrome.exe');
  const exists=vi.fn(async (filename:string)=>filename===products[1].paths[0]);
  const find=vi.fn(async ()=>undefined);
  await expect(findSystemBrowser(products,exists,find)).resolves.toBe(products[1].paths[0]);
  expect(find).toHaveBeenCalledExactlyOnceWith('chrome');
  expect(browserCandidates({},'darwin','/home/me')[2].paths[1]).toBe('/home/me/Applications/Chromium.app/Contents/MacOS/Chromium');
  expect(browserCache({XDG_CACHE_HOME:'/custom'},'linux','/home/me')).toBe('/custom/ms-playwright');
  expect(launcher('/node with spaces','/it\'s/cli.js','linux')).toContain('exec \'/node with spaces\' \'/it\'\\\'\'s/cli.js\' "$@"');
});

it('purges only installation-owned paths and rejects a manifest naming a system location',()=>{
  const nodeDirectory='node-v22.19.0-linux-x64';
  const manifest:InstallManifest={format:1,node:{source:'system',path:path.resolve('system-node'),version:'v22.19.0'},
    nodeDirectories:[nodeDirectory],browser:{source:'system',path:path.resolve('system-browser')},browserDirectories:[chromium]};
  expect(ownedPaths(manifest,root,cache)).toEqual([
    chromium,path.join(root,'app'),path.join(root,'bin',process.platform==='win32'?'learnus-mcp.cmd':'learnus-mcp'),
    path.join(root,'node',nodeDirectory),
  ]);
  expect(()=>ownedPaths({...manifest,browserDirectories:[path.resolve('chrome')]},root,cache)).toThrow('INVALID_INSTALL_MANIFEST');
  expect(()=>ownedPaths({...manifest,nodeDirectories:['../elsewhere']},root,cache)).toThrow('INVALID_INSTALL_MANIFEST');
});

it('selects terminal adapters and omits an attempt on headless or SSH hosts',async()=>{
  const find=async (name:string)=>name;
  const linux=await terminalPlan('linux',{DISPLAY:':1'},find,'/my node','/cli.js');
  expect(linux.map(item=>item.file)).toEqual(['x-terminal-emulator','gnome-terminal','konsole','xterm']);
  expect(linux[1].args).toEqual(['--','/my node','/cli.js','setup']);
  expect(await terminalPlan('linux',{},find)).toEqual([]);
  expect(await terminalPlan('darwin',{SSH_CONNECTION:'remote'},find)).toEqual([]);
  expect((await terminalPlan('darwin',{},find,'/node','/cli.js'))[0].args.slice(-2)).toEqual(['/node','/cli.js']);
  const windows=await terminalPlan('win32',{ComSpec:'cmd.exe'},find,'C:\\node.exe','C:\\cli.js');
  expect(windows.map(item=>item.file)).toEqual(['wt','cmd.exe']);
  expect(windows[1]).toMatchObject({verbatim:true,env:{LEARNUS_SETUP_ENTRY:'C:\\cli.js'}});
});

it('coalesces setup windows, debounces unavailable terminals, and resets after configuration',async()=>{
  vi.useFakeTimers();
  const plan=vi.fn(async()=>[{file:'unavailable',args:[]},{file:'available',args:[]}]);
  const open=vi.fn(async (launch:{file:string})=>launch.file==='available');
  const terminal=new SetupTerminal(plan,open);
  const results=await Promise.all([terminal.request(),terminal.request()]);
  expect(results.every(result=>result.terminalLaunched)).toBe(true);
  await terminal.request();
  expect(plan).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(2);
  terminal.completed();
  open.mockResolvedValue(false);
  await expect(terminal.request()).resolves.toMatchObject({terminalLaunched:false,command:expect.stringContaining(' setup')});
  await terminal.request();
  expect(plan).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(30000);
  await terminal.request();
  expect(plan).toHaveBeenCalledTimes(3);
});
