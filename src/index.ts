// Prevent dependency debug modes from printing HTTP/authentication internals.
delete process.env.DEBUG;
delete process.env.PWDEBUG;
delete process.env.NODE_DEBUG;
const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
const { SetupCredentialProvider } = await import('./auth/CredentialProvider.js');
const { SessionManager } = await import('./auth/SessionManager.js');
const { PlaywrightAuthManager } = await import('./auth/PlaywrightAuthManager.js');
const { LearnUsClient } = await import('./client/LearnUsClient.js');
const { cacheAccount } = await import('./client/DiskCache.js');
const { dataCachePath } = await import('./setup/EnvFile.js');
const { createServer } = await import('./tools/index.js');
const { productionSettings } = await import('./setup/Settings.js');
const { Setup } = await import('./setup/Setup.js');
const { SetupTerminal } = await import('./setup/Terminal.js');
const settings=productionSettings();
await settings.load();
const credentials=new SetupCredentialProvider(settings);
const session=new SessionManager(()=>settings.get('browserExecutablePath'));
const auth=new PlaywrightAuthManager(credentials,session,()=>settings.get('autoReloginEnabled'),()=>settings.get('loginMode'));
const client=new LearnUsClient(auth,{settings,persistent:{root:dataCachePath(),account:()=>cacheAccount(settings.account().pair?.[0])}});
const server=createServer(client,new Setup(settings,auth,new SetupTerminal()));
let stopping = false;
let cacheMaintenance:ReturnType<typeof setInterval>|undefined;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  clearInterval(cacheMaintenance);
  const timeout=setTimeout(()=>{process.stderr.write('SHUTDOWN_TIMEOUT\n');process.exit(1);},10000);
  try { await server.close(); await auth.close(); }
  catch { process.stderr.write('SHUTDOWN_FAILED\n'); process.exitCode=1; }
  finally { clearTimeout(timeout); }
};
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
process.stdin.on('end', () => { void stop(); });
try {
  await server.connect(new StdioServerTransport());
  if(settings.account().pair){
    void auth.ensureAuthenticated().catch(()=>undefined);
    const maintain=()=>{void client.warmCache(true).catch(()=>undefined);};
    maintain();
    cacheMaintenance=setInterval(maintain,86400000).unref();
  }
}
catch { process.stderr.write('SERVER_START_FAILED\n'); await stop(); process.exitCode = 1; }
