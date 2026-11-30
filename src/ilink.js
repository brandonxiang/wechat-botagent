import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isRecord } from './validation.js';

/** @typedef {{ token: string, bot_id: string, owner_id: string, base_url: string }} Account */
/** @typedef {Record<string, unknown>} WeChatMessage */
/** @typedef {{ msgs?: WeChatMessage[], get_updates_buf?: string, longpolling_timeout_ms?: number }} Updates */
/** @typedef {{ body?: object, query?: Record<string, string>, signal?: AbortSignal, timeout?: number, fetchImpl: typeof fetch }} RequestOptions */
/** @typedef {{ display: (content: string) => void | Promise<void>, verify: (signal?: AbortSignal) => string | Promise<string>, signal?: AbortSignal, fetchImpl?: typeof fetch }} LoginOptions */

const defaultURL = 'https://ilinkai.weixin.qq.com';
const protocol = { channel_version: '2.4.10', bot_agent: 'wechat-botagent/0.2.0' };
const maxResponseBytes = 8 * 1024 * 1024;

export class SessionExpired extends Error {
  constructor() { super('微信登录已失效，请重新运行 init'); }
}

/** @param {unknown} raw */
export function validateURL(raw) {
  // Reject credentials, non-default ports, query strings and paths before normalization.
  if (typeof raw !== 'string' || !/^https:\/\/(?:[a-z0-9-]+\.)*weixin\.qq\.com\/?$/i.test(raw)) {
    throw new Error('微信 API 地址必须位于 HTTPS weixin.qq.com 域');
  }
  return new URL(raw).origin;
}

/** @param {unknown} a @returns {asserts a is Account} */
export function validateAccount(a) {
  if (!isRecord(a) || typeof a.token !== 'string' || !a.token.trim() || /[\r\n]/.test(a.token) ||
      typeof a.bot_id !== 'string' || !a.bot_id || typeof a.owner_id !== 'string' || !a.owner_id || a.bot_id === a.owner_id) {
    throw new Error('微信凭据或扫码账号 ID 缺失或无效');
  }
  validateURL(a.base_url);
}

/** @param {Record<string, unknown>} body */
function checkResult(body) {
  const { ret = 0, errcode = 0 } = body;
  if (ret === -14 || errcode === -14) throw new SessionExpired();
  if (!Number.isInteger(ret) || !Number.isInteger(errcode)) throw new Error('微信响应无效');
  if (ret !== 0 || errcode !== 0) throw new Error(`微信 API 返回 ret=${ret} errcode=${errcode}`);
  return body;
}

/** @param {Response} response */
async function readJSON(response) {
  let bytes = 0;
  const chunks = [];
  if (!response.body) throw new Error('empty response');
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxResponseBytes) throw new Error('response too large');
    chunks.push(chunk);
  }
  /** @type {unknown} */
  // Node 22 supplies the original JSON token to the reviver for primitive values.
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'), (
    /** @type {string} */ key, /** @type {unknown} */ value, /** @type {{ source: string } | undefined} */ context = undefined,
  ) => key === 'message_id' && typeof value === 'number' && context ? context.source : value);
  if (!isRecord(parsed)) throw new Error('invalid response');
  return parsed;
}

/**
 * @param {string} base
 * @param {string} token
 * @param {string} endpoint
 * @param {RequestOptions} options
 */
async function call(base, token, endpoint, { body, query, signal, timeout = 15_000, fetchImpl }) {
  const deadline = AbortSignal.timeout(timeout);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const url = new URL(`/ilink/bot/${endpoint}`, base);
  if (query) url.search = new URLSearchParams(query).toString();
  /** @type {Record<string, string>} */
  const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(2 << 16 | 4 << 8 | 10) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  let response;
  try {
    response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual', headers,
      body: body === undefined ? undefined : JSON.stringify(body), signal: requestSignal,
    });
  } catch {
    requestSignal.throwIfAborted();
    // Do not include raw fetch errors: they can contain login query parameters.
    throw new Error(`${endpoint}: 微信网络请求失败`);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (token && (response.status === 401 || response.status === 403)) throw new SessionExpired();
    throw new Error(`${endpoint}: 微信 HTTP ${response.status}`);
  }
  let json;
  try {
    json = await readJSON(response);
  } catch {
    requestSignal.throwIfAborted();
    throw new Error(`${endpoint}: 微信响应无效`);
  }
  return checkResult(json);
}

export class ILinkClient {
  #token;
  #base;
  #fetch;

  /** @param {Account} account */
  constructor(account, fetchImpl = fetch) {
    validateAccount(account);
    this.#base = validateURL(account.base_url);
    this.#token = account.token;
    this.#fetch = fetchImpl;
  }

  /** @param {string} cursor @param {number} timeout @param {AbortSignal} [signal] @returns {Promise<Updates>} */
  async poll(cursor, timeout, signal) {
    const updates = await call(this.#base, this.#token, 'getupdates', {
      body: { get_updates_buf: cursor, base_info: protocol }, timeout, signal, fetchImpl: this.#fetch,
    });
    if ((updates.msgs != null && !Array.isArray(updates.msgs)) ||
        (updates.get_updates_buf != null && typeof updates.get_updates_buf !== 'string')) {
      throw new Error('getupdates: 微信响应无效');
    }
    return {
      msgs: Array.isArray(updates.msgs) ? updates.msgs.filter(isRecord) : undefined,
      get_updates_buf: updates.get_updates_buf ?? undefined,
      longpolling_timeout_ms: typeof updates.longpolling_timeout_ms === 'number' ? updates.longpolling_timeout_ms : undefined,
    };
  }

  /** @param {WeChatMessage} msg @param {string} text @param {AbortSignal} [signal] */
  async reply(msg, text, signal) {
    if (typeof msg.from_user_id !== 'string' || !msg.from_user_id || typeof msg.context_token !== 'string' || !msg.context_token || msg.group_id || !text) {
      throw new Error('缺少私聊回复所需字段');
    }
    await call(this.#base, this.#token, 'sendmessage', {
      body: {
        base_info: protocol,
        msg: {
          from_user_id: '', to_user_id: msg.from_user_id, context_token: msg.context_token,
          client_id: `wechat-botagent-${randomUUID()}`, message_type: 2, message_state: 2,
          item_list: [{ type: 1, text_item: { text } }],
        },
      }, signal, fetchImpl: this.#fetch,
    });
  }
}

/** @param {LoginOptions} options @returns {Promise<Account>} */
export async function login({ display, verify, signal, fetchImpl = fetch }) {
  let base = defaultURL;
  const qr = await call(base, '', 'get_bot_qrcode', {
    query: { bot_type: '3' }, body: { local_token_list: [] }, signal, fetchImpl,
  });
  if (typeof qr.qrcode !== 'string' || !qr.qrcode || typeof qr.qrcode_img_content !== 'string' || !qr.qrcode_img_content) {
    throw new Error('微信未返回登录二维码');
  }
  await display(qr.qrcode_img_content);
  /** @type {string | undefined} */
  let code;
  for (;;) {
    signal?.throwIfAborted();
    let status;
    try {
      status = await call(base, '', 'get_qrcode_status', {
        query: { qrcode: qr.qrcode, ...(code ? { verify_code: code } : {}) }, timeout: 35_000, signal, fetchImpl,
      });
    } catch (err) {
      if (signal?.aborted || !(err instanceof Error) || err.name !== 'TimeoutError') throw err;
    }
    if (status) {
      code = undefined;
      switch (status.status) {
        case 'wait': case 'scaned': break;
        case 'scaned_but_redirect':
          base = validateURL(`https://${status.redirect_host}`);
          break;
        case 'need_verifycode':
          code = await verify(signal);
          if (!/^[0-9]{1,16}$/.test(code)) throw new Error('微信验证码必须是数字，请重新运行 init');
          continue;
        case 'confirmed': {
          const account = { token: status.bot_token, bot_id: status.ilink_bot_id, owner_id: status.ilink_user_id, base_url: status.baseurl || base };
          validateAccount(account);
          return account;
        }
        case 'expired': throw new Error('微信二维码已过期，请重新运行 init');
        case 'verify_code_blocked': throw new Error('微信已暂停验证码校验，请稍后重试');
        case 'binded_redirect': throw new Error('微信未签发新凭据（该 Bot 已绑定）；请使用原配置，或在微信解绑后重试');
        default: throw new Error('微信返回了未知的登录状态');
      }
    }
    await sleep(1000, undefined, { signal });
  }
}

/** @param {WeChatMessage} msg */
export function messageText(msg) {
  if (!Array.isArray(msg.item_list)) return '';
  return msg.item_list.filter(isRecord).flatMap(item => {
    if (item.type !== 1 || !isRecord(item.text_item)) return [];
    const { text } = item.text_item;
    return typeof text === 'string' && text.trim() ? [text] : [];
  }).join('\n').trim();
}

/** @param {WeChatMessage} msg */
export function messageKey(msg) {
  const id = msg.message_id;
  if (typeof id === 'string' && /^[0-9]{1,20}$/.test(id) && id !== '0' && BigInt(id) <= 18446744073709551615n) return `message:${id}`;
  return typeof msg.client_id === 'string' && msg.client_id ? `client:${msg.client_id}` : '';
}
