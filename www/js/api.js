//
// api.js - the c3 backend's API
//
// Copyright 2026 Seamware
// SPDX-License-Identifier: Apache-2.0
//
import { t } from './i18n.js';

async function json(response) {
  const text = await response.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { title: t('Not JSON'), detail: text.slice(0, 300) }; }
}

async function call(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const data = await json(response);
  if (!response.ok) {
    const error = new Error((data && (data.detail || data.title)) || ('HTTP ' + response.status));
    error.status = response.status;
    throw error;
  }
  return data;
}

export const status       = () => call('GET', '/api/status');
export const config       = () => call('GET', '/api/config');
export const brokerTouch  = (url, name) => call('POST', '/api/brokers', name ? { url, name } : { url });
export const brokerForget = (url) => call('DELETE', '/api/brokers', { url });
export const uiSet        = (ui) => call('PUT', '/api/ui', ui);
export const brokerTypes  = (url, types, tenant = '') => call('PUT', '/api/brokers/types', tenant ? { url, types, tenant } : { url, types });
export const brokerConnect = (url, patch) => call('PUT', '/api/brokers/connect', { url, ...patch });
export const demo          = (name) => call('GET', '/api/demos/' + encodeURIComponent(name));
export const trimmedSave   = (broker, name) => call('POST', '/api/run/trimmed', { broker, name });   // saved here, then deleted on the broker

//
// The brokers' access tokens - kept by the backend (creds.c); the page learns where one comes from and its
// last characters, never the token
//
export const brokerTokens      = () => call('GET', '/api/brokers/tokens');
export const brokerTokenSet    = (url, token, remember) => call('PUT', '/api/brokers/token', { url, token, remember });
export const brokerTokenForget = (url) => call('DELETE', '/api/brokers/token', { url });

//
// The headers of a broker's own - sent with every request to it; a secret one's value stays in the backend
// (the page gets its last characters), and given back without a value it keeps the one it has
//
export const brokerHeaders       = () => call('GET', '/api/brokers/headers');
export const brokerHeadersSet    = (url, headers, remember) => call('PUT', '/api/brokers/headers', { url, headers, remember });
export const brokerHeadersForget = (url) => call('DELETE', '/api/brokers/headers', { url });

//
// Logging in to a broker's OpenID provider (oidc.c): how - kept in c3.json - and the sessions, whose tokens
// stay in the backend
//
export const brokerLoginSet = (url, login) => call('PUT', '/api/brokers/login', { url, ...login });
export const oidcStart      = (url, login) => call('POST', '/api/oidc/start', { url, ...login });
export const oidcSessions   = () => call('GET', '/api/oidc/sessions');
export const oidcLogout     = (url) => call('DELETE', '/api/oidc/session', { url });

//
// The tenant each broker is worked on in - every request to it through the proxy carries it
//
const tenants = new Map();
export function setTenant(broker, tenant) {
  if (tenant) tenants.set(broker, tenant); else tenants.delete(broker);
}

//
// The map's downloaded areas
//
export const maps         = () => call('GET', '/api/maps');
export const mapsEstimate = (bbox, maxzoom) => call('POST', '/api/maps/estimate', { bbox, maxzoom });
export const mapsDownload = (name, bbox, maxzoom) => call('POST', '/api/maps/download', { name, bbox, maxzoom });
export const mapsProgress = () => call('GET', '/api/maps/download');
export const mapsCancel   = () => call('DELETE', '/api/maps/download');
export const mapsDelete   = (id) => call('DELETE', '/api/maps/areas', { id });

//
// Compile: what this machine can do, the feature switches, the builds (compile.c); the choice and the
// presets (c3.json)
//
export const capabilities        = () => call('GET', '/api/capabilities');
export const compileFeatures     = () => call('GET', '/api/compile/features');
export const compileChoice       = (choice) => call('PUT', '/api/compile/choice', choice);
export const compilePresetSave   = (preset) => call('PUT', '/api/compile/presets', preset);
export const compilePresetDelete = (name) => call('DELETE', '/api/compile/presets', { name });
export const buildCommand        = (body) => call('POST', '/api/builds/command', body);
export const buildStart          = (body) => call('POST', '/api/builds', body);
export const builds              = () => call('GET', '/api/builds');
export const build               = (name) => call('GET', '/api/builds/' + encodeURIComponent(name));
export const buildDelete         = (name) => call('DELETE', '/api/builds/' + encodeURIComponent(name));

//
// Compile's source: the coraine-dev package or a directory of git clones (c3.json), the repositories a build
// from the clones needs, cloning a missing one (sources.c)
//
export const compileSource       = (source) => call('PUT', '/api/compile/source', source);
export const compileRepos        = (bridgeRepos, fetch) => call('GET', '/api/compile/repos?bridges=' + encodeURIComponent(bridgeRepos.join(',')) + (fetch ? '&fetch=1' : ''));
export const compileRepoRef      = (repo, ref) => call('PUT', '/api/compile/repos/ref', { repo, ref });
export const compileRepoPath     = (repo, path) => call('PUT', '/api/compile/repos/path', { repo, path });
export const cloneStart          = (repo) => call('POST', '/api/compile/clone', { repo });
export const clones              = () => call('GET', '/api/compile/clone');
export const compileDirs         = (path) => call('GET', '/api/compile/dirs' + (path ? '?path=' + encodeURIComponent(path) : ''));

//
// answered - when each broker last answered a request (status below 500, through the proxy): a page that talks to
// it anyway (metrics, log lines, Explore's queries) is proof it is there - answeredWithin spares the /version
// checks (Explore's lost-broker watch, Operate's probe) a request of their own
//
const answered = new Map();
const lived = (broker, status, reached) => { if (reached && status > 0 && status < 500) answered.set(broker.replace(/\/+$/, ''), Date.now()); };
export const answeredWithin = (broker, ms) => Date.now() - (answered.get(broker.replace(/\/+$/, '')) || 0) < ms;

//
// brokerGet - a GET to the broker, through the backend's proxy
//
// pathAndQuery starts with /ngsi-ld/, or is /version or /admin/tenants; the broker's tenant (setTenant)
// goes with it as NGSILD-Tenant, its token the backend adds. The answer:
//   { ok, status, headers, body, reached }
// reached is false when the backend could not reach the broker at all (the proxy's own 502); body is
// the parsed JSON, or null. 'tenant' given: that tenant instead ('' the default one) - corCep's rules tenant.
//
export async function brokerGet(broker, pathAndQuery, tenant) {
  let response;
  try {
    const headers = { 'X-C3-Broker': broker };
    if (tenant !== undefined) { if (tenant) headers['NGSILD-Tenant'] = tenant; } else if (tenants.has(broker)) headers['NGSILD-Tenant'] = tenants.get(broker);
    response = await fetch('/api/proxy' + pathAndQuery, { headers });
  } catch (e) {
    return { ok: false, status: 0, headers: new Headers(), body: { title: t('c3 backend not reachable'), detail: String(e.message || e) }, reached: false };
  }
  const body = await json(response);
  const reached = !(body && body.broker === false);
  lived(broker, response.status, reached);
  return { ok: response.ok, status: response.status, headers: response.headers, body, reached };
}

//
// brokerText - brokerGet for an answer that is not JSON (/admin/metrics, Prometheus text): { ok, status,
// text, reached }
//
export async function brokerText(broker, pathAndQuery) {
  let response;
  try {
    const headers = { 'X-C3-Broker': broker };
    if (tenants.has(broker)) headers['NGSILD-Tenant'] = tenants.get(broker);
    response = await fetch('/api/proxy' + pathAndQuery, { headers });
  } catch (e) {
    return { ok: false, status: 0, text: '', reached: false };
  }
  const text = await response.text();
  let reached = true;
  if (!response.ok) { try { reached = JSON.parse(text).broker !== false; } catch { /* the broker's own error */ } }
  lived(broker, response.status, reached);
  return { ok: response.ok, status: response.status, text, reached };
}

//
// Run: brokers started here and the services they use (run.c)
//
const runName = (name) => encodeURIComponent(name);
export const run              = () => call('GET', '/api/run');
export const runSources       = () => call('GET', '/api/run/sources');
export const runImages        = () => call('GET', '/api/run/images');
export const runImage         = (ref) => call('GET', '/api/run/image?ref=' + encodeURIComponent(ref));   // an image's --version: { here, version }
export const runOptions       = (from, src, database, troe) => call('GET', '/api/run/options?' + new URLSearchParams({ from, src, database, troe }));   // its -u and -U
export const runCommand       = (def) => call('POST', '/api/run/command', def);
export const runStart         = (def) => call('POST', '/api/run/brokers', def);
export const runStartKept     = (name) => call('POST', '/api/run/brokers/' + runName(name) + '/start');
export const runStop          = (name) => call('POST', '/api/run/brokers/' + runName(name) + '/stop');
export const runExternal      = (port) => call('GET', '/api/run/external?port=' + port);            // a broker c3 did not start: {running, recorded}
export const runExternalStop  = (port) => call('POST', '/api/run/external/stop?port=' + port);      // SIGTERM to it
export const runForget        = (name, data) => call('DELETE', '/api/run/brokers/' + runName(name) + (data ? '?data=true' : ''));
export const runServiceStop   = (container) => call('POST', '/api/run/services/' + runName(container) + '/stop');
export const runContainer     = (name, action) => call('POST', '/api/run/containers/' + runName(name) + '/' + action);   // start | stop: any container here
export const runContainerLog  = (name) => call('GET', '/api/run/containers/' + runName(name) + '/log');                // {log}: its last 500 lines
export const runVolumeDelete  = (volume) => call('DELETE', '/api/run/volumes/' + runName(volume));
export const runDdsDiscover   = (def) => call('POST', '/api/run/dds/discover', def);     // what its DDS domain announces (a few seconds)
export const runDdsFiles      = () => call('GET', '/api/run/dds/files');                // the DDS configuration written, and its mapping
export const runDdsFilesWrite = (mapping) => call('POST', '/api/run/dds/files', mapping); // the DDS configuration from a mapping
export const runOpcuaDiscover   = (def) => call('POST', '/api/run/opcua/discover', def);     // the OPC UA server's address space (a few seconds)
export const runAasDiscover     = (def) => call('POST', '/api/run/aas/discover', def);       // the AAS server's shells, submodels and models (a few seconds)
export const runOpcuaFiles      = () => call('GET', '/api/run/opcua/files');                // the OPC UA configuration written, and its mapping
export const runOpcuaFilesWrite = (mapping) => call('POST', '/api/run/opcua/files', mapping); // the OPC UA configuration from a mapping
export const runMigrate        = () => call('GET', '/api/run/migrate');                    // the readers here, the migration that runs or ran
export const runMigrateTarget  = (name) => call('GET', '/api/run/migrate/target?name=' + encodeURIComponent(name));   // {hasData}
export const runMigrateScan    = (ask) => call('POST', '/api/run/migrate/scan', ask);      // Orion: the scan; Orion-LD: a check (an export)
export const runMigrateStart   = (ask) => call('POST', '/api/run/migrate/start', ask);     // the migration - 202

//
// The Dashboard: WireCloud in containers of c3's (run.c, "The Dashboard")
//
export const dashboard      = () => call('GET', '/api/run/dashboard');
export const dashboardStart = () => call('POST', '/api/run/dashboard/start');
export const dashboardStop  = () => call('POST', '/api/run/dashboard/stop');
export const dashboardSettings = (settings) => call('PUT', '/api/run/dashboard/settings', settings);   // {widgetsWrite}
export const dashboardResetPassword = () => call('POST', '/api/run/dashboard/reset-password');   // admin gets c3's password
export const dashboardLogin = () => call('POST', '/api/run/dashboard/login');   // WireCloud's session cookies on the answer
export async function dashboardLog() {                                           // the log's last 64 KiB, as text
  const response = await fetch('/api/run/dashboard/log', { headers: { Range: 'bytes=-65536' } });
  if (!response.ok && response.status !== 206) throw new Error('HTTP ' + response.status);
  return response.text();
}

//
// brokerWrite - a POST, PATCH, PUT or DELETE to the broker's entities, through the backend's proxy
//
// pathAndQuery starts with /ngsi-ld/v1/entities; 'body' (an object, or undefined) is sent as JSON - with
// 'contentType' (application/json by default; application/merge-patch+json for a merge). The answer as
// brokerGet's, with 'location' (a create's Location). 'tenant' as brokerGet's.
//
export async function brokerWrite(broker, method, pathAndQuery, body, contentType = 'application/json', tenant) {
  let response;
  try {
    const headers = { 'X-C3-Broker': broker };
    if (tenant !== undefined) { if (tenant) headers['NGSILD-Tenant'] = tenant; } else if (tenants.has(broker)) headers['NGSILD-Tenant'] = tenants.get(broker);
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = contentType;
      init.body = JSON.stringify(body);
    }
    response = await fetch('/api/proxy' + pathAndQuery, init);
  } catch (e) {
    return { ok: false, status: 0, headers: new Headers(), body: { title: t('c3 backend not reachable'), detail: String(e.message || e) }, reached: false, location: null };
  }
  const data = await json(response);
  const reached = !(data && data.broker === false);
  lived(broker, response.status, reached);
  return { ok: response.ok, status: response.status, headers: response.headers, body: data, reached, location: response.headers.get('Location') };
}
