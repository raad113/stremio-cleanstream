const test = require('node:test');
const assert = require('node:assert');
const { displayName } = require('../src/utils/titleInfo');

test('films show their name and year', () => {
  assert.strictEqual(displayName('tt0120338', 'Titanic', 1997), 'Titanic (1997)');
  assert.strictEqual(displayName('tt0120338', 'Titanic', null), 'Titanic');
});

test('episodes show the show, year and episode', () => {
  assert.strictEqual(displayName('tt2401256:1:2', 'The Night Of - S1E2', 2016), 'The Night Of (2016) · S1E2');
  assert.strictEqual(displayName('tt2401256:1:2', null, null), 'Unknown show · S1E2');
});

test('a year already in the name is not repeated', () => {
  assert.strictEqual(displayName('tt1', 'Dune (2021)', 2021), 'Dune (2021)');
});

test('no name at all', () => {
  assert.strictEqual(displayName('tt1', null, null), 'Unknown title');
});
