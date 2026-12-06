import type { DataContext } from '../auth/FetchSession.js';
import { httpFailure, LearnUsError } from '../errors.js';
import { ORIGIN } from '../parser/dashboard.js';
import { assertActiveSession, isSessionErrorCode } from '../parser/session.js';

export interface ActionEventsArgs {
  timesortfrom: number;
  timesortto: number;
  aftereventid: number;
  limitnum: number;
  limittononsuspendedevents: boolean;
}
export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export class MoodleAjaxClient {
  // Deliberately expose only this read-only API, not arbitrary Moodle methods.
  async getActionEventsByTimesort(context: DataContext, sesskey: string | undefined, args: ActionEventsArgs): Promise<unknown[]> {
    if (!sesskey) throw new LearnUsError('SESSION_EXPIRED');
    const method = 'core_calendar_get_action_events_by_timesort';
    const query = new URLSearchParams({sesskey, info:method});
    const response = await context.request.post(`${ORIGIN}/lib/ajax/service.php?${query}`, {
      data:[{index:0,methodname:method,args}], timeout:30000,
      headers:{'Content-Type':'application/json', Origin:ORIGIN, Referer:`${ORIGIN}/`, 'X-Requested-With':'XMLHttpRequest'},
    });
    try {
      assertActiveSession(response.status(),response.url());
      if(response.status()===429||response.status()>=500)throw httpFailure('NETWORK_ERROR',response.status(),response.headers?.()['retry-after']);
      const text = await response.text();
      assertActiveSession(response.status(),response.url(),text);
      let payload: unknown;
      try { payload = JSON.parse(text); }
      catch {
        throw new LearnUsError(response.ok()?'PARSE_ERROR':'NETWORK_ERROR');
      }
      const envelope = record(Array.isArray(payload) ? payload[0] : payload);
      const exception = record(envelope.exception);
      const code = exception.errorcode ?? envelope.errorcode;
      if (isSessionErrorCode(code)) throw new LearnUsError('SESSION_EXPIRED');
      if (!response.ok()||new URL(response.url()).origin!==ORIGIN||envelope.error||code||envelope.exception) throw new LearnUsError('NETWORK_ERROR');
      const events = record(envelope.data).events;
      if (!Array.isArray(payload) || payload.length !== 1 || !Array.isArray(events)) throw new LearnUsError('PARSE_ERROR');
      return events;
    } finally { await response.dispose(); }
  }
}
