// Line diff (LCS) for reviewing profile updates. Returns [{ type: 'same' | 'add' | 'del', text }].
export function lineDiff(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  const n = a.length, m = b.length, w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) out.push({ type: 'del', text: a[i++] });
    else out.push({ type: 'add', text: b[j++] });
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

// Collapse long unchanged runs to `context` lines around each change.
export function withContext(diff, context = 2) {
  const keep = diff.map(d => d.type !== 'same');
  const near = diff.map((_, k) => {
    for (let x = Math.max(0, k - context); x <= Math.min(diff.length - 1, k + context); x++) if (keep[x]) return true;
    return false;
  });
  const out = [];
  let skipped = 0;
  diff.forEach((d, k) => {
    if (near[k]) {
      if (skipped) out.push({ type: 'skip', text: `${skipped} unchanged line${skipped > 1 ? 's' : ''}` });
      skipped = 0;
      out.push(d);
    } else skipped++;
  });
  if (skipped) out.push({ type: 'skip', text: `${skipped} unchanged line${skipped > 1 ? 's' : ''}` });
  return out;
}
