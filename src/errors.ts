export type ErrorCode = 'CREDENTIALS_MISSING' | 'AUTH_FAILED' | 'AUTH_CHALLENGE_REQUIRED' | 'AUTH_REQUIRED' | 'SESSION_EXPIRED' | 'NETWORK_ERROR' | 'PARSE_ERROR' | 'ENDPOINT_UNAVAILABLE' | 'DOWNLOAD_TOO_LARGE' | 'NOT_FOUND' | 'FILE_ID_EXPIRED_OR_UNKNOWN' | 'INVALID_DATE_RANGE' |
  'SETUP_REQUIRED' | 'SETUP_IN_PROGRESS' | 'INVALID_SETUP_SETTING' | 'INVALID_DOWNLOAD_ROOT' |
  'INVALID_BROWSER_EXECUTABLE' | 'CONFIG_UNAVAILABLE' | 'SSO_UNEXPECTED' | 'UNTRUSTED_AUTH_ORIGIN' | 'LEARNUS_LOCALE_UNVERIFIED' |
  'ASSIGNMENT_SUBMISSION_UNAVAILABLE' | 'SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN' | 'SUBMISSION_CHANGED' | 'SUBMISSION_IN_PROGRESS' |
  'ASSIGNMENT_CANCELLATION_UNAVAILABLE' | 'ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE' | 'SUBMISSION_ATTACHMENT_NOT_FOUND' |
  'SUBMISSION_FILE_UNAVAILABLE' | 'SUBMISSION_FILE_TOO_LARGE' | 'SUBMISSION_FILE_CONFLICT' | 'SUBMISSION_VALIDATION_FAILED' |
  'VIDEO_NOT_YET_AVAILABLE' | 'VIDEO_PLAYBACK_IN_PROGRESS' | 'VIDEO_WINDOW_UNAVAILABLE' | 'VIDEO_PLAYBACK_UNAVAILABLE';
export const errorMessages: Partial<Record<ErrorCode, string>> = {
  SETUP_REQUIRED: 'LearnUs credentials are not configured. Run npx learnus-mcp setup in your terminal.',
  SETUP_IN_PROGRESS: 'A LearnUs setup or credential reset is already in progress.',
  INVALID_SETUP_SETTING: 'One or more setup values are invalid. Check the tool schema for supported values.',
  INVALID_DOWNLOAD_ROOT: 'Choose an existing, writable directory using its absolute path.',
  INVALID_BROWSER_EXECUTABLE: 'Choose an existing Chromium executable using its absolute path.',
  CONFIG_UNAVAILABLE: 'The LearnUs settings file could not be updated in the current user profile.',
  AUTH_REQUIRED: 'LearnUs could not restore the session. Check the configured credentials and complete any required verification.',
  SSO_UNEXPECTED: 'The HTTP login flow could not confirm the next Yonsei SSO step.',
  UNTRUSTED_AUTH_ORIGIN: 'Yonsei SSO attempted a transfer outside its approved HTTPS origins.',
  LEARNUS_LOCALE_UNVERIFIED: 'LearnUs could not confirm Korean as the language of the authenticated session.',
  NOT_FOUND: 'The requested LearnUs item does not exist or has been removed.',
  FILE_ID_EXPIRED_OR_UNKNOWN: 'This fileId is unknown or expired. Call learnus_list_files again and use a fileId from the current MCP process.',
  INVALID_DATE_RANGE: 'The from date must be on or before the to date.',
  ASSIGNMENT_SUBMISSION_UNAVAILABLE: 'LearnUs did not offer a supported submission form for this assignment and input.',
  ASSIGNMENT_CANCELLATION_UNAVAILABLE: 'LearnUs did not offer a supported cancellation control for your own submission.',
  ASSIGNMENT_FILE_REPLACEMENT_UNAVAILABLE: 'LearnUs did not offer a supported editable file manager for this submission.',
  SUBMISSION_ATTACHMENT_NOT_FOUND: 'The named attachment was not found in this assignment submission.',
  SUBMISSION_PLAN_EXPIRED_OR_UNKNOWN: 'Prepare and review a new assignment submission.',
  SUBMISSION_CHANGED: 'The assignment or a local file changed since preparation. Review a new submission before sending it.',
  SUBMISSION_IN_PROGRESS: 'A submission is already being sent for this assignment.',
  SUBMISSION_FILE_UNAVAILABLE: 'Choose accessible regular local files using absolute paths.',
  SUBMISSION_FILE_TOO_LARGE: 'The combined local attachments exceed the 50 MiB upload limit.',
  SUBMISSION_FILE_CONFLICT: 'An attachment with the same name is already present. Choose a different filename.',
  SUBMISSION_VALIDATION_FAILED: 'LearnUs rejected the submission form or upload. Check the current assignment and its submission requirements.',
  VIDEO_NOT_YET_AVAILABLE: 'The LearnUs video opening time has not arrived.',
  VIDEO_PLAYBACK_IN_PROGRESS: 'A LearnUs playback session is already running. Stop it or wait for it to finish.',
  VIDEO_WINDOW_UNAVAILABLE: 'The MCP host could not open a visible browser window for LearnUs playback.',
  VIDEO_PLAYBACK_UNAVAILABLE: 'The MCP host could not start the headless browser for LearnUs playback.',
};
export class LearnUsError extends Error {
  constructor(public readonly code: ErrorCode,public readonly httpStatus?:number,public readonly retryAfterMs?:number) { super(code); }
}
export function httpFailure(code:ErrorCode,status:number,retryAfter?:string):LearnUsError {
  if(status!==429&&status<500)return new LearnUsError(code);
  const delay=retryAfter&&(/^\d+$/.test(retryAfter)?Number(retryAfter)*1000:Date.parse(retryAfter)-Date.now());
  return new LearnUsError(code,status,typeof delay==='number'&&Number.isFinite(delay)&&delay>0?delay:undefined);
}
export class SetupRequiredError extends LearnUsError {
  constructor(public readonly terminalLaunched:boolean,public readonly command:string) {super('SETUP_REQUIRED');}
}
export type DraftStatus='present'|'absent'|'unknown';
export class SubmissionError extends LearnUsError {
  constructor(code:ErrorCode,public readonly draftStatus:DraftStatus,public readonly cmid?:number) {super(code);}
}
export function safeCode(error: unknown): ErrorCode {
  return error instanceof LearnUsError ? error.code : 'NETWORK_ERROR';
}
export function rethrowAuthError(error:unknown):void {
  if(error instanceof LearnUsError&&['SESSION_EXPIRED','AUTH_REQUIRED','AUTH_FAILED','AUTH_CHALLENGE_REQUIRED','CREDENTIALS_MISSING','SETUP_REQUIRED',
    'SSO_UNEXPECTED','UNTRUSTED_AUTH_ORIGIN','LEARNUS_LOCALE_UNVERIFIED'].includes(error.code))throw error;
}
