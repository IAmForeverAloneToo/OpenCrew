import payrecon from '../scenarios/payrecon.mjs';
import fleet from '../scenarios/fleet.mjs';
import review from '../scenarios/review.mjs';

export const SCENARIOS = Object.freeze({ payrecon, fleet, review });
export const MODES = Object.freeze(['crew', 'crew-free', 'solo', 'native']);

export function scenario(name) {
  const found = SCENARIOS[name];
  if (!found) throw new Error(`Unknown scenario "${name}". Known: ${Object.keys(SCENARIOS).join(', ')}.`);
  return found;
}
