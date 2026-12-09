/**
 * PASSWORD STRENGTH ESTIMATE (Doc 3 4.3, A-03a)
 *
 * Thin wrapper over zxcvbn-ts so the policy depends on a plain function:
 *   estimate(password, userInputs) -> { score 0..4, warning, suggestions }
 * The dictionary set is built once, on first use.
 */

let instance = null;

function getInstance() {
  if (instance) return instance;
  const { ZxcvbnFactory } = require('@zxcvbn-ts/core');
  const common = require('@zxcvbn-ts/language-common');
  const en = require('@zxcvbn-ts/language-en');
  instance = new ZxcvbnFactory({
    translations: en.translations,
    graphs: common.adjacencyGraphs,
    dictionary: { ...common.dictionary, ...en.dictionary },
  });
  return instance;
}

function estimate(password, userInputs = []) {
  const result = getInstance().check(String(password), userInputs);
  return {
    score: result.score,
    warning: (result.feedback && result.feedback.warning) || '',
    suggestions: (result.feedback && result.feedback.suggestions) || [],
  };
}

module.exports = { estimate };
