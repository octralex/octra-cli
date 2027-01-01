import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
export const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
export function mockPinnedHttp(t, handler) {
  t.mock.method(dns.promises, 'lookup', PUBLIC_DNS);
  const intercept = (url, opts, cb) => {
    const req = new EventEmitter();
    const chunks = [];
    req.write = d => chunks.push(Buffer.from(d));
    req.destroy = () => {};
    req.end = d => {
      if (d !== undefined && d !== null) chunks.push(Buffer.from(d));
      const body = Buffer.concat(chunks).toString('utf8');
      Promise.resolve(handler(String(url), { method: opts.method, headers: opts.headers, body }))
        .then(async reply => {
          const res = new EventEmitter();
          res.statusCode = reply.status ?? (reply.ok === false ? 500 : 200);
          res.headers = Object.fromEntries(reply.headers?.entries?.() || []);
          res.destroy = () => {};
          res.resume = () => {};
          cb(res);
          const payload =
            typeof reply.arrayBuffer === 'function'
              ? Buffer.from(await reply.arrayBuffer())
              : typeof reply.text === 'function'
                ? Buffer.from(await reply.text(), 'utf8')
                : Buffer.from(JSON.stringify(await reply.json()), 'utf8');
          res.emit('data', payload);
          res.emit('end');
        })
        .catch(err => req.emit('error', err));
    };
    return req;
  };
  t.mock.method(https, 'request', intercept);
  t.mock.method(http, 'request', intercept);
}
