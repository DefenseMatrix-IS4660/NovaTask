# ZAP hook for the "ZAP DAST" workflow (loaded with --hook).
#
# The front end only calls the signed-in API after a browser sign-in, which ZAP's crawler cannot
# do, so on its own the scan reaches the public pages only. This hook sends one valid request to
# each API route through ZAP when it starts. The routes then sit in ZAP's site tree, the passive
# rules check their responses, and the full scan attacks them with the scan user's token.
#
# DELETE /api/users (delete account) is left out on purpose: it would remove the scan user and
# sign the rest of the scan out.

import json
import os

SEED_FILE = '/zap/wrk/.zap/seed.json'
NO_ID = '0' * 24


def _load_seed():
    try:
        with open(SEED_FILE, encoding='utf-8') as seed_file:
            return json.load(seed_file)
    except (OSError, ValueError):
        return {}


def _routes(seed):
    task_id = seed.get('taskId', NO_ID)
    delete_task_id = seed.get('deleteTaskId', NO_ID)
    notification_id = seed.get('notificationId', NO_ID)
    return [
        # Signed-in routes
        ('GET', '/api/auth/me', None),
        ('GET', '/api/tasks?page=1&limit=20&search=report&status=todo&priority=high&category=general', None),
        ('POST', '/api/tasks', {
            'title': 'ZAP seeded task', 'description': 'Created by the DAST scan',
            'status': 'todo', 'priority': 'medium', 'category': 'general',
        }),
        ('PUT', f'/api/tasks/{task_id}', {'title': 'ZAP updated task', 'status': 'in_progress'}),
        ('POST', '/api/tasks/bulk', {'ids': [task_id], 'action': 'update_status', 'value': 'review'}),
        ('DELETE', f'/api/tasks/{delete_task_id}', None),
        ('GET', '/api/tasks/ai-suggest', None),
        ('PUT', '/api/users/profile', {'name': 'ZAP Scanner'}),
        ('PUT', '/api/users/settings', {'theme': 'dark'}),
        ('PUT', '/api/users/settings/members', {
            'members': [{'name': 'ZAP Teammate', 'email': 'zap.teammate@example.com', 'role': 'member'}],
        }),
        ('GET', '/api/users/activities', None),
        ('GET', '/api/users/notifications', None),
        ('PUT', f'/api/users/notifications/{notification_id}/read', None),
        ('POST', '/api/voice/process', {'transcript': 'show my tasks'}),
        ('POST', f'/api/voice/{NO_ID}/confirm', None),
        ('POST', f'/api/voice/{NO_ID}/cancel', None),
        # Public routes
        ('POST', '/api/auth/register', {'name': 'ZAP Seed', 'email': 'zap.seed@example.com'}),
        ('POST', '/api/auth/login/send-otp', {'email': 'zap.seed@example.com'}),
        ('POST', '/api/auth/login/verify-otp', {'email': 'zap.seed@example.com', 'otp': '123456'}),
        ('POST', '/api/auth/refresh', {}),
    ]


def _raw_request(method, url, host, auth, body):
    data = '' if body is None else json.dumps(body)
    lines = [f'{method} {url} HTTP/1.1', f'Host: {host}', 'Accept: application/json']
    if auth:
        lines.append(f'Authorization: {auth}')
    if body is not None:
        lines.append('Content-Type: application/json')
        lines.append(f'Content-Length: {len(data.encode("utf-8"))}')
    return '\r\n'.join(lines) + '\r\n\r\n' + data


def zap_started(zap, target):
    base = target.rstrip('/')
    host = base.split('://', 1)[-1]
    auth = os.environ.get('ZAP_AUTH_HEADER_VALUE', '')
    print(f'[seed_api] Adding {len(_routes(_load_seed()))} API requests to the site tree')
    for method, path, body in _routes(_load_seed()):
        try:
            messages = zap.core.send_request(
                request=_raw_request(method, base + path, host, auth, body),
                followredirects=False,
            )
            status = messages[0]['responseHeader'].split('\r\n', 1)[0] if messages else 'no response'
        except Exception as error:  # the scan continues even if one request fails
            status = f'not sent ({type(error).__name__})'
        # Logs the method, path and HTTP status line only, never the token or response body
        print(f'[seed_api] {method} {path} -> {status}')
