import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  MAX_SEARCH_LENGTH,
  MAX_TASK_PAGES,
  TASK_PAGE_SIZE,
  buildTaskQueryParams,
  fetchAllTasks,
} from '../src/utils/taskPagination.js';

describe('R5 / ISP-05 Frontend Task Pagination and Search', () => {
  test('buildTaskQueryParams trims and clamps search to 100 chars and strips "all" filters', () => {
    const longSearch = `  ${'a'.repeat(150)}  `;
    assert.deepEqual(
      buildTaskQueryParams({ search: longSearch, status: 'all', priority: 'high', category: 'all' }, 2),
      { page: 2, limit: TASK_PAGE_SIZE, search: 'a'.repeat(MAX_SEARCH_LENGTH), priority: 'high' }
    );

    assert.deepEqual(buildTaskQueryParams({ search: '   ', status: 'todo', category: 'design' }), {
      page: 1,
      limit: TASK_PAGE_SIZE,
      status: 'todo',
      category: 'design',
    });
  });

  test('fetchAllTasks requests further pages until totalPages are fetched', async () => {
    const calls = [];
    const mockApi = {
      async get(url, config) {
        calls.push({ url, config });
        const page = config.params.page;
        return {
          data: {
            data: [{ _id: `t${page}_1` }, { _id: `t${page}_2` }],
            totalPages: 3,
          },
        };
      },
    };

    const controller = new AbortController();
    const tasks = await fetchAllTasks(mockApi, { search: 'sprint' }, { signal: controller.signal });

    assert.equal(tasks.length, 6);
    assert.deepEqual(
      calls.map((c) => c.config.params),
      [
        { page: 1, limit: 50, search: 'sprint' },
        { page: 2, limit: 50, search: 'sprint' },
        { page: 3, limit: 50, search: 'sprint' },
      ]
    );
    assert.equal(calls[0].config.signal, controller.signal);
  });

  test('fetchAllTasks handles total/limit fallback and full-page fallback without infinite loops', async () => {
    let pageCalls = 0;
    const totalBasedApi = {
      async get(_url, { params }) {
        pageCalls += 1;
        return {
          data: {
            data: [{ _id: `item-${params.page}` }],
            total: 100,
            limit: 50,
          },
        };
      },
    };

    const totalTasks = await fetchAllTasks(totalBasedApi);
    assert.equal(pageCalls, 2);
    assert.deepEqual(totalTasks, [{ _id: 'item-1' }, { _id: 'item-2' }]);

    const fullPageApi = {
      async get(_url, { params }) {
        if (params.page === 1) {
          return { data: { data: Array.from({ length: TASK_PAGE_SIZE }, (_, i) => ({ _id: `p1-${i}` })) } };
        }
        return { data: { data: [{ _id: 'p2-0' }] } };
      },
    };

    const fullPageTasks = await fetchAllTasks(fullPageApi);
    assert.equal(fullPageTasks.length, TASK_PAGE_SIZE + 1);
  });

  test('fetchAllTasks stops at MAX_TASK_PAGES on a server that never ends and stops on empty pages', async () => {
    let neverEndingCalls = 0;
    const neverEndingServer = {
      async get(_url, { params }) {
        neverEndingCalls += 1;
        return {
          data: {
            data: [{ _id: `endless-${params.page}` }],
            totalPages: 999999,
          },
        };
      },
    };

    const cappedTasks = await fetchAllTasks(neverEndingServer);
    assert.equal(neverEndingCalls, MAX_TASK_PAGES);
    assert.equal(cappedTasks.length, MAX_TASK_PAGES);

    let emptyNextCalls = 0;
    const emptySecondPageServer = {
      async get(_url, { params }) {
        emptyNextCalls += 1;
        if (params.page === 1) {
          return { data: { data: [{ _id: 'only-item' }], totalPages: 10 } };
        }
        return { data: { data: [], totalPages: 10 } };
      },
    };

    const partialTasks = await fetchAllTasks(emptySecondPageServer);
    assert.equal(emptyNextCalls, 2);
    assert.deepEqual(partialTasks, [{ _id: 'only-item' }]);
  });

  test('TasksPage and DashboardPage use fetchAllTasks and VoiceContext does not load /tasks', () => {
    const readSrc = (rel) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

    const tasksPage = readSrc('pages/TasksPage.jsx');
    const dashboardPage = readSrc('pages/DashboardPage.jsx');
    const voiceContext = readSrc('contexts/VoiceContext.jsx');

    assert.match(tasksPage, /fetchAllTasks/);
    assert.doesNotMatch(tasksPage, /api\.get\(['"]\/tasks['"]\)/);
    assert.match(dashboardPage, /fetchAllTasks/);
    assert.doesNotMatch(dashboardPage, /api\.get\(['"]\/tasks['"]\)/);
    assert.doesNotMatch(voiceContext, /api\.get\(['"]\/tasks['"]/);
  });
});
