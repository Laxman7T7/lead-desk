import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('bug 1: digest includes late-night (post-midnight IST) leads even when server TZ is UTC', () => {
  const script = `
    import { openDb, migrate } from './server/db.js';
    import { createMailer } from './server/lib/mailer.js';
    import { runDigest } from './server/lib/digest.js';
    const db = openDb(':memory:');
    migrate(db);
    // 00:30 AM IST on 2026-12-24 is 2026-12-23T19:00:00.000Z
    db.prepare("INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)")
      .run('Night Owl', 'night@mail.example', 'Late enquiry', 'sales', '2026-12-23T19:00:00.000Z');
    // Digest runs at 9:00 AM IST on 2026-12-25 -> 2026-12-25T03:30:00.000Z (covers 2026-12-24 IST)
    const res = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2026-12-25T03:30:00.000Z'));
    if (res.count !== 1) {
      console.error('Expected 1 lead, got', res.count, res);
      process.exit(1);
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'UTC' },
  });
});

test('bug 2: leads today counter persists across separate app instances', async () => {
  const { createApp } = await import('../server/app.js');
  const { createMailer } = await import('../server/lib/mailer.js');
  const t1 = await startTestServer();
  await t1.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });

  // Simulate a second Lambda instance sharing the same database
  const app2 = createApp({ db: t1.db, mailer: createMailer(t1.db, { delayMs: 0 }) });
  const server2 = await new Promise((resolve) => {
    const s = app2.listen(0, () => resolve(s));
  });
  const res = await fetch(`http://127.0.0.1:${server2.address().port}/api/stats`).then((r) => r.json());
  await new Promise((r) => server2.close(r));
  await t1.close();

  assert.equal(res.leadsToday, 1);
});

test('bug 3: listing leads uses a constant number of queries (no N+1)', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  for (let i = 0; i < 30; i++) {
    t.db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales');
  }

  let prepareCalls = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (...args) => {
    prepareCalls += 1;
    return origPrepare(...args);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  await t.close();

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 30);
  assert.ok(prepareCalls <= 3, `Expected <= 3 DB queries, got ${prepareCalls}`);
});

test('bug 4: manager can only see leads in their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Quote', team: 'sales' },
  });
  const acc = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
  });

  const listRes = await t.request('/api/leads', { userId: 2 });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.length, 1);
  assert.equal(listRes.body[0].team, 'sales');

  const detailRes = await t.request(`/api/leads/${acc.body.id}`, { userId: 2 });
  assert.equal(detailRes.status, 404);
  await t.close();
});

test('bug 5: notes created before migration 003 retain their text', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const lead = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Lead', email: 'l@mail.example', message: 'Hi' },
  });
  // Simulate pre-003 note row (only body populated, content is NULL)
  t.db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(lead.body.id, 1, 'Called client');

  const res = await t.request(`/api/leads/${lead.body.id}`, { userId: 1 });
  await t.close();

  assert.equal(res.status, 200);
  assert.equal(res.body.notes.length, 1);
  assert.equal(res.body.notes[0].text, 'Called client');
});

test('bug 6: duplicate submission_id creates only one lead and sends only one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tap',
    email: 'double@mail.example',
    message: 'Please call',
    submission_id: 'sub-123-abc',
  };

  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.ok([200, 201].includes(r1.status));
  assert.ok([200, 201].includes(r2.status));
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
