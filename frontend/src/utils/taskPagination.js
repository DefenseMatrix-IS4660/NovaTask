export const MAX_SEARCH_LENGTH = 100;
export const TASK_PAGE_SIZE = 50;
export const MAX_TASK_PAGES = 200;

export function buildTaskQueryParams(filters = {}, page = 1) {
  const params = { page, limit: TASK_PAGE_SIZE };

  if (typeof filters.search === 'string') {
    const trimmed = filters.search.trim().slice(0, MAX_SEARCH_LENGTH);
    if (trimmed) {
      params.search = trimmed;
    }
  }
  if (filters.status && filters.status !== 'all') {
    params.status = filters.status;
  }
  if (filters.priority && filters.priority !== 'all') {
    params.priority = filters.priority;
  }
  if (filters.category && filters.category !== 'all') {
    params.category = filters.category;
  }

  return params;
}

export async function fetchAllTasks(
  apiClient,
  filters = {},
  { signal, maxPages = MAX_TASK_PAGES } = {}
) {
  const tasks = [];
  let page = 1;
  let totalPages = 1;
  const pageCap = Number.isInteger(maxPages) && maxPages >= 1 ? maxPages : MAX_TASK_PAGES;

  do {
    const params = buildTaskQueryParams(filters, page);
    const res = await apiClient.get('/tasks', signal ? { params, signal } : { params });
    const payload = res?.data || {};
    const pageTasks = Array.isArray(payload.data) ? payload.data : [];
    if (pageTasks.length === 0) {
      break;
    }
    tasks.push(...pageTasks);

    if (typeof payload.totalPages === 'number' && payload.totalPages >= 1) {
      totalPages = payload.totalPages;
    } else if (typeof payload.total === 'number' && typeof payload.limit === 'number' && payload.limit > 0) {
      totalPages = Math.max(1, Math.ceil(payload.total / payload.limit));
    } else if (pageTasks.length === TASK_PAGE_SIZE) {
      totalPages = page + 1;
    } else {
      totalPages = page;
    }

    page += 1;
  } while (page <= totalPages && page <= pageCap);

  return tasks;
}
