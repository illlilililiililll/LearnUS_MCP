import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { atomicWrite, envPermissionsOpen, platformPaths } from '../src/setup/EnvFile.js';
import { ClientInstaller, jsonRegistration, tomlRegistration } from '../src/setup/Install.js';

vi.mock('../src/setup/EnvFile.js',async importOriginal=>
  (await import('./support/env-file.js')).fixtureFileAccess(await importOriginal<typeof import('../src/setup/EnvFile.js')>()));

const roots:string[]=[];
const entry={command:'node',args:['C:\\Projects\\LearnUS Test\\dist\\index.js']};
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});

async function fixture(){
  const root=await mkdtemp(path.join(os.tmpdir(),'learnus-installer-'));
  roots.push(root);
  const locations={...platformPaths({APPDATA:root,XDG_CONFIG_HOME:root},process.platform,root),
    claude:path.join(root,'desktop.json'),claudeCode:path.join(root,'code.json'),codex:path.join(root,'config.toml')};
  const run=vi.fn(async()=>{});
  const installer=new ClientInstaller({paths:locations,entry,find:async name=>name==='claude'?'fixture-claude':undefined,run});
  return {root,locations,installer,run};
}

it('merges Claude Desktop registration and keeps an exact backup of existing unrelated settings',async()=>{
  const {locations,installer}=await fixture();
  const previous='{"theme":"dark","mcpServers":{"another":{"command":"other"}}}\n';
  await writeFile(locations.claude,previous);
  if(process.platform!=='win32')await chmod(locations.claude,0o640);
  await expect(installer.change('claude',true,false)).resolves.toMatchObject({action:'add',backup:locations.claude+'.bak'});
  expect(await readFile(locations.claude+'.bak','utf8')).toBe(previous);
  expect(await envPermissionsOpen(locations.claude+'.bak')).toBe(false);
  expect(JSON.parse(await readFile(locations.claude,'utf8'))).toEqual({theme:'dark',mcpServers:{another:{command:'other'},learnus:entry}});
  await installer.change('claude',false,false);
  expect(JSON.parse(await readFile(locations.claude,'utf8'))).toEqual(JSON.parse(previous));
  if(process.platform!=='win32')expect((await stat(locations.claude)).mode&0o777).toBe(0o640);
},30000);

it('replaces only the Codex LearnUs connection, keeps other sections, and backs up before editing',async()=>{
  const {locations,installer}=await fixture();
  const previous='model = "gpt"\n# Example\n[mcp_servers."learnus"]\ncommand = "old"\nargs = [\n  "old.js",\n]\nenabled = false\n\n[mcp_servers.other]\ncommand = "other"\n';
  await atomicWrite(locations.codex,previous,'private');
  if(process.platform!=='win32')await chmod(locations.codex,0o644);
  else expect(await envPermissionsOpen(locations.codex)).toBe(false);
  await installer.change('codex',true,false);
  expect(await readFile(locations.codex+'.bak','utf8')).toBe(previous);
  const current=await readFile(locations.codex,'utf8');
  if(process.platform!=='win32')expect((await stat(locations.codex)).mode&0o777).toBe(0o644);
  else expect(await envPermissionsOpen(locations.codex)).toBe(false);
  expect(current).toContain('args = '+JSON.stringify(entry.args));
  expect(current).toContain('enabled = false');
  expect(current).toContain('model = "gpt"\n# Example\n');
  expect(current).toContain('[mcp_servers.other]\ncommand = "other"\n');
  expect(current).not.toContain('old');
  await installer.change('codex',false,false);
  expect(await readFile(locations.codex,'utf8')).toBe('model = "gpt"\n# Example\n[mcp_servers.other]\ncommand = "other"\n');
},30000);

it('redacts previous LearnUs credentials before saving registrations and backups',()=>{
  const previous='{"mcpServers":{"learnus":{"command":"old","env":{"LEARNUS_ID":"private-id","LEARNUS_PASSWORD":"private-password"}}}}';
  const json=jsonRegistration(previous,entry);
  expect(json.next+json.backup).not.toMatch(/private-id|private-password/);
  const toml=tomlRegistration('[mcp_servers.learnus]\nurl="old"\n[mcp_servers.learnus.env]\nLEARNUS_PASSWORD="private-password"\n[mcp_servers.other]\ncommand="kept"\n',entry);
  expect(toml.next+toml.backup).not.toContain('private-password');
  expect(toml.next).toContain('[mcp_servers.other]\ncommand="kept"');
  expect(toml.next).not.toMatch(/learnus.env|url="old"/);
});

it('ignores TOML sections embedded in multiline values and rejects ambiguous layouts',()=>{
  const previous='instructions = """\n[mcp_servers.learnus]\ncommand = "example only"\n"""\n';
  expect(tomlRegistration(previous,entry).next.startsWith(previous)).toBe(true);
  expect(()=>tomlRegistration('[mcp_servers]\nlearnus = { command = "old" }\n',entry)).toThrow('UNSUPPORTED_CODEX_CONFIG_LAYOUT');
  expect(()=>jsonRegistration('not-json',entry)).toThrow('INVALID_CLIENT_CONFIG');
});

it('dry-run avoids writes, backups and Claude Code commands for all clients',async()=>{
  const {locations,installer,run}=await fixture();
  const previous='{"mcpServers":{"learnus":{"command":"old"}}}';
  await writeFile(locations.claude,previous);
  await writeFile(locations.claudeCode,previous);
  expect(await installer.change('claude',true,true)).toMatchObject({action:'update',dryRun:true});
  expect(await installer.change('claude-code',false,true)).toMatchObject({action:'remove',dryRun:true});
  expect(await installer.change('codex',true,true)).toMatchObject({action:'add',dryRun:true});
  expect(run).not.toHaveBeenCalled();
  expect(await readFile(locations.claude,'utf8')).toBe(previous);
  expect(await readFile(locations.claudeCode,'utf8')).toBe(previous);
  for(const location of [locations.codex,locations.claude+'.bak',locations.claudeCode+'.bak'])
    await expect(stat(location)).rejects.toMatchObject({code:'ENOENT'});
});

it('delegates Claude Code to a user-scoped MCP add and remove without credentials',async()=>{
  const {locations,installer,run}=await fixture();
  await installer.change('claude-code',true,false);
  expect(run).toHaveBeenCalledExactlyOnceWith('fixture-claude',['mcp','add','--scope','user','learnus','--','node',...entry.args]);
  await writeFile(locations.claudeCode,'{"mcpServers":{"learnus":{"command":"old"}}}');
  await installer.change('claude-code',false,false);
  expect(run).toHaveBeenLastCalledWith('fixture-claude',['mcp','remove','--scope','user','learnus']);
  expect(await readFile(locations.claudeCode+'.bak','utf8')).toContain('"command":"old"');
},30000);
