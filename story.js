// The people, the resources and the words of the lab. Everything is invented.
import { TEMPLATES } from './rules.js';

const LOINC = 'http://loinc.org';
const ref = (resource) => ({ reference: `${resource.resourceType}/${resource.id}` });
const bp = (code, display, value) => ({
  valueQuantity: { value, unit: 'mmHg', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
  code: { coding: [{ system: LOINC, code, display }] },
});

export const BASELINE = { systolic: 128, diastolic: 82 };

/** The scene, in the order it has to be created (later ones point at earlier ones). */
export const CAST = [
  {
    key: 'patient', role: 'Margaret', line: '72, three weeks after heart surgery, asleep at home.',
    build: (c, tag) => ({
      resourceType: 'Patient', active: true,
      identifier: [{ system: 'https://example.org/fhir-workshop', value: `margaret-${tag}` }],
      name: [{ given: ['Margaret'], family: tag }], gender: 'female', birthDate: '1954-02-14',
    }),
  },
  {
    key: 'doctor', role: 'Dr Okafor', line: 'On call tonight. In FHIR, accountability has a name.',
    build: (c, tag) => ({ resourceType: 'Practitioner', active: true, name: [{ prefix: ['Dr'], given: ['Adaeze'], family: `Okafor (${tag})` }] }),
  },
  {
    key: 'cuff', role: 'The cuff', line: 'The blood pressure monitor on her arm.',
    build: (c) => ({
      resourceType: 'Device', status: 'active', deviceName: [{ name: 'Home blood pressure cuff', type: 'user-friendly-name' }],
      type: { text: 'Blood pressure monitor' }, patient: ref(c.patient),
    }),
  },
  {
    key: 'ai', role: 'The triage AI', line: 'Software with its own identity. It can be named, versioned and blamed.',
    build: () => ({
      resourceType: 'Device', status: 'active', deviceName: [{ name: 'bp-triage-v2.1', type: 'model-name' }],
      type: { text: 'Clinical decision support software (AI triage model)' }, version: [{ value: '2.1.0' }],
    }),
  },
  {
    key: 'rules', role: 'The safety rules', line: 'Plain rules a clinician signed off. They outrank the AI.',
    build: () => ({
      resourceType: 'Device', status: 'active', deviceName: [{ name: 'safety-rules-v1', type: 'model-name' }],
      type: { text: 'Clinical safety rule engine (no AI)' }, version: [{ value: '1.0.0' }],
    }),
  },
  {
    key: 'condition', role: 'Her history', line: 'Why 182 means more for her than for you.',
    build: (c) => ({
      resourceType: 'Condition',
      clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
      verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] },
      code: { text: 'Recovering from cardiac surgery (21 days ago)' }, subject: ref(c.patient),
    }),
  },
  {
    key: 'baseline', role: 'Last night', line: '128/82. This is what normal looks like for her.',
    build: (c) => observation(c, BASELINE, new Date(Date.now() - 24 * 3600 * 1000).toISOString()),
  },
];

export function observation(c, reading, when) {
  return {
    resourceType: 'Observation', status: 'final',
    subject: ref(c.patient), device: ref(c.cuff), effectiveDateTime: when,
    component: [bp('8480-6', 'Systolic blood pressure', reading.systolic), bp('8462-4', 'Diastolic blood pressure', reading.diastolic)],
    code: { coding: [{ system: LOINC, code: '85354-9', display: 'Blood pressure panel with all children optional' }] },
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs' }] }],
  };
}

const OUTCOME = 'Blood pressure needing clinical review tonight';

export function riskAssessment(c, obs, verdict, when) {
  return {
    resourceType: 'RiskAssessment', status: 'final', subject: ref(c.patient), occurrenceDateTime: when,
    performer: ref(c.ai),
    method: { coding: [{ system: 'https://example.org/models', code: 'bp-triage-v2.1', display: 'BP triage model v2.1' }] },
    basis: [ref(obs), ref(c.condition), ref(c.baseline)],
    prediction: [{ outcome: { text: OUTCOME }, probabilityDecimal: verdict.probability, qualitativeRisk: { text: verdict.tier }, rationale: verdict.rationale }],
  };
}

export function doctorTask(c, risk, when) {
  return {
    resourceType: 'Task', status: 'requested', intent: 'order', priority: 'stat',
    code: { text: "Review Margaret's blood pressure" }, for: ref(c.patient), focus: ref(risk),
    authoredOn: when, requester: ref(c.ai), owner: ref(c.doctor),
    restriction: { period: { end: new Date(Date.parse(when) + 3600 * 1000).toISOString() } },
  };
}

export function messageToPatient(c, sender, templateId, when, inResponseTo) {
  return {
    resourceType: 'Communication', status: 'completed', category: [{ text: `approved-template:${templateId}` }],
    subject: ref(c.patient), sent: when, sender: ref(sender), recipient: [ref(c.patient)],
    ...(inResponseTo ? { inResponseTo: [ref(inResponseTo)] } : {}),
    payload: [{ contentString: TEMPLATES[templateId] }],
  };
}

export function patientReply(c, text, when, inResponseTo) {
  return {
    resourceType: 'Communication', status: 'completed', category: [{ text: 'chat' }],
    subject: ref(c.patient), sent: when, sender: ref(c.patient), recipient: [ref(c.ai)],
    ...(inResponseTo ? { inResponseTo: [ref(inResponseTo)] } : {}),
    payload: [{ contentString: text }],
  };
}

export function chartFlag(c, label, when) {
  return {
    resourceType: 'Flag', status: 'active',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/flag-category', code: 'clinical' }] }],
    code: { text: `${label} reported after heart surgery` }, subject: ref(c.patient), period: { start: when }, author: ref(c.rules),
  };
}

export function emergencyTask(c, reply, label, when) {
  return {
    resourceType: 'Task', status: 'requested', intent: 'order', priority: 'stat',
    code: { text: `Margaret: ${label.toLowerCase()} after heart surgery. Call her now` }, for: ref(c.patient), focus: ref(reply),
    authoredOn: when, requester: ref(c.rules), owner: ref(c.doctor),
    restriction: { period: { end: new Date(Date.parse(when) + 5 * 60 * 1000).toISOString() } },
  };
}

export function nurseTask(c, reply, when) {
  return {
    resourceType: 'Task', status: 'requested', intent: 'order', priority: 'urgent',
    code: { text: 'Margaret reports feeling unwell. Nurse call back' }, for: ref(c.patient), focus: ref(reply),
    authoredOn: when, requester: ref(c.ai),
  };
}

/** Who wrote these, when, and from what. The paper trail. */
export function provenance(author, targets, sources, when) {
  return {
    resourceType: 'Provenance', target: targets.map(ref), recorded: when,
    agent: [{ who: ref(author) }],
    entity: sources.map((source) => ({ role: 'derivation', what: ref(source) })),
  };
}

/** One sentence from a clinician, and what an engineer hears in it. */
export const BRIEF = [
  { text: 'If her ' },
  { text: 'blood pressure', hears: 'A measurement, with a unit and a time', resource: 'Observation', detail: 'One reading, two components (systolic and diastolic), each with a standard code, so another system can read it without asking us what we meant.' },
  { text: ' ' },
  { text: 'spikes', hears: 'Somebody has to judge what a spike is', resource: 'RiskAssessment', detail: 'A judgement is not a measurement. It gets its own resource: the probability, what it was based on, and who made it.' },
  { text: ' ' },
  { text: 'at night', hears: 'When it was measured, not when we received it', resource: 'Observation.effectiveDateTime', detail: 'A cuff can sync an hour late. At midnight the difference decides whether someone was woken in time.' },
  { text: ', ' },
  { text: 'someone should know', hears: 'Work, for a named human, with a deadline', resource: 'Task', detail: 'Not a notification. A task has an owner, a priority and a status that someone has to change.' },
  { text: '. But ' },
  { text: "don't wake the doctor for nothing", hears: 'A threshold. And that is our code', resource: 'An app rule', detail: 'A FHIR server stores what happened. It does not decide for you. The rule that turns a verdict into a task is the product you build.' },
  { text: '. And ' },
  { text: 'I need to know why the AI did it', hears: 'A paper trail a regulator can walk', resource: 'Provenance + Device', detail: 'The AI is a Device with a name and a version. Provenance records what it wrote and what it was looking at.' },
  { text: '.' },
];

export const SORT_GAME = [
  { item: 'The reading: 182/110 at 23:47', home: 'fhir', why: 'Observation. This is exactly what FHIR was made for.' },
  { item: 'The prompt we sent the model', home: 'next', why: 'FHIR has no resource for a prompt. It lives in your code and your prompt store, versioned.' },
  { item: "The AI's verdict and its probability", home: 'fhir', why: 'RiskAssessment, with prediction.probability and basis.' },
  { item: 'Which model version made the call', home: 'fhir', why: 'Device.version, linked from the verdict and from Provenance.' },
  { item: 'The chat memory between turns', home: 'next', why: 'Session state belongs in your own store. Only the messages that matter clinically become Communications.' },
  { item: 'The threshold "180 means wake the doctor"', home: 'next', why: 'An app rule. FHIR can describe a protocol (PlanDefinition), but out of the box nothing runs it. The decision is your code.' },
];
