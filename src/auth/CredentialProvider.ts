import { LearnUsError } from '../errors.js';
import type { SetupSettings } from '../setup/Settings.js';

export interface Credentials { id: string; password: string }
export interface CredentialProvider { getCredentials(): Promise<Credentials> }
export class EnvironmentCredentialProvider implements CredentialProvider {
  async getCredentials(): Promise<Credentials> {
    const { LEARNUS_ID: id, LEARNUS_PASSWORD: password } = process.env;
    if (!id || !password) throw new LearnUsError('CREDENTIALS_MISSING');
    return { id, password };
  }
}

export class SetupCredentialProvider implements CredentialProvider {
  constructor(private readonly settings:SetupSettings) {}

  async getCredentials() {
    await this.settings.refresh();
    const pair=this.settings.account().pair;
    if(!pair)throw new LearnUsError('SETUP_REQUIRED');
    return {id:pair[0],password:pair[1]};
  }
}
