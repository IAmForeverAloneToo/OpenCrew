// Checks a run's final answer against what the scenario planted. A check
// passes when every one of its patterns matches. This is a floor, not a
// judgement: read the answer too.
export function grade(checkList, answer) {
  const text = String(answer ?? '');
  const results = checkList.map(check => ({
    id: check.id,
    kind: check.kind,
    pass: check.patterns.every(pattern => pattern.test(text)),
  }));
  const count = kind => {
    const list = results.filter(result => result.kind === kind);
    return { passed: list.filter(result => result.pass).length, total: list.length };
  };
  const passed = results.filter(result => result.pass).length;
  return {
    score: results.length ? passed / results.length : 0,
    passed,
    total: results.length,
    causes: count('cause'),
    herrings: count('herring'),
    details: count('detail'),
    checks: results,
  };
}
