// R3 / ISP-03 3.6 (SR3.9): when the browser's own parser may stand in for the voice API.
// It never calls the API or Gemini, and only page navigation runs locally.

export const SIGN_IN_PROMPT = 'Please sign in to use Nova.';
export const OFFLINE_PROMPT = 'Nova cannot reach the server right now. Only page navigation works.';

// Browser keyword parser, used only while the API is unavailable or before sign-in
export const parseVoiceCommandLocally = (text) => {
  const query = text.toLowerCase().trim();

  if (query.includes('open dashboard') || query.includes('go to dashboard')) {
    return { action: 'navigatePage', parameters: { page: 'dashboard' }, response: 'Confirming. Navigating to dashboard.' };
  }
  if (query.includes('open tasks') || query.includes('go to tasks') || query.includes('show tasks') || query.includes('my task') || query.includes('my tasks')) {
    return { action: 'navigatePage', parameters: { page: 'tasks' }, response: 'Confirming. Opening your task manager.' };
  }
  if (query.includes('go to login') || query.includes('open login') || query.includes('login page') || query.includes('sign in')) {
    return { action: 'navigatePage', parameters: { page: 'login' }, response: 'Confirming. Redirecting to sign in.' };
  }
  if (query.includes('create account') || query.includes('sign up') || query.includes('go to register')) {
    return { action: 'navigatePage', parameters: { page: 'register' }, response: 'Confirming. Redirecting to registration.' };
  }
  if (query.includes('login with google') || query.includes('continue with google') || query.includes('sign in with google')) {
    return { action: 'loginOAuth', parameters: { provider: 'google' }, response: 'Confirming. Logging in with Google.' };
  }
  if (query.includes('logout') || query.includes('log out')) {
    return { action: 'logout', parameters: {}, response: 'Confirming. Logging out of your workspace.' };
  }

  return {
    action: 'none',
    parameters: {},
    response: "I recognized your transcript, but that command doesn't map to a workspace tool. Try saying 'Open Tasks' or 'Create Task [Title]'."
  };
};

// The API is unavailable only when there is no response or a 5xx error.
// HTTP 400, 401 and 429 are the server's decisions and are shown to the user instead.
export const isVoiceApiUnavailable = (error) => !error?.response || error.response.status >= 500;

export const voiceApiErrorMessage = (error) => {
  const status = error?.response?.status;
  if (status === 429) {
    return error.response.data?.error || 'Voice assistant limit reached. Please try again later.';
  }
  if (status === 401) {
    return SIGN_IN_PROMPT;
  }
  if (status === 400) {
    return error.response.data?.error || 'Nova could not process that request.';
  }
  return 'Error processing voice query.';
};

// Keeps a local parser result only if the browser may run it: navigation while signed in,
// or opening the login or registration page before sign-in. Anything else, such as the
// parser's logout or Google sign-in, is replaced by a message.
export const allowLocalVoiceResult = (parsed, { signedIn }) => {
  if (parsed.action !== 'navigatePage') {
    return { action: 'none', parameters: {}, response: signedIn ? OFFLINE_PROMPT : SIGN_IN_PROMPT };
  }
  if (!signedIn && !['login', 'register'].includes(parsed.parameters.page)) {
    return { action: 'none', parameters: {}, response: SIGN_IN_PROMPT };
  }
  return parsed;
};
