export type SemesterTerm=1|2|'summer'|'winter';
export interface AcademicSemester {
  year:number;
  term:SemesterTerm;
  source:'learnus'|'course_dates'|'inferred';
}
export interface Course { id: number; name?: string; url: string; semester?:AcademicSemester }
