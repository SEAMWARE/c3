//
// migrate.js - Operate's Migrate: another broker's database into a broker c³ keeps (src/migrate.c)
//
// Copyright 2026 Seamware
// SPDX-License-Identifier: Apache-2.0
//
// From Orion (NGSIv2): the reader's scan says what the data holds and what NGSI-LD needs that it does not have, and
// the page asks for it - a new name for each name NGSI-LD does not allow, a long name for each one the @context does not
// give (or the core context's @vocab for all of them), which ref* attributes are Relationships, how an NGSIv2 id
// becomes a URI. Scanned again with the answers until nothing is missing. From Orion-LD: a check, an export with
// nothing imported. Then: has the target been backed up (c³ takes the backup when asked), and the migration - the
// export, coraine-import into the target's stores, the target's settings - followed here, with its log.
//
// The source is only read. The target does not run meanwhile: c³ holds it against a start.
//
import * as api from './api.js';
import { t, tk, plural } from './i18n.js';

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label, cls, onClick) {
  const b = el('button', 'btn' + (cls ? ' ' + cls : ''), label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function input(value, placeholder, onInput, cls = '') {
  const i = el('input', 'cp-input ' + cls);
  i.value = value || '';
  if (placeholder) i.placeholder = placeholder;
  i.spellcheck = false;
  i.autocomplete = 'off';
  i.addEventListener('input', () => onInput(i.value, i));
  return i;
}

function check(label, checked, onChange, title) {
  const l = el('label', 'rn-check');
  const c = el('input');
  c.type = 'checkbox';
  c.checked = !!checked;
  c.addEventListener('change', () => onChange(c.checked));
  l.append(c, document.createTextNode(label));
  if (title) l.title = title;
  return l;
}

function card(title, help) {
  const c = el('section', 'cp-card mg-card');
  const h = el('h2', 'section', title);
  if (help) h.title = help;
  c.append(h);
  return c;
}

const note = (text, cls = '') => el('p', 'rn-lvnote ' + cls, text);

//
// row - a label and what goes with it, on a line
//
function row(label, ...kids) {
  const r = el('div', 'row mg-row');
  r.append(el('span', 'mg-label', label), ...kids);
  return r;
}

//
// An NGSI-LD name (TS 104 175 5.2.2.3): a letter, then letters, digits and '_'; or prefix:name, both halves so -
// the reader's rule (orionExport.py validName)
//
const NAME = /^\p{L}[\p{L}\p{N}_]*(:\p{L}[\p{L}\p{N}_]*)?$/u;
const IRI = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s"<>]+$/;

const KINDS = [
  ['entityTypes', tk('entity type')], ['attributeNames', tk('attribute')], ['metadataNames', tk('metadata')],
  ['attributeTypes', tk('attribute type')], ['metadataTypes', tk('metadata type')],
];
const RENAMED = ['entityTypes', 'attributeNames', 'metadataNames'];

// A tenant name coraine takes: letters, digits and _ (lowercased), short enough that its database names fit in 63 bytes
const TENANT = /^[A-Za-z0-9_]+$/;

const ID_RULES = [
  ['{id}', tk('the id as it is')],
  ['urn:ngsi-ld:{type}:{id}', 'urn:ngsi-ld:{type}:{id}'],
  ['urn:ngsi-ld:{type}:{scope}:{id}', tk('urn:ngsi-ld:{type}:{scope}:{id} - with the service path')],
];

const STEPS = [['backup', tk('Backup')], ['export', tk('Export')], ['import', tk('Import')], ['settings', tk('Settings')], ['done', tk('Done')]];

export class Migrate {
  constructor(run) {
    this.run = run;
    this.shown = false;
    this.a = {
      source: 'orion', mongo: 'mongodb://localhost:27017', db: 'orion', troe: '', target: '', context: '',
      tenants: null, terms: {}, vocab: false, rename: { entityTypes: {}, attributeNames: {}, metadataNames: {}, tenants: {} },
      relationships: new Set(), relSeen: new Set(), idRule: '{id}', idRuleAll: false, backup: '',
    };
    this.prefix = '';
    this.scan = null;          // the last scan's answer
    this.scanned = null;       // the answers it was made with (JSON)
    this.scanning = false;
    this.state = null;         // GET /api/run/migrate
    this.hasData = undefined;  // the target's store: true, false, null (not known)
    this.logText = '';
    this.error = '';
  }

  // ------------------------------------------------------------------ shown / hidden

  show() {
    this.shown = true;
    this.render();
    this.refresh();
    clearInterval(this.poll);
    this.poll = setInterval(() => this.refresh(), 1500);
  }

  hide() {
    this.shown = false;
    clearInterval(this.poll);
  }

  async refresh() {
    try { this.state = await api.runMigrate(); } catch (e) { this.state = null; this.error = e.message; }
    if (!this.a.target && this.state && this.state.job && !this.adopted) {       // the page opened again: the migration last run
      this.adopted = true;
      await this.targetChosen(this.state.job.target);
    }
    const key = this.brokers().map((b) => b.name + ':' + b.state + ':' + !!b.migrating).join(',');
    if (this.shown && key !== this.brokersKey) {                                 // the brokers' list (or a state) changed: the target's select
      this.brokersKey = key;
      this.render();
    }
    const j = this.job();
    if (j) {
      try { const r = await fetch('/api/run/migrate/log'); this.logText = r.ok ? await r.text() : ''; } catch { /* kept */ }
    }
    if (this.shown) this.renderDynamic();
  }

  // ------------------------------------------------------------------ what the page knows

  brokers() {
    return ((this.run.state && this.run.state.brokers) || []);
  }

  target() {
    return this.brokers().find((b) => b.name === this.a.target) || null;
  }

  //
  // whyNot - a broker that cannot be a target now, and why (null: it can)
  //
  whyNot(b) {
    if (!b) return t('choose the broker to migrate into');
    if (b.def.from === 'command') return t('it runs a command of its own: c³ does not know its stores');
    if (b.def.store === 'ramDB') return t('it keeps its data in RAM only (ramDB)');
    if (b.migrating) return t('a migration writes into it');
    if (['running', 'starting', 'stopping'].includes(b.state) || b.busy) return t('it runs - the import writes into its stores while it does not');
    return null;
  }

  job() {
    const j = this.state && this.state.job;
    return j && j.target === this.a.target ? j : (j && j.state === 'running' ? j : null);
  }

  //
  // body - the request: the source, the target, the answers (and the backup, for a start)
  //
  body(withBackup) {
    const a = this.a;
    const b = { source: a.source, mongo: a.mongo.trim(), db: a.db.trim() || 'orion', target: a.target };
    if (a.tenants) b.tenants = [...a.tenants];
    const tenantRen = Object.fromEntries(Object.entries(a.rename.tenants)
      .filter(([o, v]) => v && v.trim() && (!a.tenants || a.tenants.has(o))).map(([o, v]) => [o, v.trim()]));
    if (Object.keys(tenantRen).length) b.rename = { tenants: tenantRen };
    if (a.source === 'orionld') {
      if (a.troe.trim()) b.troe = a.troe.trim();
    } else {
      if (a.context.trim()) b.context = a.context.trim();
      const terms = Object.fromEntries(Object.entries(a.terms).filter(([, v]) => v && v.trim()).map(([k, v]) => [k, v.trim()]));
      if (Object.keys(terms).length) b.terms = terms;
      b.vocab = a.vocab;
      const rename = b.rename || {};
      for (const k of RENAMED) {
        const r = Object.fromEntries(Object.entries(a.rename[k]).filter(([, v]) => v && v.trim()).map(([o, v]) => [o, v.trim()]));
        if (Object.keys(r).length) rename[k] = r;
      }
      if (Object.keys(rename).length) b.rename = rename;
      if (a.relationships.size) b.relationships = [...a.relationships];
      b.idRule = a.idRule.trim() || '{id}';
      b.idRuleAll = a.idRuleAll;
    }
    if (withBackup) b.backup = a.backup;
    return b;
  }

  //
  // merged - the scan's tenants chosen, one list per kind: counts added, a name that needs something in any tenant needs it
  //
  merged() {
    const out = { entities: 0, idsNotUris: 0, kinds: {}, refs: {}, collisions: [], collisionsCount: 0, notUris: [], notUrisCount: 0,
      subs: 0, withMq: 0, custom: 0, regs: 0, errors: [], json: 0, paths: {} };
    for (const [k] of KINDS) out.kinds[k] = {};
    const scan = this.scan && this.scan.scan;
    if (!scan) return out;
    for (const [tenant, s] of Object.entries(scan.tenants || {})) {
      if (this.a.tenants && !this.a.tenants.has(tenant || 'default')) continue;
      out.entities += s.entities || 0;
      out.idsNotUris += s.idsNotUris || 0;
      for (const [k] of KINDS) {
        for (const [name, v] of Object.entries(s[k] || {})) {
          const m = out.kinds[k][name] || (out.kinds[k][name] = { count: 0, needsOne: false, validName: true, renamedTo: null, longName: v.longName });
          m.count += v.count;
          m.needsOne = m.needsOne || !!v.needsOne;
          if (v.validName === false) m.validName = false;
          if (v.renamedTo) m.renamedTo = v.renamedTo;
        }
      }
      for (const [name, r] of Object.entries(s.referenceAttributes || {})) {
        const m = out.refs[name] || (out.refs[name] = { count: 0, namesAnEntity: 0, uri: 0 });
        m.count += r.count; m.namesAnEntity += r.namesAnEntity; m.uri += r.uri;
      }
      const ir = s.idRule || {};
      out.collisionsCount += ir.collisionsCount || 0;
      out.collisions.push(...(ir.collisions || []).map((c) => ({ ...c, tenant })));
      out.notUrisCount += ir.resultsNotUrisCount || 0;
      out.notUris.push(...(ir.resultsNotUris || []));
      const sub = s.subscriptions || {};
      out.subs += sub.count || 0;
      out.withMq += sub.withMq || 0;
      out.custom += sub.custom || 0;
      out.regs += (s.registrations && s.registrations.count) || 0;
      out.errors.push(...(s.entityErrors || []).map((e) => (tenant ? tenant + ': ' : '') + e));
      const jv = s.jsonPropertyValues || {};
      out.json += (jv.null || 0) + (jv.emptyArray || 0);
      for (const [p, n] of Object.entries(s.servicePaths || {})) out.paths[p] = (out.paths[p] || 0) + n;
    }
    return out;
  }

  //
  // missing - what the answers still lack (blocks the start); warnings - what the migration would leave out
  //
  missing() {
    const out = [];
    const a = this.a;
    if (!a.target) out.push(t('the broker to migrate into'));
    else if (this.whyNot(this.target())) out.push(this.whyNot(this.target()));
    if (!/^mongodb(\+srv)?:\/\/./.test(a.mongo.trim())) out.push(t('the MongoDB URI of the source'));
    if (a.tenants && a.tenants.size === 0) out.push(t('at least one tenant'));
    const tr = this.tenantRenames();
    if (tr.missing) out.push(plural(tr.missing, '{n} new tenant name', '{n} new tenant names'));
    if (tr.twice.length) out.push(t('tenant names of their own: {list}', { list: tr.twice.join(', ') }));
    if (!this.scan || this.scanned !== JSON.stringify(this.body(false))) out.push(t('a scan with these answers'));
    else if (this.scan.exitCode !== 0) out.push(t('a scan that ends well (its log says why not)'));
    if (a.source === 'orion' && this.scan && this.scan.scan) {
      const m = this.merged();
      let rename = 0, long = 0;
      for (const k of RENAMED) for (const v of Object.values(m.kinds[k])) if (!v.validName && !(v.renamedTo && NAME.test(v.renamedTo))) rename++;
      for (const [k] of KINDS) for (const v of Object.values(m.kinds[k])) if (v.needsOne && (v.validName || v.renamedTo)) long++;
      if (rename) out.push(plural(rename, '{n} new name', '{n} new names'));
      if (long && !a.vocab) out.push(plural(long, '{n} long name', '{n} long names'));
      if (m.collisionsCount) out.push(t('an id rule that gives each entity an id of its own'));
    }
    if (!a.backup && this.hasData !== false) out.push(t('the answer about a backup'));
    return out;
  }

  // ------------------------------------------------------------------ actions

  async doScan() {
    this.scanning = true;
    this.error = '';
    this.render();
    const body = this.body(false);
    try {
      this.scan = await api.runMigrateScan(body);
      this.scanned = JSON.stringify(body);
      this.adoptScan();
    } catch (e) {
      this.scan = null;
      this.error = e.message;
    }
    this.scanning = false;
    this.render();
  }

  //
  // adoptScan - what a first scan says the answers start with: its tenants all chosen, a ref* attribute whose every
  // value names a migrated entity ticked as a Relationship (once - the user's untick stays)
  //
  adoptScan() {
    const s = this.scan && this.scan.scan;
    if (!s) return;
    if (!this.a.tenants) this.a.tenants = new Set(Object.keys(s.tenants || {}).map((x) => x || 'default'));
    for (const [name, r] of Object.entries(this.merged().refs)) {
      if (this.a.relSeen.has(name)) continue;
      this.a.relSeen.add(name);
      if (r.count > 0 && r.namesAnEntity === r.count) this.a.relationships.add(name);
    }
    this.scanned = JSON.stringify(this.body(false));
  }

  async doStart() {
    this.error = '';
    try {
      await api.runMigrateStart(this.body(true));
      this.logText = '';
    } catch (e) {
      this.error = e.message;
    }
    await this.refresh();
    this.render();
  }

  async targetChosen(name) {
    this.a.target = name;
    this.hasData = undefined;
    this.tenantMaxV = null;
    this.a.backup = '';
    this.render();
    if (!name) return;
    try {
      const r = await api.runMigrateTarget(name);
      this.hasData = r.hasData;
      this.tenantMaxV = r.tenantMax;
      if (r.hasData === false) this.a.backup = 'empty';
    } catch { this.hasData = null; }
    this.render();
  }

  // ------------------------------------------------------------------ rendering

  changed() {
    this.renderStart();
  }

  render() {
    const root = $('mg-root');
    if (!root) return;
    const a = this.a;
    root.replaceChildren();

    const head = el('div', 'cp-head');
    const h1 = el('h1', 'rn-title', t('To coraine from Orion-LD / Orion (NGSIv2)'));
    head.append(h1);
    root.append(head, el('div', 'mg-tools', ''));

    //
    // From: the source - only read
    //
    const from = card(t('From'), t('The database of the broker the data comes from - only read'));
    const seg = el('span', 'rn-logview mg-seg');
    seg.setAttribute('role', 'group');
    for (const [v, label] of [['orion', t('Orion (NGSIv2)')], ['orionld', t('Orion-LD')]]) {
      const b = button(label, '', () => { a.source = v; this.scan = null; this.render(); });
      b.setAttribute('aria-pressed', String(a.source === v));
      seg.append(b);
    }
    from.append(seg);
    from.append(row(t('MongoDB'), input(a.mongo, 'mongodb://host:27017', (v) => { a.mongo = v; this.changed(); }, 'mono mg-wide')));
    from.append(row(t('Database prefix'), input(a.db, 'orion', (v) => { a.db = v; this.changed(); }, 'mono'), el('span', 'cp-note', t('the -db it ran with'))));
    if (a.source === 'orionld')
      from.append(row(t('History (TRoE)'), input(a.troe, t('none - or host=... user=... password=...'), (v) => { a.troe = v; this.changed(); }, 'mono mg-wide')));
    from.append(note(t('The source is only read: the readers find, list and count, and write nothing.')));
    root.append(from);

    //
    // Into: a broker kept, stopped
    //
    const into = card(t('Into'), t('A broker c³ keeps - its stores, written while it does not run'));
    const sel = el('select', 'cp-input');
    sel.append(new Option(t('- a broker c³ keeps -'), ''));
    for (const b of this.brokers()) {
      const why = this.whyNot(b);
      const o = new Option(b.name + ' - ' + b.def.store + (b.def.history !== 'none' ? ' + ' + b.def.history : '') + ', ' + t(b.def.where) + (why ? ' (' + why + ')' : ''), b.name);
      if (b.def.from === 'command' || b.def.store === 'ramDB') o.disabled = true;
      sel.append(o);
    }
    sel.value = a.target;
    sel.addEventListener('change', () => this.targetChosen(sel.value));
    into.append(row(t('Broker'), sel));
    const tg = this.target();
    if (tg && ['running', 'starting'].includes(tg.state) && !tg.migrating) {
      into.append(el('div', 'row mg-row', ''));
      into.lastChild.append(note(t('It runs: the import writes into its stores while it does not.'), 'warn'),
        button(t('Stop it'), '', async () => { try { await api.runStop(tg.name); } catch (e) { this.error = e.message; } }));
    }
    if (a.source === 'orion')
      into.append(note(t('After the migration it serves the same entities through NGSI-LD and NGSIv2: its default user @context is the one written here, and its NGSIv2 API is on.')));
    root.append(into);

    //
    // Orion: the names - the @context, scanned
    //
    if (a.source === 'orion') {
      const names = card(t('Names'), t('NGSI-LD names every entity type, attribute and metadata by IRI: a @context gives each short name its long one'));
      names.append(row(t('@context'), input(a.context, t('a URL or a file - optional'), (v) => { a.context = v; this.changed(); }, 'mono mg-wide')),
        note(t('Your @context, if you have one. The long names given below are added to it, in one @context c³ writes.')));
      root.append(names);
    }

    const go = el('div', 'row mg-row');
    const scanBtn = button(this.scanning ? t('Reading the source ...') : this.scan ? t('Scan again with these answers') : t('Scan'), 'primary', () => this.doScan());
    scanBtn.disabled = this.scanning || !a.target || !a.mongo.trim();
    go.append(scanBtn);
    root.append(go);

    if (this.scan) root.append(this.renderScan());

    root.append(el('div', '', ''));
    root.lastChild.id = 'mg-start';
    root.append(el('div', '', ''));
    root.lastChild.id = 'mg-job';
    this.renderDynamic();
  }

  //
  // tenantMax - the longest tenant name the target takes (GET /api/run/migrate/target: 63 - 18 - its database prefix)
  //
  tenantMax() {
    return this.tenantMaxV || 42;
  }

  tenantWhy(name, ts) {
    if (!name) return '';
    if (!TENANT.test(name)) return t('letters, digits and _ only');
    if (name.length > this.tenantMax()) return t('at most {n} characters into this broker', { n: this.tenantMax() });
    if (ts && ts.tenantName && ts.tenantName.valid === false) return t('not a tenant name coraine takes');
    return '';
  }

  //
  // tenantRenames - the chosen tenants: how many still need a new name, and the names two of them would share
  //
  tenantRenames() {
    const a = this.a;
    const out = { missing: 0, twice: [] };
    const s = this.scan && this.scan.scan;
    if (!s || !s.tenants) return out;
    const seen = new Map();
    for (const [tenant, ts] of Object.entries(s.tenants)) {
      if (a.tenants && !a.tenants.has(tenant || 'default')) continue;
      let name = tenant;
      if (this.tenantWhy(tenant, ts)) {
        name = (a.rename.tenants[tenant] || '').trim();
        if (!name || this.tenantWhy(name)) { out.missing++; continue; }
      }
      const low = name.toLowerCase();
      if (seen.has(low) && !out.twice.includes(low)) out.twice.push(low);
      seen.set(low, tenant);
    }
    return out;
  }

  //
  // tenantTable - a new name for each tenant coraine does not take
  //
  tenantTable(c, s) {
    const a = this.a;
    const bad = Object.entries(s.tenants || {}).filter(([tenant, ts]) => this.tenantWhy(tenant, ts));
    if (!bad.length) return;
    c.append(note(this.a.source === 'orion'
      ? t('A tenant name is letters, digits and _ - its database names are made from it. These need a new one; NGSIv2 clients then use the new name as Fiware-Service.')
      : t('A tenant name is letters, digits and _ - its database names are made from it. These need a new one; clients then use the new name as NGSILD-Tenant.'), 'warn'));
    const tb = el('div', 'mg-table');
    for (const [tenant, ts] of bad) {
      const i = input(a.rename.tenants[tenant] || '', t('a new name'), (val, inp) => {
        a.rename.tenants[tenant] = val;
        const why = val.trim() ? this.tenantWhy(val.trim()) : '';
        inp.classList.toggle('bad', !!why);
        inp.title = why;
        this.changed();
      }, 'mono');
      const v = (a.rename.tenants[tenant] || '').trim();
      if (v && this.tenantWhy(v)) { i.classList.add('bad'); i.title = this.tenantWhy(v); }
      tb.append(el('span', 'cp-note', t('tenant')), el('span', 'mono', tenant), el('span', 'cp-note', this.tenantWhy(tenant, ts)), i);
    }
    c.append(tb);
  }

  //
  // renderScan - the scan: the tenants, then (Orion) each question
  //
  renderScan() {
    const a = this.a;
    const wrap = el('div', 'mg-scan');
    const s = this.scan.scan;
    if (!s) {
      const c = card(t('Scan'));
      c.append(note(t('The scan failed (exit code {n}).', { n: this.scan.exitCode }), 'warn'), el('pre', 'mg-log mono', this.scan.log || ''));
      wrap.append(c);
      return wrap;
    }
    const m = this.merged();

    //
    // Tenants: each Orion service (Orion-LD tenant) becomes the coraine tenant of its name
    //
    const tc = card(t('Tenants'), a.source === 'orion'
      ? t('Each Orion service is a coraine tenant of the same name: NGSIv2 clients reach it with Fiware-Service, NGSI-LD clients with NGSILD-Tenant')
      : t('Each Orion-LD tenant is a coraine tenant of the same name'));
    const checks = el('div', 'rn-checks');
    for (const [tenant, ts] of Object.entries(s.tenants || {})) {
      const key = tenant || 'default';
      checks.append(check((tenant || t('the default tenant')) + ' - ' + plural(ts.entities, '{n} entity', '{n} entities'), a.tenants && a.tenants.has(key), (on) => {
        if (on) a.tenants.add(key); else a.tenants.delete(key);
        this.render();
      }));
    }
    tc.append(checks);
    this.tenantTable(tc, s);
    const paths = Object.keys(m.paths).filter((p) => p !== '/');
    tc.append(note(plural(m.entities, '{n} entity', '{n} entities') + (paths.length ? ' - ' + t('service paths become scopes: {list}', { list: paths.join(', ') }) : '')));
    wrap.append(tc);
    if (a.source === 'orionld') {
      tc.append(note(this.scan.exitCode === 0 ? t('The scan read everything.') : t('The scan left something out (exit code {n}) - the log names it.', { n: this.scan.exitCode }), this.scan.exitCode === 0 ? '' : 'warn'),
        el('pre', 'mg-log mono', this.scan.log || ''));
      return wrap;
    }

    //
    // Names NGSI-LD does not allow: a new name each
    //
    const bad = [];
    for (const k of RENAMED) for (const [name, v] of Object.entries(m.kinds[k])) if (!v.validName) bad.push([k, name, v]);
    if (bad.length) {
      const c = card(t('Names NGSI-LD does not allow'), t('An entity type, attribute or metadata name is a letter, then letters, digits and _ (TS 104 175 5.2.2.3). No encoding helps: each one gets a new name - NGSIv2 clients see the new name too'));
      const tb = el('div', 'mg-table');
      for (const [k, name, v] of bad) {
        const kind = KINDS.find(([x]) => x === k)[1];
        const i = input(a.rename[k][name] || '', t('a new name'), (val, inp) => {
          a.rename[k][name] = val;
          inp.classList.toggle('bad', !!val.trim() && !NAME.test(val.trim()));
          inp.title = val.trim() && !NAME.test(val.trim()) ? t('a letter, then letters, digits and _') : '';
          this.changed();
        }, 'mono');
        if (a.rename[k][name] && !NAME.test(a.rename[k][name].trim())) i.classList.add('bad');
        tb.append(el('span', 'cp-note', t(kind)), el('span', 'mono', name), el('span', 'cp-note', plural(v.count, '{n} time', '{n} times')), i);
      }
      c.append(tb);
      wrap.append(c);
    }

    //
    // Names without a long name: one each, or @vocab for all
    //
    const need = [];
    for (const [k, kind] of KINDS) {
      for (const [name, v] of Object.entries(m.kinds[k])) {
        if (!v.needsOne || (!v.validName && !v.renamedTo)) continue;
        const shown = v.renamedTo || name;
        if (!need.some(([, n]) => n === shown)) need.push([kind, shown, v]);
      }
    }
    if (need.length) {
      const c = card(t('Names without a long name'), t('The @context gives these no IRI. Each one gets its long name here - added to the @context c³ writes'));
      const fill = el('div', 'row mg-row');
      const pi = input(this.prefix, 'https://example.org/', (v) => { this.prefix = v; }, 'mono mg-wide');
      fill.append(pi, button(t('Fill the empty ones'), '', () => {
        const p = this.prefix.trim();
        if (!IRI.test(p + 'x')) return;
        for (const [, n] of need) if (!(a.terms[n] || '').trim()) a.terms[n] = p + n;
        this.render();
      }));
      fill.title = t('A namespace: each empty long name becomes it and the short name');
      c.append(fill);
      const tb = el('div', 'mg-table');
      for (const [kind, name, v] of need) {
        const i = input(a.terms[name] || '', t('its IRI'), (val, inp) => {
          a.terms[name] = val;
          inp.classList.toggle('bad', !!val.trim() && !IRI.test(val.trim()));
          this.changed();
        }, 'mono mg-wide');
        i.disabled = a.vocab;
        tb.append(el('span', 'cp-note', t(kind)), el('span', 'mono', name), el('span', 'cp-note', plural(v.count, '{n} time', '{n} times')), i);
      }
      c.append(tb);
      c.append(check(t('OK with the core context and @vocab for all of them'), a.vocab, (on) => { a.vocab = on; this.render(); },
        t('--vocab: every name without a long name gets one from @vocab - not recommended: @vocab gives any word an IRI, typos too, one nobody chose')));
      if (a.vocab) c.append(note(t('Not recommended: @vocab gives any word an IRI, typos included - an IRI nobody chose. Your choice.'), 'warn'));
      wrap.append(c);
    }

    //
    // Relationships: ref* attributes
    //
    const refs = Object.entries(m.refs);
    if (refs.length) {
      const c = card(t('Relationships'), t('An attribute whose values name entities becomes a Relationship - its targets get their new ids too'));
      const tb = el('div', 'mg-table mg-3');
      for (const [name, r] of refs) {
        tb.append(check(name, a.relationships.has(name), (on) => { if (on) a.relationships.add(name); else a.relationships.delete(name); this.changed(); }),
          el('span', 'cp-note', plural(r.count, '{n} value', '{n} values')),
          el('span', 'cp-note', t('{a} name a migrated entity, {b} are URIs', { a: r.namesAnEntity, b: r.uri })));
      }
      c.append(tb);
      wrap.append(c);
    }

    //
    // Ids: URIs, by a rule
    //
    const ic = card(t('Ids'), t('An NGSI-LD id is a URI, and the whole key of an entity; an NGSIv2 entity is keyed by id, type and service path'));
    ic.append(note(plural(m.idsNotUris, '{n} id is not a URI', '{n} ids are not URIs')));
    const custom = !ID_RULES.some(([r]) => r === a.idRule);
    const rs = el('select', 'cp-input mono');
    for (const [r, label] of ID_RULES) rs.append(new Option(t(label), r));
    rs.append(new Option(t('a rule of my own'), '*'));
    rs.value = custom ? '*' : a.idRule;
    const ri = input(a.idRule, '{id} {type} {servicePath} {scope}', (v) => { a.idRule = v; this.changed(); }, 'mono mg-wide');
    ri.hidden = !custom;
    rs.addEventListener('change', () => { if (rs.value !== '*') a.idRule = rs.value; ri.hidden = rs.value !== '*'; ri.value = a.idRule; this.changed(); });
    ic.append(row(t('Rule'), rs, ri));
    ic.append(check(t('also to the ids that are URIs already'), a.idRuleAll, (on) => { a.idRuleAll = on; this.changed(); }));
    if (m.collisionsCount) {
      ic.append(note(t('This rule gives {n} ids to more than one entity - nothing of their tenant would be written. A rule with {scope} keeps the service paths apart.', { n: m.collisionsCount, scope: '{scope}' }), 'warn'));
      for (const c of m.collisions.slice(0, 5))
        ic.append(note(c.id + ' ← ' + c.v2Entities.map((e) => e.type + ' ' + e.id + ' ' + e.servicePath).join(', '), 'mono'));
    }
    if (m.notUrisCount) ic.append(note(t('{n} ids would not be URIs - those entities are left out', { n: m.notUrisCount }), 'warn'));
    wrap.append(ic);

    //
    // Not migrated
    //
    if (m.subs || m.regs || m.errors.length) {
      const c = card(t('Not migrated'));
      if (m.subs) c.append(note(plural(m.subs, '{n} NGSIv2 subscription - not migrated yet', '{n} NGSIv2 subscriptions - not migrated yet')));
      if (m.withMq) c.append(note(t('{n} of them use mq: when subscriptions migrate, a subscription\'s q and mq become one NGSI-LD q - GET /v2/subscriptions then gives back that q, not the q and mq it was created with', { n: m.withMq }), 'warn'));
      if (m.regs) c.append(note(t('{n} NGSIv2 registrations - never migrated: NGSI-LD forwarding does not reach NGSIv2 providers; NGSI-LD registrations take their place', { n: m.regs })));
      for (const e of m.errors.slice(0, 20)) c.append(note(e, 'warn mono'));
      wrap.append(c);
    }

    if (this.scan.exitCode !== 0) wrap.append(note(t('The scan ended with exit code {n} - its log:', { n: this.scan.exitCode }), 'warn'), el('pre', 'mg-log mono', this.scan.log || ''));
    return wrap;
  }

  //
  // renderDynamic - what follows the backend: the tools, the backup question and Start, the migration
  //
  renderDynamic() {
    const tools = document.querySelector('#mg-root .mg-tools');
    if (tools) {
      tools.replaceChildren();
      const s = this.state && this.state.tools;
      if (s && !s.dir) tools.append(note(t('coraine\'s migration readers (tools/migrate) are not here: clone coraine under Compile\'s Source, or set C3_MIGRATE_DIR.'), 'warn'));
      else if (s && !s.python) tools.append(note(t('No python3 here - the readers are Python 3.'), 'warn'));
      else if (s && !s.pymongo) tools.append(note(t('python3 has no pymongo:') + ' pip install pymongo', 'warn'));
      else if (s && this.a.source === 'orionld' && this.a.troe.trim() && !s.psycopg) tools.append(note(t('python3 has no psycopg (for the history):') + ' pip install psycopg', 'warn'));
      if (this.error) tools.append(note(this.error, 'warn'));
    }
    this.renderStart();
    this.renderJob();
  }

  renderStart() {
    const box = $('mg-start');
    if (!box) return;
    box.replaceChildren();
    const a = this.a;
    const j = this.job();
    if (j && j.state === 'running') return;

    const c = card(t('Backup'), t('The target\'s stores before the import: the import never overwrites, but adds'));
    if (!a.target) c.append(note(t('Choose the broker to migrate into.')));
    else if (this.hasData === undefined) c.append(note(t('Looking at its store ...')));
    else if (this.hasData === false) c.append(note(t('{name} holds no data yet - nothing to back up.', { name: a.target })));
    else {
      c.append(note(this.hasData ? t('{name} holds data. Has it been backed up?', { name: a.target }) : t('Has {name} been backed up?', { name: a.target })));
      const opts = [['have', t('Yes, I have a backup')], ['now', t('Back it up now')]];
      if (this.hasData === null) opts.push(['empty', t('It holds no data')]);
      const g = el('div', 'rn-checks rn-col');
      for (const [v, label] of opts) {
        const l = el('label', 'rn-check');
        const r = el('input');
        r.type = 'radio';
        r.name = 'mg-backup';
        r.checked = a.backup === v;
        r.addEventListener('change', () => { a.backup = v; this.renderStart(); });
        l.append(r, document.createTextNode(label));
        g.append(l);
      }
      c.append(g);
      if (a.backup === 'now') c.append(note(t('Into c³\'s data directory, run/{name}/backups/<time>/: corDB\'s directory copied, MongoDB\'s databases (mongodump), PostgreSQL\'s (pg_dump).', { name: a.target })));
    }
    box.append(c);

    const missing = this.missing();
    const row = el('div', 'row mg-row');
    const go = button(t('Migrate'), 'primary', () => this.doStart());
    go.disabled = missing.length > 0 || !!(this.state && this.state.busy);
    row.append(go);
    if (missing.length) row.append(el('span', 'cp-note', t('Still needed: {list}', { list: missing.join(', ') })));
    box.append(row);
  }

  renderJob() {
    const box = $('mg-job');
    if (!box) return;
    box.replaceChildren();
    const j = this.job();
    if (!j) return;

    const c = card(t('Migration'));
    c.firstChild.after(el('span', 'sub mono', t('into {name}', { name: j.target }) + ' - ' + (j.source === 'orion' ? t('from Orion (NGSIv2)') : t('from Orion-LD'))));
    const steps = el('div', 'mg-steps');
    const at = STEPS.findIndex(([s]) => s === j.step);
    for (const [ix, [s, label]] of STEPS.entries()) {
      if (s === 'backup' && !j.backup && at > 0) continue;
      if (s === 'settings' && j.source !== 'orion') continue;
      const cls = ix < at || j.state === 'done' ? 'done' : ix === at ? (j.state === 'failed' ? 'failed' : 'now') : '';
      steps.append(el('span', 'mg-step ' + cls, (cls === 'done' ? '✓ ' : cls === 'failed' ? '✗ ' : '') + t(label)));
    }
    c.append(steps);
    if (j.state === 'failed') c.append(note(j.why || t('failed'), 'warn'));
    if (j.warnings) for (const w of j.warnings.split('\n')) c.append(note(w, 'warn'));
    if (j.backup) c.append(note(t('Backup: {dir}', { dir: j.backup }), 'mono'));
    if (j.state === 'done') {
      const r = el('div', 'row mg-row');
      const b = this.brokers().find((x) => x.name === j.target);
      const start = button(t('Start {name}', { name: j.target }), 'primary', async () => {
        try { await api.runStartKept(j.target); this.run.showView('list'); } catch (e) { this.error = e.message; this.renderDynamic(); }
      });
      start.disabled = !b || ['running', 'starting'].includes(b.state);
      r.append(start, el('span', 'cp-note', t('Compare then: the entities per type, and a few entities against the source.')));
      c.append(r);
    }
    const log = el('pre', 'mg-log mono', this.logText);
    c.append(log);
    box.append(c);
    log.scrollTop = log.scrollHeight;
  }
}
