// The lab's engine: fills {{variables}} into a step, sends it through a
// transport (real Medplum or the in-browser practice server), and records
// what came back. No DOM in here, so it runs under Node for testing too.

export const DEFAULT_BASE_URL = 'https://api.medplum.com';

export function newRunTag() {
  return Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X');
}

/** Every {{name}} a step needs, from its URL, body and form. */
export function variablesIn(step) {
  const text = [step.url, step.body ?? '', ...Object.values(step.form ?? {})].join(' ');
  return [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];
}

export function fill(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name) => (vars[name] !== undefined ? vars[name] : whole));
}

/** Variables the lab supplies itself; everything else comes from an earlier step. */
const BUILT_IN = new Set(['baseUrl', 'fhirUrl', 'token', 'clientId', 'clientSecret', 'runTag']);

/** The earlier-step variables this step is still waiting for. */
export function missingFor(step, vars) {
  return variablesIn(step).filter((name) => !BUILT_IN.has(name) && !vars[name]);
}

/** The request exactly as it will be sent, with this run's ids filled in. */
export function buildRequest(step, vars) {
  const headers = {};
  if (step.contentType) headers['Content-Type'] = step.contentType;
  let body = null;
  if (step.form) {
    body = new URLSearchParams(Object.fromEntries(Object.entries(step.form).map(([k, v]) => [k, fill(v, vars)]))).toString();
  } else if (step.body) {
    body = fill(step.body, vars);
  }
  return { method: step.method, url: fill(step.url, vars), headers, body };
}

/**
 * Run one step. Returns { ok, status, json, ms, captured } and never throws
 * for an HTTP error: a failed request is a result the room can look at.
 */
export async function runStep(step, vars, transport) {
  const request = buildRequest(step, vars);
  const started = Date.now();
  let status = 0;
  let json = null;
  let error = null;
  try {
    const response = await transport(request);
    status = response.status;
    json = response.json;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const ok = !error && status === step.expect;
  const captured = ok && step.captures && json && json.id ? { [step.captures]: json.id } : {};
  return { ok, status, json, error, ms: Date.now() - started, captured, request };
}

/** A transport that talks to a real FHIR server with a bearer token. */
export function liveTransport(getToken) {
  return async (request) => {
    const headers = { ...request.headers };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(request.url, { method: request.method, headers, body: request.body ?? undefined });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { resourceType: 'OperationOutcome', issue: [{ severity: 'error', diagnostics: text.slice(0, 500) }] };
    }
    return { status: response.status, json };
  };
}

/** Client-credentials token from the attendee's own project. */
export async function fetchToken(baseUrl, clientId, clientSecret) {
  const response = await fetch(`${baseUrl}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.access_token) {
    const reason = json.error_description || json.error || `HTTP ${response.status}`;
    throw new Error(reason === 'Invalid client' ? 'Medplum did not recognise that Client ID and Secret. Check both were copied in full.' : `Could not connect: ${reason}`);
  }
  return json.access_token;
}

/** Every "Type/id" this resource points at: the arrows of the record graph. */
export function referencesIn(resource) {
  const found = [];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.reference === 'string' && /^[A-Z][A-Za-z]+\/[\w.-]+$/.test(node.reference)) {
      found.push({ path, reference: node.reference });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'reference') continue;
      if (Array.isArray(value)) value.forEach((v) => walk(v, path ? `${path}.${key}` : key));
      else walk(value, path ? `${path}.${key}` : key);
    }
  };
  walk(resource, '');
  return found;
}
