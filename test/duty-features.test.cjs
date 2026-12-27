'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { configureDutyFeatures, dutyFeaturesEnabled } = require('../src/main/stage2/connection-features.cjs');
const features = 'ConnectionAllowlists,OverrideConnectionAllowlistOriginTrial';

function fixture(enabled = '', disabled = '', ready = false) {
  const values = new Map([['enable-features', enabled], ['disable-features', disabled], ['other', 'unchanged']]);
  const commandLine = {
    getSwitchValue: key => values.get(key) || '',
    removeSwitch: key => values.delete(key),
    appendSwitch(key, value) {
      assert.equal(values.has(key), false);
      values.set(key, value);
    }
  };
  return { isReady: () => ready, values, commandLine };
}

test('ordinary boot installs both features only once', () => {
  const app = fixture();
  configureDutyFeatures(app);
  configureDutyFeatures(app);
  assert.equal(app.values.get('enable-features'), features);
  assert.equal(dutyFeaturesEnabled(app.commandLine), true);
});

test('merge preserves unrelated switches, trials and parameters without repeating an existing feature', () => {
  const existing = 'Other<Study,ConnectionAllowlists,Extra:key/value';
  const app = fixture(existing, 'Disabled<Trial');
  configureDutyFeatures(app);
  assert.equal(app.values.get('enable-features'), existing + ',OverrideConnectionAllowlistOriginTrial');
  assert.equal(app.values.get('disable-features'), 'Disabled<Trial');
  assert.equal(app.values.get('other'), 'unchanged');
  assert.equal(dutyFeaturesEnabled(app.commandLine), true);
});

test('explicit disable wins, including parameterized entries, and never modifies other switches', () => {
  for (const feature of features.split(',')) {
    for (const suffix of ['', '<Study', ':key/value']) {
      const app = fixture(features, 'Other,' + feature + suffix);
      const original = new Map(app.values);
      configureDutyFeatures(app);
      assert.deepEqual(app.values, original);
      assert.equal(dutyFeaturesEnabled(app.commandLine), false);
    }
  }
});

test('late setup cannot make missing features appear enabled', () => {
  const app = fixture('Other', '', true);
  configureDutyFeatures(app);
  assert.equal(app.values.get('enable-features'), 'Other');
  assert.equal(dutyFeaturesEnabled(app.commandLine), false);
});

test('custom parameters on a required feature are preserved without granting access', () => {
  const app = fixture('ConnectionAllowlists:key/value');
  configureDutyFeatures(app);
  assert.equal(app.values.get('enable-features'), 'ConnectionAllowlists:key/value,OverrideConnectionAllowlistOriginTrial');
  assert.equal(dutyFeaturesEnabled(app.commandLine), false);
});
