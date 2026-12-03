import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { executable } from './Install.js';

type Launch={file:string;args:string[];env?:NodeJS.ProcessEnv;verbatim?:boolean};
type Find=(name:string)=>Promise<string|undefined>;
const setupEntry=fileURLToPath(new URL('../cli.js',import.meta.url));
function quoted(value:string) {return "'"+value.replaceAll("'","'\\''")+"'";}

export async function terminalPlan(platform:NodeJS.Platform,env:NodeJS.ProcessEnv,find:Find,node=process.execPath,entry=setupEntry):Promise<Launch[]> {
  if(env.SSH_CONNECTION||env.SSH_TTY||env.CI||/^(?:services|rdp)/i.test(env.SESSIONNAME??''))return [];
  if(platform==='win32'){
    const wt=await find('wt');
    const shell=env.ComSpec??env.COMSPEC??await find('cmd');
    return [
      ...(wt?[{file:wt,args:['new-tab',node,entry,'setup']}]:[]),
      ...(shell?[{file:shell,args:['/d','/v:off','/k','""%LEARNUS_SETUP_NODE%" "%LEARNUS_SETUP_ENTRY%" setup"'],
        env:{LEARNUS_SETUP_NODE:node,LEARNUS_SETUP_ENTRY:entry},verbatim:true}]:[]),
    ];
  }
  if(platform==='darwin'){
    const osascript=await find('osascript');
    return osascript?[{file:osascript,args:['-e',`on run argv
tell application "Terminal"
  activate
  do script ((quoted form of item 1 of argv) & " " & (quoted form of item 2 of argv) & " setup")
end tell
end run`,node,entry]}]:[];
  }
  if(platform!=='linux'||!env.DISPLAY&&!env.WAYLAND_DISPLAY)return [];
  const plans:Launch[]=[];
  for(const name of ['x-terminal-emulator','gnome-terminal','konsole','xterm']){
    const file=await find(name);
    if(file)plans.push({file,args:[name==='gnome-terminal'?'--':'-e',node,entry,'setup']});
  }
  return plans;
}

function openTerminal(launch:Launch):Promise<boolean> {
  const env={...process.env,...launch.env};
  delete env.LEARNUS_ID;
  delete env.LEARNUS_PASSWORD;
  return new Promise(resolve=>{
    const child=spawn(launch.file,launch.args,{detached:true,stdio:'ignore',env,windowsVerbatimArguments:launch.verbatim,windowsHide:false});
    child.once('error',()=>resolve(false));
    child.once('spawn',()=>{child.unref();resolve(true);});
  });
}

export type SetupPrompt={terminalLaunched:boolean;command:string};
export class SetupTerminal {
  private pending?:Promise<boolean>;
  private launched=false;
  private lastAttempt=-Infinity;
  constructor(private readonly plan=()=>terminalPlan(process.platform,process.env,executable),private readonly open=openTerminal) {}
  async request():Promise<SetupPrompt> {
    if(!this.pending&&!this.launched&&Date.now()-this.lastAttempt>=30000){
      this.lastAttempt=Date.now();
      this.pending=(async()=>{
        for(const launch of await this.plan())if(await this.open(launch))return true;
        return false;
      })().catch(()=>false).then(value=>this.launched=value).finally(()=>{this.pending=undefined;});
    }
    const terminalLaunched=this.pending?await this.pending:this.launched;
    const command=process.platform==='win32'?
      '& '+[process.execPath,setupEntry].map(value=>"'"+value.replaceAll("'","''")+"'").join(' ')+' setup':
      [process.execPath,setupEntry].map(quoted).join(' ')+' setup';
    return {terminalLaunched,command};
  }
  completed(){this.launched=false;this.lastAttempt=-Infinity;}
}
