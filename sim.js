// Practice mode: a tiny FHIR server that lives in the page. It behaves like
// a real one for exactly what this lab does — create, read, JSON Patch,
// search Tasks by patient, and Patient/$everything — so anyone without a
// Medplum project can still follow every step and see real-shaped responses.
// Nothing leaves the browser.

import { referencesIn } from './engine.js';

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function outcome(status, text) {
  return { status, json: { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'processing', diagnostics: text }] } };
}

export function createPracticeServer() {
  const store = new Map(); // "Type/id" -> resource

  const bundle = (resources) => ({
    resourceType: 'Bundle',
    type: 'searchset',
    total: resources.length,
    entry: resources.map((resource) => ({ fullUrl: `${resource.resourceType}/${resource.id}`, resource })),
  });

  return async function transport(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^.*\/fhir\/R4\/?/, '');
    if (url.pathname.endsWith('/auth/me')) {
      return { status: 200, json: { project: { resourceType: 'Project', name: 'Practice mode (in your browser)' }, profile: { resourceType: 'ClientApplication', name: 'Practice' } } };
    }
    const [type, id, operation] = path.split('/');
    if (!type) return outcome(404, 'Not found');

    if (request.method === 'POST' && !id) {
      let resource;
      try {
        resource = JSON.parse(request.body);
      } catch {
        return outcome(400, 'The body is not valid JSON');
      }
      if (resource.resourceType !== type) return outcome(400, `Body is a ${resource.resourceType}, but the URL says ${type}`);
      for (const { reference } of referencesIn(resource)) {
        if (!store.has(reference)) return outcome(400, `Reference not found: ${reference}`);
      }
      const saved = { ...resource, id: uuid(), meta: { versionId: uuid(), lastUpdated: new Date().toISOString() } };
      store.set(`${type}/${saved.id}`, saved);
      return { status: 201, json: saved };
    }

    if (request.method === 'GET' && id && operation === '$everything') {
      const patient = store.get(`${type}/${id}`);
      if (!patient) return outcome(404, 'Not found');
      const ref = `${type}/${id}`;
      const linked = [...store.values()].filter((r) => r !== patient && referencesIn(r).some((x) => x.reference === ref));
      return { status: 200, json: bundle([patient, ...linked]) };
    }

    if (request.method === 'GET' && id) {
      const resource = store.get(`${type}/${id}`);
      return resource ? { status: 200, json: resource } : outcome(404, 'Not found');
    }

    if (request.method === 'GET') {
      let results = [...store.values()].filter((r) => r.resourceType === type);
      const FIELDS = { patient: ['for', 'subject', 'patient'], subject: ['subject'], target: ['target'], focus: ['focus'] };
      for (const [param, fields] of Object.entries(FIELDS)) {
        const raw = url.searchParams.get(param);
        if (!raw) continue;
        const wanted = raw.includes('/') ? raw : `Patient/${raw}`;
        results = results.filter((r) => fields.some((field) => [].concat(r[field] || []).some((x) => x?.reference === wanted)));
      }
      if ((url.searchParams.get('_sort') || '').replace('-', '') === 'authored-on') {
        const order = new Map(results.map((r, index) => [r, index]));
        results.sort((a, b) => String(b.authoredOn || '').localeCompare(String(a.authoredOn || '')) || order.get(b) - order.get(a));
      }
      return { status: 200, json: bundle(results) };
    }

    if (request.method === 'PATCH' && id) {
      const resource = store.get(`${type}/${id}`);
      if (!resource) return outcome(404, 'Not found');
      const patched = { ...resource };
      for (const op of JSON.parse(request.body)) {
        if (op.op !== 'replace' && op.op !== 'add') return outcome(400, `Practice mode only supports replace and add, not ${op.op}`);
        patched[op.path.replace(/^\//, '')] = op.value;
      }
      patched.meta = { versionId: uuid(), lastUpdated: new Date().toISOString() };
      store.set(`${type}/${id}`, patched);
      return { status: 200, json: patched };
    }

    if (request.method === 'DELETE' && id) {
      store.delete(`${type}/${id}`);
      return { status: 200, json: { resourceType: 'OperationOutcome', issue: [{ severity: 'information', code: 'informational', diagnostics: 'Deleted' }] } };
    }
    return outcome(405, 'Practice mode does not support that request');
  };
}
