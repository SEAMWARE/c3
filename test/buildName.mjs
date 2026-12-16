//
// buildName.mjs - Compile's Build (www/js/compile.js, start) under node: the build is named for the choice as it is when
// Build is clicked. A change fetches its command 120 ms later; a Build in between took the earlier choice's name (12-16:
// Profile-guided, Release, Build at once - a Release build named pgo-...)
//
// Copyright 2026 Seamware
// SPDX-License-Identifier: Apache-2.0
//
//   node test/buildName.mjs        "buildName: ok", or what failed (exit 1)
//
import { Compile } from '../www/js/compile.js';

let failed = 0;
const check = (ok, what) => { if (!ok) { failed++; console.log('buildName: FAIL - ' + what); } };

// The page: the elements start() and command() touch
const els = {};
for (const id of ['cp-name', 'cp-exe', 'cp-image', 'cp-cmd', 'cp-build']) els[id] = { value: '', placeholder: '', textContent: '', title: '', disabled: false, classList: { add() {}, remove() {} } };
globalThis.document = { getElementById: (id) => els[id] };

// The backend: POST /api/builds/command names the build for the mode it is given; POST /api/builds is recorded
const started = [];
let commandFails = false;
globalThis.fetch = async (path, init) => {
  const body = JSON.parse(init.body);
  const answer = (status, data) => ({ ok: status < 300, status, text: async () => JSON.stringify(data) });
  if (path === '/api/builds/command') {
    if (commandFails) return answer(400, { title: 'Bad choice' });
    return answer(200, { argv: ['coraine-build', '--' + body.mode, '/builds/' + body.name], name: body.mode + '-20261216-154647' });
  }
  if (path === '/api/builds') { started.push(body); return answer(201, { name: body.name }); }
  return answer(404, {});
};

// A Compile without its constructor: what start() and body() read
function compile(mode, plan) {
  const c = Object.create(Compile.prototype);
  Object.assign(c, {
    choice: { mode, httpServer: 'mhd', features: {}, bridges: {}, workload: '', output: 'binary', imageFile: false },
    plan, stamp: '20261216-154647', cmdTimer: setTimeout(() => {}, 120000),
    caps: { compile: { available: true } }, run: null, source: { blocking: () => null },
    changedFeatures: () => ({}), bridgesArg: () => null, imageOn: () => false,
    open() {}, loadBuilds() {}, showRun() {},
  });
  return c;
}

// Profile-guided, then Release, then Build before the Release command came back: a Release build named release-...
await compile('release', { name: 'pgo-20261216-154647', argv: [] }).start();
check(started.length === 1, `one build started: ${started.length}`);
check(started[0] && started[0].mode === 'release' && started[0].name === 'release-20261216-154647', `a Release named release-...: ${JSON.stringify(started[0])}`);

// The command refused (its error in the command box): no build
started.length = 0;
commandFails = true;
await compile('debug', { name: 'debug-20261216-154647', argv: [] }).start();
check(started.length === 0, `no build when the command is refused: ${JSON.stringify(started)}`);

console.log(failed ? `buildName: ${failed} failed` : 'buildName: ok');
process.exit(failed ? 1 : 0);
