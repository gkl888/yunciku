/** 采购词库数据同步与用户认证 API */
const OWNER = 'gkl888';
const REPO = 'yunciku';
const BRANCH = 'main';
const DATA_FILE = 'data.json';
const USERS_FILE = 'users.json';

async function githubFetch(path, options = {}, env) {
    const res = await fetch(`https://api.github.com${path}`, {
        ...options,
        headers: {
            'Authorization': `token ${env.GITHUB_TOKEN}`,
            'User-Agent': 'QClaw-Cloudflare-Pages-Function',
            'Accept': 'application/vnd.github.v3+json',
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data };
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
}

function bearer(request) {
    return (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
}

function isAdminRequest(request, env) {
    const token = bearer(request);
    return Boolean(token && env.SYNC_PASSWORD && token === env.SYNC_PASSWORD);
}

function decodeBase64Text(content) {
    const binary = atob(content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}

function encodeBase64Json(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

async function readUsers(env) {
    const res = await githubFetch(`/repos/${OWNER}/${REPO}/contents/${USERS_FILE}?ref=${BRANCH}`, {}, env);
    if (!res.ok) return { users: {}, sha: null };
    return { users: JSON.parse(decodeBase64Text(res.data.content)), sha: res.data.sha };
}

async function writeUsers(users, sha, message, env) {
    return githubFetch(`/repos/${OWNER}/${REPO}/contents/${USERS_FILE}`, {
        method: 'PUT',
        body: JSON.stringify({ message, content: encodeBase64Json(users), branch: BRANCH, ...(sha ? { sha } : {}) })
    }, env);
}

function legacyHashPassword(password) {
    let hash = 0;
    for (let i = 0; i < password.length; i++) {
        hash = ((hash << 5) - hash) + password.charCodeAt(i);
        hash = hash & hash;
    }
    return 'hash_' + Math.abs(hash).toString(16);
}

async function hashPassword(password) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
    return 'sha256$' + Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyPassword(password, stored) {
    if (typeof stored !== 'string') return false;
    if (stored.startsWith('sha256$')) {
        const candidate = await hashPassword(password);
        if (candidate.length !== stored.length) return false;
        let diff = 0;
        for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ stored.charCodeAt(i);
        return diff === 0;
    }
    return legacyHashPassword(password) === stored;
}

function publicUser(user) {
    if (!user) return null;
    return {
        username: user.username,
        realname: user.realname || user.username,
        nickname: user.nickname || user.realname || user.username,
        isAdmin: Boolean(user.isAdmin),
        status: user.status || 'approved'
    };
}

async function readBody(request) {
    try { return await request.clone().json(); } catch { return null; }
}

async function handleGetData(context) {
    try {
        const res = await githubFetch(`/repos/${OWNER}/${REPO}/contents/${DATA_FILE}?ref=${BRANCH}`, {}, context.env);
        if (!res.ok) return jsonResponse({ error: 'Failed to fetch data from GitHub' }, 502);
        return new Response(decodeBase64Text(res.data.content), {
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'X-Source': 'github-api',
                'X-SHA': res.data.sha.substring(0, 7)
            }
        });
    } catch (e) {
        return jsonResponse({ error: 'Failed to fetch data', detail: e.message }, 500);
    }
}

async function handleGetUsers(context) {
    if (!isAdminRequest(context.request, context.env)) return jsonResponse({ error: 'Unauthorized' }, 401);
    const { users, sha } = await readUsers(context.env);
    return jsonResponse({ users, sha, version: Date.now() });
}

async function handleMe(context) {
    if (!isAdminRequest(context.request, context.env)) return jsonResponse({ error: 'Unauthorized' }, 401);
    const username = new URL(context.request.url).searchParams.get('username') || '';
    const { users } = await readUsers(context.env);
    const user = users[username];
    if (!user || user.status !== 'approved') return jsonResponse({ error: '账号不存在或未通过审核' }, 403);
    return jsonResponse({ user: publicUser(user) });
}

async function handleLogin(context) {
    const body = await readBody(context.request);
    if (!body) return jsonResponse({ error: 'Invalid JSON body' }, 400);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!username || !password) return jsonResponse({ error: '请输入用户名和密码' }, 400);
    const { users } = await readUsers(context.env);
    const user = users[username];
    if (!user) return jsonResponse({ error: '用户名不存在' }, 404);
    if (!(await verifyPassword(password, user.password))) return jsonResponse({ error: '密码错误' }, 401);
    if (!user.isAdmin && user.status !== 'approved') {
        return jsonResponse({ error: user.status === 'pending' ? '账号待审核，请等待管理员批准' : '账号申请已被拒绝，请联系管理员' }, 403);
    }
    return jsonResponse({ success: true, user: publicUser(user) });
}

async function handleRegister(context) {
    const body = await readBody(context.request);
    if (!body) return jsonResponse({ error: 'Invalid JSON body' }, 400);
    const username = String(body.username || '').trim();
    const realname = String(body.realname || '').trim();
    const password = String(body.password || '');
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return jsonResponse({ error: '用户名需3-20位字母、数字或下划线' }, 400);
    if (password.length < 6) return jsonResponse({ error: '密码至少6位字符' }, 400);
    const { users, sha } = await readUsers(context.env);
    if (users[username]) return jsonResponse({ error: '用户名已被注册' }, 409);
    users[username] = { username, realname: realname || username, password: await hashPassword(password), createdAt: Date.now(), isAdmin: false, status: 'pending' };
    const res = await writeUsers(users, sha, `register: ${username} registered`, context.env);
    if (!res.ok) return jsonResponse({ error: '注册同步失败，请稍后重试' }, 502);
    return jsonResponse({ success: true, message: '注册成功，请等待管理员审核' });
}

async function handleUpdateUsers(context) {
    if (!isAdminRequest(context.request, context.env)) return jsonResponse({ error: 'Unauthorized — 请检查同步密码' }, 401);
    const body = await readBody(context.request);
    if (!body || !body.usersData || typeof body.usersData !== 'object' || Array.isArray(body.usersData)) return jsonResponse({ error: '用户数据格式错误' }, 400);
    const { users, sha } = await readUsers(context.env);
    const next = {};
    for (const [username, incoming] of Object.entries(body.usersData)) {
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) continue;
        const current = users[username];
        next[username] = {
            ...current,
            ...incoming,
            username,
            isAdmin: username === 'admin' || Boolean(current?.isAdmin) || Boolean(incoming.isAdmin),
            status: incoming.status || current?.status || 'pending',
            password: incoming.password || current?.password
        };
    }
    // 管理员账号不可被旧页面遗漏或删除。
    if (users.admin) next.admin = { ...users.admin, ...(next.admin || {}), username: 'admin', isAdmin: true, status: 'approved' };
    const res = await writeUsers(next, sha, 'user_update: admin updated users', context.env);
    if (!res.ok) return jsonResponse({ error: '用户数据同步失败' }, 502);
    return jsonResponse({ success: true, message: '用户数据已同步到云端' });
}

async function handleKeywordSync(context) {
    if (!isAdminRequest(context.request, context.env)) return jsonResponse({ error: 'Unauthorized — 请检查同步密码' }, 401);
    const body = await readBody(context.request);
    if (!body || !body.data) return jsonResponse({ error: 'Missing data field' }, 400);
    const shaRes = await githubFetch(`/repos/${OWNER}/${REPO}/contents/${DATA_FILE}?ref=${BRANCH}`, {}, context.env);
    const res = await githubFetch(`/repos/${OWNER}/${REPO}/contents/${DATA_FILE}`, {
        method: 'PUT',
        body: JSON.stringify({
            message: body.message || 'sync: keyword data update',
            content: encodeBase64Json(body.data), branch: BRANCH,
            ...(shaRes.ok && shaRes.data.sha ? { sha: shaRes.data.sha } : {})
        })
    }, context.env);
    if (!res.ok) return jsonResponse({ error: 'GitHub push failed' }, 502);
    return jsonResponse({ success: true, sha: res.data.content.sha.substring(0, 7), message: '已同步到 GitHub' });
}

export async function onRequest(context) {
    const url = new URL(context.request.url);
    if (context.request.method === 'GET') {
        if (url.searchParams.get('action') === 'me') return handleMe(context);
        if (url.searchParams.get('type') === 'users') return handleGetUsers(context);
        return handleGetData(context);
    }
    if (context.request.method === 'POST') {
        const body = await readBody(context.request);
        const action = body?.action || (isAdminRequest(context.request, context.env) ? 'update' : 'register');
        if (action === 'login') return handleLogin(context);
        if (action === 'register') return handleRegister(context);
        if (action === 'update_users' || action === 'update') return handleUpdateUsers(context);
        if (action === 'keyword_sync') return handleKeywordSync(context);
        return jsonResponse({ error: 'Unknown action' }, 400);
    }
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
}
