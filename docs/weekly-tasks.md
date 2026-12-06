# LearnUs weekly task discovery

`learnus_get_weekly_tasks({courseId?:string,from?:string,to?:string,includeCompleted?:boolean})` calls the overview with `includeLearning:true`. The default range starts today in Asia/Seoul and includes the date 14 days later. Confirmed unsubmitted assignments due earlier in the current week are also included, starting on Monday. Explicit dates take precedence. When the response is trimmed, confirmed unsubmitted assignments remain included. Assignment, learning, and scheduled activity rows carry a display course name when LearnUs supplies one.

`truncatedSections` lists sections that reached an item limit, along with each limit, the count returned, and the count omitted when known. For example, returning 10 of 12 resources reports an omission count of 2. `warningDetails` includes the `cmid`, `courseId` and reason for each `ASSIGNMENT_DATE_UNRECOGNIZED` warning.

Completed assignments, resources, and videos in `learning.completed` are included by default (`includeCompleted: true`). Set `includeCompleted: false` to hide them. Assignments and resources retain classifications. Announcements are informational, and calendar entries describe the schedule. Existing source limits, date coverage and partial-failure warnings also apply.

Weekly results are fresh for two minutes. A stored result for the exact range and options can be returned for up to five minutes with `cachedAt` and `stale: true` while a background request revalidates it. Set `refresh: true` to read fresh sources. Weekly announcements use board listings and article dates where required, with the same date and activity evidence as overview.

## Discovery metadata

Weekly tasks is the primary entry point for explicit LearnUs/런어스 weekly coursework planning. Overview remains the configurable broad summary; upcoming is calendar/deadline only; learning overview is video/attendance only; assignment is specific detail; files is material discovery/download.

Server instructions prefer LearnUs MCP over browser/computer control for explicit or established LearnUs coursework. Data queries authenticate internally when configured. auth_status is diagnostic-only and is not a prerequisite. Browser/computer control is an explicit unsupported-operation or required-interaction fallback, such as AUTH_CHALLENGE_REQUIRED. Read-only tools declare readOnlyHint and idempotentHint; download retains its local-file side-effect semantics. Metadata expresses guidance, not a guarantee of host-model routing.

## Static routing expectations / manual Host tests

| User message | Expected selection |
| --- | --- |
| LearnUs에서 이번 주 해야 할 일 정리해줘 | learnus_get_weekly_tasks |
| 런어스 이번 주 할 일 알려줘 | learnus_get_weekly_tasks |
| 이번 주 출석해야 할 영상 있어? | weekly_tasks or learning_overview |
| LearnUs 공지만 보여줘 | learnus_list_announcements |
| 이 과제 상세 알려줘 | learnus_get_assignment with established assignment identity |
| 이번 주 해야 할 일 정리해줘 | No unsupported preference for LearnUs without academic context |

Actual LLM selection and answer quality: NOT_AUTOMATICALLY_VERIFIED. Refresh the Host's tool discovery/session after restarting the server, then run the messages above and inspect which tool is chosen first.

## Synthetic stdio evaluation

`npm run evaluate:mcp` measures the MCP client → stdio server → service path with synthetic network responses. The table records the 0.2.0 baseline. [Request counts for 0.2.1](performance.md)

| Scenario | Network requests | MCP response bytes |
| --- | ---: | ---: |
| Weekly cold | 7 | 1647 |
| Weekly warm | 0 | 1647 |
| Equivalent overview with learning, cold | 7 | 1647 |
| Weekly after equivalent overview | 0 | 1647 |
| Three concurrent weekly calls | 7 total | 1647 per call |

Three weekly calls coalesce 12 underlying loads, peak concurrency 2. The basic overview remains 5 cold / 0 warm requests and 1005 bytes. Learning inclusion uses the existing course-context and completion reads; the wrapper adds none beyond that equivalent overview. The evaluation checks request-count equivalence and warm cache reuse. Timings are synthetic and are not a production latency guarantee. Actual authenticated evaluation: NOT RUN in this environment.
