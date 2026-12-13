import { LibraryError, requireValue, normalizeSourcePath } from './store.js';
export const API_PATH = '/api/dsh-library';
export const BACKEND_VERSION = '1.0.2';
const USER_ACTIONS = new Set(['snapshot', 'configure', 'create', 'link', 'unlink', 'rename', 'archive', 'restoreLibrary', 'deleteLibrary', 'import', 'exclude', 'trashFile', 'trashAll', 'restoreFile', 'purgeFile', 'emptyTrash', 'sessionScope', 'setSessionScope']);

/** A single application operation shared by UI and safe agent tools. Authority-granting actions stay HTTP-user-only. */
export async function dispatch(store, input) {
  requireValue(input && typeof input === 'object' && !Array.isArray(input) && USER_ACTIONS.has(input.action), 'INVALID_REQUEST', '未知资料库操作。');
  switch (input.action) {
    case 'snapshot': {
      const snapshot = await store.snapshot();
      // Advertise the running handler's ability, not just the on-disk package/client.
      // A local-link reload can leave a different store/handler generation alive.
      return { ...snapshot, backendVersion: BACKEND_VERSION, capabilities: { ...snapshot.capabilities, trashAll: USER_ACTIONS.has('trashAll') && typeof store.trashAll === 'function', deleteLibrary: USER_ACTIONS.has('deleteLibrary') && typeof store.deleteLibrary === 'function' } };
    }
    case 'configure': return store.configure(input);
    case 'create': return store.create(input);
    case 'link': return store.link(input);
    case 'unlink': case 'rename': case 'archive': case 'restoreLibrary': return store.update(input);
    case 'import': return store.importFile(input);
    case 'exclude': case 'trashFile': case 'restoreFile': return store.fileAction(input);
    case 'trashAll':
      requireValue(typeof store.trashAll === 'function', 'BACKEND_UPDATE_REQUIRED', '批量回收后端尚未完整加载。请完整退出 DSH（包括托盘后台进程）后重新启动并刷新页面，不要删除资料目录。');
      return store.trashAll(input);
    case 'purgeFile': return store.purgeFile(input);
    case 'emptyTrash': return store.emptyTrash(input);
    case 'deleteLibrary':
      requireValue(typeof store.deleteLibrary === 'function', 'BACKEND_UPDATE_REQUIRED', '删除资料库后端尚未完整加载。请完整退出 DSH（包括托盘后台进程）后重新启动并刷新页面，不要手动删除资料目录。');
      return store.deleteLibrary(input);
    case 'sessionScope': return store.scope(input.sessionId);
    case 'setSessionScope': return store.setScope(input);
    default: throw new LibraryError('INVALID_REQUEST', '未知资料库操作。');
  }
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

function isUserPeer(connection, headers, peer) {
  if (!peer) return false;
  if (peer.id != null && peer.id === connection.browserPeer?.id) return true; // Legacy Host.
  if (peer.principal?.kind !== 'owner') return false;
  // On new Hosts API cookies also authenticate as owner. Select only Desktop and
  // Web-login credentials and let DSH authenticate them again; shape alone grants nothing.
  const cookies = (headers.get('cookie') || '').split(';').map(part => part.trim()).filter(part =>
    /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/u.test(part) ||
    /^dsh-auth-[A-Za-z0-9_-]{43}=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u.test(part));
  if (cookies.length === 0) return false;
  const loginHeaders = new Headers({ cookie: cookies.join('; ') });
  for (const name of ['host', 'origin', 'sec-fetch-site']) if (headers.has(name)) loginHeaders.set(name, headers.get(name));
  const login = connection.admit({ headers: loginHeaders });
  return peer.id != null && !('rejection' in login) && login.peer?.id === peer.id;
}

// The shared /api channel already enforces Host, Origin and owner admission.
// Desktop forwards only its own credential. Verify it independently with the
// Host provider, never treating a cookie name or an API owner as proof of login.
function verifyUser(headers, connection, authentication) {
  const cookie = headers.get('cookie');
  if (authentication && /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/u.test(cookie || '')) {
    const result = authentication.authenticate({ headers: { host: headers.get('host'), cookie } });
    if ('rejection' in result) return result;
    return { user: result.peer?.principal?.kind === 'owner' && !result.peer.signal?.aborted };
  }
  const admission = connection.admit({ headers });
  if ('rejection' in admission) return admission;
  return { user: isUserPeer(connection, headers, admission.peer) };
}

function diagnostic(error, stage) {
  // No request contents, exception messages, stack paths or user data in responses.
  const kind = error instanceof TypeError ? 'TYPE' : error instanceof ReferenceError ? 'REF' : error instanceof RangeError ? 'RANGE' : 'ERR';
  const location = String(error?.stack || '').split('\n').slice(1).map(line => line.match(/[/\\](http|store)\.js:(\d+):\d+\)?$/)).find(Boolean);
  const code = `LIB-${stage}-${kind}${location ? `-${location[1]}:${location[2]}` : ''}`;
  return { code, message: `资料库${({ AUTH: '登录校验', SCOPE: '会话范围读取', LIST: '列表读取', BODY: '请求解析', ACTION: '操作', OUTPUT: '结果生成' })[stage]}失败（${code}）。` };
}

/** Runs inside DSH's authenticated shared Fetch channel, never an unauthenticated custom server. */
export function createFetchHandler(store, connection, authentication) {
  return async request => {
    let stage = 'AUTH';
    try {
      const admission = verifyUser(request.headers, connection, authentication);
      if ('rejection' in admission) return json(admission.rejection, { ok: false, error: { code: 'UNAUTHENTICATED', message: '请从已登录的 DSH 界面使用资料库。' } });
      // API peers / model-side HTTP tools cannot grant themselves library access.
      if (!admission.user) return json(403, { ok: false, error: { code: 'USER_ONLY', message: '资料库管理和授权仅对已登录的 DSH 界面开放。' } });
      stage = 'BODY';
      // Desktop read path: no upload stream. Never dispatch an arbitrary action from GET.
      if (request.method === 'GET' && request.headers.get('X-DSH-Library') === '1') {
        const action = request.headers.get('X-DSH-Library-Action');
        if (action === 'snapshot') {
          stage = 'LIST';
          const value = await dispatch(store, { action });
          stage = 'OUTPUT';
          return json(200, { ok: true, value });
        }
        if (action === 'sessionScope') {
          let sessionId;
          try { sessionId = decodeURIComponent(request.headers.get('X-DSH-Library-Session') || ''); }
          catch { throw new LibraryError('INVALID_SESSION', '会话标识不正确。'); }
          requireValue(sessionId.length > 0 && sessionId.length <= 200, 'INVALID_SESSION', '会话标识不正确。');
          stage = 'SCOPE';
          const value = await dispatch(store, { action, sessionId });
          stage = 'OUTPUT';
          return json(200, { ok: true, value });
        }
      }
      if (request.method !== 'POST') return json(405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '该操作需要 POST。' } });
      const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
      const binary = contentType === 'application/octet-stream';
      requireValue(request.headers.get('X-DSH-Library') === '1' && (binary || contentType === 'application/json'), 'INVALID_REQUEST', '请求格式不正确。');
      let upload;
      if (binary) {
        const header = (key, max, required = true) => {
          const value = request.headers.get(key);
          requireValue((!required && value === null) || (typeof value === 'string' && value.length > 0 && value.length <= max), 'INVALID_HEADER', '上传请求头缺失或过长。');
          return value;
        };
        requireValue(header('X-DSH-Library-Action', 32) === 'import', 'INVALID_REQUEST', '二进制请求仅支持 import。');
        const libraryId = header('X-DSH-Library-Id', 160);
        requireValue(/^[a-zA-Z0-9_-]{1,160}$/.test(libraryId), 'INVALID_HEADER', '资料库标识不正确。');
        const decode = value => {
          try { return decodeURIComponent(value); }
          catch { throw new LibraryError('INVALID_HEADER', '上传请求头 URL 编码不正确。'); }
        };
        const name = decode(header('X-DSH-Library-Name', 2160));
        requireValue(name.length > 0 && name.length <= 240 && name === name.trim() && !/[\\/:\x00-\x1f\x7f-\x9f]/.test(name) && name !== '.' && name !== '..', 'INVALID_NAME', '文件名不正确。');
        const source = header('X-DSH-Library-Source-Path', 9216, false);
        upload = { libraryId, name, sourcePath: normalizeSourcePath(source === null ? undefined : decode(source), name) };
      }
      // No CORS headers; both encodings share authenticated browser-only admission.
      const limit = binary ? store.maxFileBytes() : 15 * 1024 * 1024;
      const length = Number(request.headers.get('Content-Length') || 0);
      requireValue(Number.isFinite(length) && length >= 0 && length <= limit, 'REQUEST_TOO_LARGE', '请求过大。');
      const reader = request.body?.getReader(); const chunks = []; let size = 0;
      if (reader) { try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; requireValue(size <= (binary ? Math.min(limit, store.maxFileBytes()) : limit), 'REQUEST_TOO_LARGE', '请求过大。'); chunks.push(part.value); } } finally { await reader.cancel().catch(() => {}); } }
      const bytes = Buffer.concat(chunks, size);
      let value;
      stage = 'ACTION';
      if (binary) value = await store.importBytes({ ...upload, bytes });
      else {
        const input = JSON.parse(bytes.toString('utf8'));
        requireValue(input?.action === 'import' || size <= 256 * 1024, 'REQUEST_TOO_LARGE', '管理请求过大。');
        if (input?.action === 'download') {
          const original = await store.original(input);
          return new Response(original.bytes, { status: 200, headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(original.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())}`,
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          } });
        }
        if (input?.action === 'sessionScope') stage = 'SCOPE';
        if (input?.action === 'snapshot') stage = 'LIST';
        value = await dispatch(store, input);
      }
      stage = 'OUTPUT';
      return json(200, { ok: true, value });
    } catch (error) {
      if (error instanceof LibraryError) return json(['REQUEST_TOO_LARGE', 'FILE_TOO_LARGE'].includes(error.code) ? 413 : 400, { ok: false, error: { code: error.code, message: error.message } });
      if (error instanceof SyntaxError && stage === 'ACTION') return json(400, { ok: false, error: { code: 'INVALID_JSON', message: '请求格式不正确。' } });
      return json(500, { ok: false, error: diagnostic(error, stage) });
    }
  };
}
