import type { ActivityAvailability, VideoEvidence } from './Learning.js';
export type QuizCompletionReason = 'QUIZ_VIEW_UNAVAILABLE' | 'QUIZ_ATTEMPT_SUMMARY_NOT_FOUND' | 'QUIZ_ATTEMPT_SUMMARY_EMPTY' | 'QUIZ_ATTEMPT_STATE_UNRECOGNIZED';
export interface Activity extends ActivityAvailability, VideoEvidence { id?: number; name?: string; type: 'assign' | 'quiz' | 'ubboard' | 'vod' | 'unknown'; module?: string; url?: string; completionState?:import('../parser/completion.js').CompletionState;
  instanceId?:number;systemAvailableFrom?:string;systemAvailableUntil?:string;contentLengthSeconds?:number;completionBasis?:'quiz_attempt';
  state?:'not_yet_available'|'scheduled_unknown_open'|'completed'|'incomplete'|'unknown';
  availabilityReason?:'QUIZ_OPEN_TIME_NOT_FOUND'|'QUIZ_VIEW_UNAVAILABLE'|'SECTION_VOD_OPEN_TIMES_CONFLICT';
  completionReason?:QuizCompletionReason;
}
