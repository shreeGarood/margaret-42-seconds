// The rules both sides share: the page (practice mode and fallback) and the
// AI function. Workshop thresholds for a teaching story, not clinical guidance.

export const TIERS = ['routine', 'recheck', 'escalate'];

export const TIER_COPY = {
  routine: { label: 'Routine', line: 'Within her usual range. Nobody is disturbed.' },
  recheck: { label: 'Recheck', line: 'Raised. Margaret is asked to take another reading. The doctor sleeps.' },
  escalate: { label: 'Escalate', line: 'A human must look at this tonight. The doctor gets a task.' },
};

/** Messages a clinician approved in advance. The AI can pick one. It cannot write one. */
export const TEMPLATES = {
  'recheck-15': 'Your blood pressure reading was a little high. Please sit quietly and take another reading in 15 minutes.',
  'team-will-call': 'Your blood pressure reading was high. Your care team will call you shortly.',
  'rest-and-recheck': 'Thank you for letting us know. Please rest, and take another reading in 15 minutes.',
  'nurse-callback': 'Thank you. A nurse from your care team will call you to check in.',
  'emergency-now': 'This could be serious. Please call emergency services now. Your care team has been alerted and will call you.',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

/** A reading the cuff could plausibly produce. Anything else is rejected before any AI is asked. */
export function validReading(reading) {
  const s = num(reading?.systolic);
  const d = num(reading?.diastolic);
  return Number.isInteger(s) && Number.isInteger(d) && s >= 60 && s <= 260 && d >= 30 && d <= 160 && s > d;
}

/** The lowest tier this reading is allowed to get, whatever a model says. */
export function floorTier(reading) {
  const { systolic: s, diastolic: d } = reading;
  if (s >= 180 || d >= 120) return 'escalate';
  if (s >= 160 || d >= 100 || s < 90) return 'recheck';
  return 'routine';
}

export const higherTier = (a, b) => (TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b);

/** What the page uses when no live model answers. Deterministic, and labelled as such. */
export function ruleVerdict(reading, baseline) {
  const tier = floorTier(reading);
  const rise = baseline ? reading.systolic - baseline.systolic : 0;
  const probability = tier === 'escalate' ? 0.94 : tier === 'recheck' ? 0.41 : 0.04;
  const rationale =
    tier === 'escalate'
      ? `${reading.systolic}/${reading.diastolic} is in the crisis range${rise > 0 ? `, ${rise} above her baseline` : ''}, three weeks after heart surgery.`
      : tier === 'recheck'
        ? `${reading.systolic}/${reading.diastolic} is raised${rise > 0 ? `, ${rise} above her baseline` : ''}, but below the crisis range. One reading is not a trend.`
        : `${reading.systolic}/${reading.diastolic} is close to her baseline.`;
  return { tier, probability, rationale };
}

const RED_FLAGS = [
  { rule: 'chest-pain', label: 'Chest pain or pressure', test: /\bchest\b|\bheart (hurts|pain|is racing|attack)|\bangina\b/i },
  { rule: 'breathing', label: 'Trouble breathing', test: /(can'?t|cannot|can not|hard to|struggling to|unable to) breath|short(ness)? of breath|breathless|gasping/i },
  { rule: 'collapse', label: 'Fainting or collapse', test: /\bfaint|pass(ed|ing)? out|collaps|blacked out|\bdying\b|going to die/i },
  { rule: 'stroke-signs', label: 'Possible stroke signs', test: /slurr|face (is )?droop|(can'?t|cannot) (see|speak|move|feel)|\bnumb(ness)?\b|worst headache|blurred vision|vision (is )?blurr/i },
];

/**
 * The safety rule. It runs before any model, and when it fires the model is never asked.
 * It is deliberately blunt: "I have no chest pain" fires it too. A safety rule is
 * allowed to be wrong in one direction only.
 */
export function redFlag(text) {
  const hit = RED_FLAGS.find((flag) => flag.test.test(String(text || '')));
  return hit ? { rule: hit.rule, label: hit.label } : null;
}

/** Reply handling when no live model answers. */
export function ruleReply(text) {
  const worried = /dizz|sick|nause|headache|sweat|scared|worse|pain|hurt|unwell|not (feeling )?(good|well|right)/i.test(String(text || ''));
  return worried
    ? { category: 'concerning', templateId: 'nurse-callback', rationale: 'She reports a symptom. A nurse should speak to her.' }
    : { category: 'reassuring', templateId: 'rest-and-recheck', rationale: 'No symptom reported. Rest and a second reading.' };
}
