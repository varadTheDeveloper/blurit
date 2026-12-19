import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import { TextDecoder } from 'node:util';

const DOMAIN = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
const LOCAL = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const PATH = /^\/relay\/(?:v4\/(?:introductions|identity)|v2\/snapshot\/[A-Za-z0-9_-]{43}|v4\/delta\/[A-Za-z0-9_-]{43}\/(0|[1-9][0-9]*))$/;
const SPECIAL = /(?:^|\.)(?:localhost|local|internal|invalid|test|example|onion|arpa|home|lan|alt|example\.(?:com|net|org))$/;
const JSON_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;

export function isPublicIPv4(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);

  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (
      (b === 0 && (c === 0 || c === 2)) ||
      (b === 31 && c === 196) ||
      (b === 52 && c === 193) ||
      (b === 88 && c === 99) ||
      b === 168 ||
      (b === 175 && c === 48)
    )) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function destination(base, local) {
  if (typeof base !== 'string' || base.length > 261) {
    throw new TypeError('Invalid relay origin');
  }

  if (local) {
    const match = LOCAL.exec(base);
    if (!match || match[0] !== base || Number(match[1]) > 65535) {
      throw new TypeError('Invalid local relay origin');
    }
    return { hostname: '127.0.0.1', port: Number(match[1]) };
  }

  const match = DOMAIN.exec(base);
  if (!match || match[0] !== base || match[1].length > 253 ||
      SPECIAL.test(match[1]) || new URL(base).origin !== base) {
    throw new TypeError('Invalid public relay origin');
  }
  return { hostname: match[1], port: 443 };
}

function validateHeaders(response, limit) {
  if (response.statusCode !== 200) {
    throw new Error(`Unexpected HTTP status ${response.statusCode}`);
  }

  const headers = response.headersDistinct;
  const types = headers['content-type'];
  if (types?.length !== 1 || !JSON_TYPE.test(types[0])) {
    throw new Error('Expected application/json');
  }

  const encoding = headers['content-encoding'];
  if (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity')) {
    throw new Error('Unsupported content encoding');
  }

  const transfer = headers['transfer-encoding'];
  if (transfer && (transfer.length !== 1 || transfer[0].toLowerCase() !== 'chunked')) {
    throw new Error('Unsupported transfer encoding');
  }

  const lengths = headers['content-length'];
  if (!lengths) return undefined;
  if (transfer || lengths.length !== 1 || !/^(?:0|[1-9][0-9]*)$/.test(lengths[0])) {
    throw new Error('Invalid content length');
  }

  const length = Number(lengths[0]);
  if (length > limit) throw new Error('Response too large');
  return length;
}

export async function getJSON(base, path, {
  local = false,
  limit = 65536,
  timeout = 5000,
  post, expectedIP
} = {}) {
  if (typeof local !== 'boolean' ||
      !Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) {
    throw new TypeError('Invalid outbound options');
  }

  const { hostname, port } = destination(base, local);
  const link = path === '/relay/v3/link';
  const match = typeof path === 'string' && path.length <= 96 && PATH.exec(path);
  if (link ? local : (!match || match[0] !== path || post !== undefined ||
      (match[1] !== undefined && !Number.isSafeInteger(Number(match[1]))))) {
    throw new TypeError('Invalid relay path');
  }
  if (expectedIP !== undefined && (local || !isPublicIPv4(expectedIP))) {
    throw new TypeError('Invalid peer address');
  }
  const body = post === undefined ? null : Buffer.from(JSON.stringify(post));
  if (body && body.length > 4096) throw Error('Link request too large');

  return new Promise((resolve, reject) => {
    const deadline = performance.now() + timeout;
    let request;
    let response;
    let settled = false;
    const timer = setTimeout(expire, timeout);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        response?.destroy();
        request?.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    }

    function expire() {
      finish(new Error('Outbound request timed out'));
    }

    function expired() {
      if (!settled && performance.now() >= deadline) expire();
      return settled;
    }

    async function start() {
      let address = hostname;
      if (!local) {
        const answers = await dns.lookup(hostname, { family: 4, all: true });
        if (expired()) return;
        if (!Array.isArray(answers) || answers.length === 0 ||
            !answers.every(answer => answer?.family === 4 && isPublicIPv4(answer.address))) {
          throw new Error('Unsafe or missing public IPv4 address');
        }
        if (expectedIP && !answers.some(a => a.address === expectedIP)) {
          throw Error('Peer address mismatch');
        }
        address = expectedIP || answers[0].address;
      }

      if (expired()) return;
      const transport = local ? http : https;
      request = transport.request({
        hostname,
        port,
        path,
        method: body ? 'POST' : 'GET',
        agent: false,
        family: 4,
        autoSelectFamily: false,
        maxHeaderSize: 16384,
        insecureHTTPParser: false,
        headers: {
          Accept: 'application/json',
          ...(body ? {'Content-Type':'application/json', 'Content-Length':body.length} : {}),
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
        ...(!local && {
          servername: hostname,
          rejectUnauthorized: true,
          lookup(name, options, callback) {
            if (name !== hostname) {
              callback(new Error('Unexpected lookup hostname'));
            } else if (options.all) {
              callback(null, [{ address, family: 4 }]);
            } else {
              callback(null, address, 4);
            }
          },
        }),
      }, incoming => {
        response = incoming;
        incoming.on('error', finish);
        incoming.on('aborted', () => finish(new Error('Incomplete response')));
        if (expired()) {
          incoming.destroy();
          return;
        }

        let expected;
        try {
          expected = validateHeaders(incoming, limit);
        } catch (error) {
          finish(error);
          return;
        }

        const chunks = [];
        let size = 0;
        incoming.on('data', chunk => {
          if (expired()) return;
          size += chunk.length;
          if (size > limit) {
            finish(new Error('Response too large'));
            return;
          }
          chunks.push(chunk);
        });

        incoming.on('end', () => {
          if (expired()) return;
          if (!incoming.complete || (expected !== undefined && size !== expected)) {
            finish(new Error('Incomplete response'));
            return;
          }
          try {
            const bytes = Buffer.concat(chunks, size);
            const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            const value = JSON.parse(text);
            if (!expired()) finish(null, value);
          } catch (error) {
            finish(error);
          }
        });
      });

      request.on('error', finish);
      request.on('upgrade', (_incoming, socket) => {
        socket.destroy();
        finish(new Error('Unexpected protocol upgrade'));
      });
      request.end(body);
    }

    start().catch(finish);
  });
}
