'use strict';

const required = ['ConnectionAllowlists', 'OverrideConnectionAllowlistOriginTrial'];

function names(commandLine, key) {
  // Keep the original value intact, including field trials and parameters.
  return commandLine.getSwitchValue(key).split(',').map(item => item.split(/[<:]/, 1)[0].trim());
}

function configureDutyFeatures(app) {
  const { commandLine } = app;
  const disabled = names(commandLine, 'disable-features');
  if (app.isReady() || required.some(name => disabled.includes(name))) return;
  const enabled = names(commandLine, 'enable-features');
  const missing = required.filter(name => !enabled.includes(name));
  if (!missing.length) return;
  const existing = commandLine.getSwitchValue('enable-features');
  commandLine.removeSwitch('enable-features');
  commandLine.appendSwitch('enable-features', [existing, ...missing].filter(Boolean).join(','));
}

function dutyFeaturesEnabled(commandLine) {
  // Only accept the original, unqualified switches for the security check.
  const enabled = commandLine.getSwitchValue('enable-features').split(',');
  const disabled = names(commandLine, 'disable-features');
  return required.every(name => enabled.includes(name) && !disabled.includes(name));
}

module.exports = { configureDutyFeatures, dutyFeaturesEnabled };
