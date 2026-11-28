// node --test supabase/functions/job-search/sources.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromHimalayas, fromAdzuna, readProfile, scorePrompt, parseScores, dealbreakerHit, iso, adzunaUrl, himalayasUrl } from './sources.js';

test('himalayas jobs', () => {
  const [j] = fromHimalayas({ jobs: [{
    guid: 'https://himalayas.app/companies/acme/jobs/unity-dev', title: 'Unity Developer', companyName: 'Acme',
    locationRestrictions: ['Canada', 'United States'], description: '<p>Ship <b>mobile</b> games</p>',
    minSalary: 110000, maxSalary: 140000, currency: 'USD', salaryPeriod: 'Year',
    pubDate: 1764000000, expiryDate: 1767000000, applicationLink: 'https://himalayas.app/apply/1',
  }, { title: 'no id' }] });
  assert.equal(j.source, 'himalayas');
  assert.equal(j.company_name, 'Acme');
  assert.equal(j.location, 'Remote · Canada, United States');
  assert.equal(j.description, 'Ship mobile games');
  assert.equal(j.salary, 'USD 110K–140K / year');
  assert.equal(j.url, 'https://himalayas.app/apply/1');
  assert.ok(j.posted_at.startsWith('2025-11-24'));
  assert.equal(fromHimalayas({}).length, 0);
  const [wide] = fromHimalayas({ jobs: [{ guid: 'g', locationRestrictions: ['A', 'B', 'C', 'D', 'Canada'], minSalary: 90000, currency: 'USD', salaryPeriod: 'annual' }] });
  assert.equal(wide.location, 'Remote · 5 countries');
  assert.equal(wide.salary, 'USD 90K / year');
});

test('adzuna jobs', () => {
  const [j] = fromAdzuna({ results: [{
    id: '5012', title: '<strong>Senior</strong> Unity Developer', description: 'We need a Unity dev…',
    redirect_url: 'https://www.adzuna.ca/land/ad/5012', created: '2026-11-20T12:00:00Z',
    company: { display_name: 'Studio X' }, location: { display_name: 'Toronto, Ontario' }, salary_min: 95000, salary_max: 120000,
  }] }, 'CAD');
  assert.equal(j.title, 'Senior Unity Developer');
  assert.equal(j.salary, 'CAD 95K–120K / year');
  assert.equal(j.location, 'Toronto, Ontario');
  assert.match(adzunaUrl({ appId: 'a', appKey: 'b', country: 'CA', role: 'unity developer', where: 'Toronto' }),
    /^https:\/\/api\.adzuna\.com\/v1\/api\/jobs\/ca\/search\/1\?app_id=a&app_key=b&what=unity%20developer&where=Toronto/);
  assert.equal(himalayasUrl('c++ engine', 'CA'), 'https://himalayas.app/jobs/api/search?q=c%2B%2B%20engine&country=CA&sort=recent');
});

test('profile defaults and limits', () => {
  const p = readProfile({ roles: 'a, b, c, d, e, f', locations: ' Toronto ,Barrie', dealbreakers: 'gambling, crypto' });
  assert.equal(p.roles.length, 5);
  assert.deepEqual(p.locations, ['Toronto', 'Barrie']);
  assert.equal(p.country, 'CA');
  assert.equal(p.remote, true);
  assert.equal(readProfile({ remote: false }).remote, false);
});

test('score prompt and parsing', () => {
  const prompt = scorePrompt({ resume: 'Unity dev 6y', profile: { roles: 'Unity Developer', locations: 'Toronto' },
    leads: [{ title: 'A', company_name: 'X', location: 'Remote', description: 'desc' }, { title: 'B', description: '' }] });
  assert.match(prompt, /<job id="j1">[\s\S]*Title: A[\s\S]*<job id="j2">/);
  assert.match(prompt, /Target roles: Unity Developer/);
  const out = parseScores('Here you go: {"results":[{"id":"j1","score":88.6,"reason":"Strong Unity fit"},{"id":"j9","score":50},{"id":"j2","score":140}]}', 2);
  assert.deepEqual(out, [{ index: 0, score: 89, reason: 'Strong Unity fit' }, { index: 1, score: 100, reason: '' }]);
  assert.deepEqual(parseScores('not json', 2), []);
});

test('dealbreakers and dates', () => {
  assert.equal(dealbreakerHit({ title: 'Slots Game Developer', company_name: 'Big Casino' }, { dealbreakers: 'casino, crypto' }), 'casino');
  assert.equal(dealbreakerHit({ title: 'Unity Dev', company_name: 'Acme' }, { dealbreakers: 'casino' }), null);
  assert.equal(iso(1764000000), iso(1764000000000));
  assert.equal(iso('nope'), null);
});
