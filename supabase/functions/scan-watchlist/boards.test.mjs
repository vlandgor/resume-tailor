// node --test supabase/functions/scan-watchlist/boards.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromGreenhouse, fromLever, fromAshby, findBoardLinks, slugGuesses, htmlToText, fetchBoard, validSlug } from './boards.js';

test('greenhouse postings (entity-escaped HTML content)', () => {
  const [j] = fromGreenhouse({ jobs: [{
    id: 123, title: 'Senior Unity Engineer', absolute_url: 'https://job-boards.greenhouse.io/acme/jobs/123',
    location: { name: 'Toronto, ON' }, updated_at: '2026-11-20T10:00:00-05:00', first_published: '2026-11-18T09:00:00-05:00',
    content: '&lt;p&gt;Build &amp;amp; ship games.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;C#&lt;/li&gt;&lt;li&gt;Unity&lt;/li&gt;&lt;/ul&gt;',
  }] });
  assert.equal(j.external_id, '123');
  assert.equal(j.location, 'Toronto, ON');
  assert.equal(j.posted_at, '2026-11-18T14:00:00.000Z');
  assert.equal(j.description, 'Build & ship games.\n\n- C#\n- Unity');
});

test('lever postings', () => {
  const [j] = fromLever([{
    id: 'abc-1', text: 'Gameplay Programmer', hostedUrl: 'https://jobs.lever.co/acme/abc-1', createdAt: 1763650000000,
    categories: { location: 'Montreal', team: 'Games' }, workplaceType: 'remote',
    descriptionPlain: 'About the role.', lists: [{ text: 'Requirements', content: '<li>5 years Unity</li>' }], additionalPlain: 'Benefits.',
  }]);
  assert.equal(j.title, 'Gameplay Programmer');
  assert.equal(j.location, 'Montreal · Remote');
  assert.match(j.description, /About the role\.\n\nRequirements\n- 5 years Unity\n\nBenefits\./);
  assert.ok(j.posted_at.startsWith('2025-11-20'));
  assert.deepEqual(fromLever({ error: 'x' }), []);
});

test('ashby postings skip unlisted ones and keep pay', () => {
  const out = fromAshby({ jobs: [
    { id: 'u1', title: 'Engine Programmer', location: 'Remote', isRemote: true, jobUrl: 'https://jobs.ashbyhq.com/acme/u1',
      descriptionPlain: 'Write C++.', publishedAt: '2026-11-01T00:00:00Z', compensation: { compensationTierSummary: '$150K – $190K' } },
    { id: 'u2', title: 'Hidden', isListed: false },
  ] });
  assert.equal(out.length, 1);
  assert.equal(out[0].location, 'Remote');
  assert.equal(out[0].description, 'Compensation: $150K – $190K\n\nWrite C++.');
});

test('finds board links in URLs and careers-page HTML', () => {
  assert.deepEqual(findBoardLinks('https://job-boards.greenhouse.io/discord/jobs/8000'), [{ ats: 'greenhouse', slug: 'discord' }]);
  assert.deepEqual(findBoardLinks('https://boards.greenhouse.io/embed/job_board?for=riotgames&b=x'), [{ ats: 'greenhouse', slug: 'riotgames' }]);
  assert.deepEqual(findBoardLinks('https://jobs.lever.co/kabam/1234-abcd'), [{ ats: 'lever', slug: 'kabam' }]);
  assert.deepEqual(findBoardLinks('https://jobs.ashbyhq.com/Ramp?utm=1'), [{ ats: 'ashby', slug: 'Ramp' }]);
  const html = '<script src="https://boards.greenhouse.io/embed/job_board/js?for=ubisoft"></script><a href="https://jobs.lever.co/ubi">x</a>';
  assert.deepEqual(findBoardLinks(html), [{ ats: 'greenhouse', slug: 'ubisoft' }, { ats: 'lever', slug: 'ubi' }]);
  assert.deepEqual(findBoardLinks('https://example.com/careers'), []);
});

test('slug guesses and validation', () => {
  assert.deepEqual(slugGuesses('Epic Games'), ['epicgames', 'epic-games', 'epic']);
  assert.deepEqual(slugGuesses('Ubisoft'), ['ubisoft']);
  assert.equal(validSlug('../etc'), false);
  assert.equal(validSlug('a/b'), false);
  assert.equal(validSlug('riot-games_1.x'), true);
});

test('htmlToText', () => {
  assert.equal(htmlToText('<p>Hi&nbsp;there</p><p>Line<br>two</p>'), 'Hi there\nLine\ntwo');
});

test('fetchBoard: 404 means no board, Lever falls back to EU', async () => {
  const calls = [];
  const fake = async url => {
    calls.push(url);
    if (url.includes('api.eu.lever.co')) return new Response(JSON.stringify([{ id: '1', text: 'Dev' }]), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  assert.equal(await fetchBoard('greenhouse', 'nope', fake), null);
  const lever = await fetchBoard('lever', 'acme', fake);
  assert.equal(lever.length, 1);
  assert.ok(calls.at(-1).startsWith('https://api.eu.lever.co/v0/postings/acme'));
  await assert.rejects(fetchBoard('greenhouse', '../x', fake), /Invalid/);
});
