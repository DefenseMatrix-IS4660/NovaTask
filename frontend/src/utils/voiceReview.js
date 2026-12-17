import { z } from 'zod';
import { allowLocalVoiceResult } from './voiceFallback.js';

const navigation = z.object({
  action: z.literal('navigatePage'),
  parameters: z.object({ page: z.enum(['dashboard', 'tasks', 'login', 'register']) }).strict(),
  response: z.string(),
}).strict();

export function checkedFallback(result, signedIn) {
  const parsed = navigation.safeParse(result);
  return allowLocalVoiceResult(parsed.success ? parsed.data : { action: 'none' }, { signedIn });
}

export function reviewText({ operation, parameters: p }) {
  switch (operation) {
    case 'logout': return 'Sign out of NovaTask?';
    case 'deleteTask': return 'Delete task ' + JSON.stringify(p.taskTitle) + '?';
    case 'updateTask': return 'Update ' + JSON.stringify(p.taskTitle) + ' — set ' + p.field + ' to ' + JSON.stringify(p.value) + '?';
    case 'createTask': return 'Create task ' + JSON.stringify(p.title) + ' (' + (p.priority || 'medium') + ', ' +
      (p.category || 'general') + ') with description ' + JSON.stringify(p.description || '') + '?';
    default: throw new Error('Unknown proposal');
  }
}

export function commandBody(text, pending) {
  if (pending?.type === 'edit') {
    const { taskId, taskTitle } = pending;
    return { transcript: text, context: { taskId, taskTitle } };
  }
  if (pending?.type === 'selectTaskToDelete') return { transcript: 'delete task ' + text };
  if (pending?.type === 'selectTaskToEdit') return { transcript: 'edit task ' + text };
  return { transcript: text };
}

export async function submitReview(api, proposal, confirm, logout, refresh) {
  const { pendingId, operation } = proposal;
  if (!/^[a-f0-9]{24}$/i.test(pendingId)) throw new Error('Invalid proposal');
  const path = '/voice/' + pendingId + (confirm ? '/confirm' : '/cancel');
  const { data } = await api.post(path, {}, { timeout: 15000 });
  if (!data?.success) throw new Error('Rejected');
  if (!confirm) return 'Action cancelled.';
  if (operation === 'logout') {
    if (data.action !== 'logout') throw new Error('Logout rejected');
    await logout();
    return 'Signed out.';
  }
  refresh();
  return 'Task change confirmed.';
}

export function watchExpiry(proposal, busy, expire) {
  if (!proposal?.pendingId || busy) return;
  const remaining = Date.parse(proposal.expiresAt) - Date.now();
  const timer = setTimeout(expire, Math.max(0, remaining));
  return () => clearTimeout(timer);
}

export async function decideReview(confirm, {
  api, pendingAction, lock, isAuthenticated, logout, refresh, toast,
  setBusy, setVoiceMessage, setPendingAction, setVoiceState,
}) {
  if (!pendingAction?.pendingId || lock.current || !isAuthenticated) return;
  lock.current = true;
  setBusy(true);
  try {
    const message = await submitReview(api, pendingAction, confirm, logout, refresh);
    setVoiceMessage(message);
    toast.success(message);
  } catch (error) {
    const message = error.response?.status === 410 ? 'Proposal expired or unavailable.'
      : 'Could not verify the result. Check your workspace before trying again.';
    toast.error(message);
    setVoiceMessage(message);
  } finally {
    setPendingAction(null);
    setBusy(false);
    lock.current = false;
    setVoiceState('ready');
  }
}

export function followUpFor({ action, parameters }) {
  const type = {
    askEditDetails: 'edit',
    askSelectTaskToEdit: 'selectTaskToEdit',
    askSelectTaskToDelete: 'selectTaskToDelete',
  }[action];
  return type ? { ...parameters, type } : null;
}
