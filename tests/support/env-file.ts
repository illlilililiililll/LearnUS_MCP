type EnvFile=typeof import('../../src/setup/EnvFile.js');

// The managed Windows workspace does not retain DACL changes. The hosted
// Windows matrix opts into exercising the native filesystem implementation.
export function fixtureFileAccess(actual:EnvFile):EnvFile {
  if(process.platform!=='win32'||process.env.LEARNUS_VERIFY_WINDOWS_ACL==='1')return actual;
  const secured=new Set<string>();
  return {...actual,
    async atomicWrite(file,text,privateFile){
      await actual.atomicWrite(file,text);
      if(privateFile)secured.add(file);
    },
    async envPermissionsOpen(file){return !secured.has(file);},
  };
}
