/**
 * fetchUrl must apply the host allowlist to every redirect hop, not only to
 * the first URL: otherwise an allowed host that answers 302 hands the fetch to
 * any host at all.
 */
process.env.DATABRICKS_API_KEY = process.env.DATABRICKS_API_KEY || 'test-key';
process.env.DATABRICKS_API_BASE = process.env.DATABRICKS_API_BASE || 'http://test.com';

const assert = require('node:assert/strict');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');
const config = require('../src/config');
const { fetchUrl } = require('../src/tools/web-search-exec');

function listen(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
}

describe('fetchUrl redirect allowlist', () => {
  let allowed;
  let blocked;
  let allowedPort;
  let blockedPort;
  let savedWebSearch;

  before(async () => {
    blocked = http.createServer((req, res) => res.end('SECRET from a host outside the allowlist'));
    blockedPort = await listen(blocked, 'localhost');
    allowed = http.createServer((req, res) => {
      if (req.url === '/hop') {
        res.writeHead(302, { location: `http://127.0.0.1:${allowedPort}/final` }).end();
      } else if (req.url === '/final') {
        res.end('allowed content');
      } else {
        res.writeHead(302, { location: `http://localhost:${blockedPort}/secret` }).end();
      }
    });
    allowedPort = await listen(allowed, '127.0.0.1');
    savedWebSearch = config.webSearch;
    config.webSearch = { ...savedWebSearch, allowAllHosts: false, allowedHosts: ['127.0.0.1'] };
  });

  after(() => {
    config.webSearch = savedWebSearch;
    allowed.close();
    blocked.close();
  });

  it('refuses a redirect to a host that is not allowed', async () => {
    const result = await fetchUrl(`http://127.0.0.1:${allowedPort}/start`);
    assert.equal(result.content, undefined);
    assert.match(result.error, /not in allowedHosts/);
  });

  it('still follows a redirect that stays on an allowed host', async () => {
    const result = await fetchUrl(`http://127.0.0.1:${allowedPort}/hop`);
    assert.equal(result.status, 200);
    assert.equal(result.content, 'allowed content');
  });
});
