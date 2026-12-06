import { it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EnvironmentCredentialProvider } from '../src/auth/CredentialProvider.js';
import { PlaywrightAuthManager } from '../src/auth/PlaywrightAuthManager.js';
import { LearnUsClient } from '../src/client/LearnUsClient.js';
import { LearnUsError } from '../src/errors.js';
import { createServer } from '../src/tools/index.js';
import { checkIntegration, integrationFailure, mcpError } from './support/integration.js';

const enabled = process.env.LEARNUS_INTEGRATION === '1' && !!process.env.LEARNUS_ID && !!process.env.LEARNUS_PASSWORD;
it.skipIf(!enabled)('checks release read-only shapes in one real session, accepting absent entities', async () => {
  const auth = new PlaywrightAuthManager(new EnvironmentCredentialProvider());
  const server = createServer(new LearnUsClient(auth));
  const client = new Client({ name: 'release-check', version: '1' });
  let checkpoint = 'setup';
  const check = (condition: boolean, field: string) => checkIntegration(condition, `${checkpoint}/${field}`);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    checkpoint = name;
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
    const blocks = response.content as { type: string; text?: string }[] | undefined;
    const text = blocks?.find(block => block.type === 'text')?.text;
    if (response.isError) throw mcpError(text);
    let value;
    try { value = JSON.parse(text ?? ''); }
    catch { throw new LearnUsError('PARSE_ERROR'); }
    check(!!value && typeof value === 'object' && !Array.isArray(value), 'response_shape');
    check(Array.isArray(value.warnings ?? []), 'warnings_shape');
    check(!(value.warnings ?? []).some((warning: string) => /STRUCTURE_UNRECOGNIZED|UNAVAILABLE/.test(warning)), 'warnings');
    return value;
  };
  try {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    checkpoint = 'authenticate';
    await auth.ensureAuthenticated();
    const generation = auth.session.generation;
    const context = await auth.session.getDataContext();
    const courses = await call('learnus_list_courses');
    check(Array.isArray(courses.courses), 'courses');
    const weekly = await call('learnus_get_weekly_tasks');
    check(!!weekly.range && Array.isArray(weekly.warnings), 'weekly_summary');
    const notifications = await call('learnus_list_notifications');
    check(Array.isArray(notifications.items), 'items');
    if (courses.courses.length) {
      const courseId = String(courses.courses[0].id);
      const course = await call('learnus_get_course', { courseId });
      check(Array.isArray(course.activities), 'activities');
      const assignment = course.activities.find((activity: { type: string }) => activity.type === 'assign');
      if (assignment) {
        const detail = await call('learnus_get_assignment', { cmid: assignment.id });
        check(detail.cmid === assignment.id, 'cmid');
      }
      const announcements = await call('learnus_list_announcements', { courseId });
      check(Array.isArray(announcements.items), 'items');
      const item = announcements.items[0];
      if (item?.moduleId) {
        const detail = await call('learnus_get_announcement', { moduleId: item.moduleId, articleId: item.id });
        check(!!detail.item, 'item');
      }
      const upcoming = await call('learnus_upcoming', { from: weekly.range.from, to: weekly.range.to, courseId });
      check(Array.isArray(upcoming.events), 'events');
      const files = await call('learnus_list_files', { courseId });
      check(Array.isArray(files.items), 'items');
      const learning = await call('learnus_get_learning_overview', { courseId });
      check(Array.isArray(learning.requiredIncomplete), 'requiredIncomplete');
    }
    checkpoint = 'session';
    check(auth.session.generation === generation && await auth.session.getDataContext() === context, 'reused');
  } catch (error) {
    throw new Error(integrationFailure('RELEASE', checkpoint, error, auth.loginDiagnostics));
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await auth.close();
  }
}, 600000);
