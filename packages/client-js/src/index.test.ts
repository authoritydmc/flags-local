import assert from 'node:assert/strict';
import * as http from 'node:http';
import { FlagsLocalClient } from './index';

const flags = [
  { id: 'new-ui', name: 'New UI', enabled: true, environments: { development: true, production: false } },
  { id: 'beta-only', name: 'Beta', enabled: true, environments: {}, rules: [{ attribute: 'tier', operator: 'equals', value: 'beta' }] },
];

async function main(): Promise<void> {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/flags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(flags));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;

  try {
    const client = new FlagsLocalClient({
      baseUrl: `http://127.0.0.1:${port}`,
      environment: 'production',
      autoStream: false,
      defaultFlags: { 'new-ui': false },
    });
    assert.equal(client.isEnabled('missing'), false);
    assert.equal(client.isEnabled('missing', {}, true), true);

    let notified = false;
    client.onChange(() => { notified = true; });
    await client.fetchFlags();

    assert.equal(notified, true);
    assert.equal(client.isEnabled('new-ui'), false, 'production environment disables flag');
    assert.equal(client.isEnabled('beta-only', { attributes: { tier: 'beta' } }), true);
    assert.equal(client.isEnabled('beta-only', { attributes: { tier: 'free' } }), false);
    client.close();
    console.log('client-js tests passed');
  } finally {
    server.close();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
