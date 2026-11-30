/** Pure vector math shared by the worker, the backend and tests. */
export const toBlob = (vector: Float32Array) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
export const fromBlob = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
export function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
export function normalize(vector: Float32Array) {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}
/** Normalized mean of a session's chunk vectors, optionally truncated (Matryoshka). */
export function centroid(vectors: Float32Array[], dimensions = vectors[0]?.length ?? 0) {
  const result = new Float32Array(dimensions);
  for (const vector of vectors) for (let i = 0; i < dimensions; i++) result[i] += vector[i];
  return normalize(result);
}

/** Strongest similar pairs (i < j), at most `perNode` per session. Brute force; run off the API thread. */
export function similarPairs(vectors: Float32Array[], threshold: number, perNode: number) {
  const candidates: [number, number, number][] = [];
  for (let i = 0; i < vectors.length; i++) for (let j = i + 1; j < vectors.length; j++) {
    const score = dot(vectors[i], vectors[j]);
    if (score >= threshold) candidates.push([i, j, score]);
  }
  candidates.sort((a, b) => b[2] - a[2]);
  const used = new Uint16Array(vectors.length), pairs: [number, number, number][] = [];
  for (const pair of candidates) if (used[pair[0]] < perNode && used[pair[1]] < perNode) { used[pair[0]]++; used[pair[1]]++; pairs.push(pair); }
  return pairs;
}

export const topicCount = (sessions: number) => sessions < 12 ? 0 : Math.max(2, Math.min(36, Math.round(Math.sqrt(sessions / 2.5))));

/** Deterministic spherical k-means. Previous centroids keep topic IDs stable between runs. */
export function kmeans(vectors: Float32Array[], k: number, previous: Float32Array[] = [], iterations = 25) {
  const dimensions = vectors[0]?.length ?? 0;
  k = Math.min(k, vectors.length);
  if (!k) return { assignments: new Int32Array(vectors.length), centroids: [] as Float32Array[] };
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const centroids = previous.filter((c) => c.length === dimensions).slice(0, k).map((c) => c.slice());
  const nearest = new Float64Array(vectors.length).fill(Infinity);
  for (const c of centroids) vectors.forEach((v, i) => { nearest[i] = Math.min(nearest[i], 1 - dot(v, c)); });
  if (!centroids.length) { centroids.push(vectors[Math.floor(random() * vectors.length)].slice()); vectors.forEach((v, i) => { nearest[i] = 1 - dot(v, centroids[0]); }); }
  while (centroids.length < k) { // k-means++ for new topics
    let total = 0;
    for (const distance of nearest) total += distance * distance;
    let target = random() * total, index = 0;
    while (index < vectors.length - 1 && (target -= nearest[index] ** 2) > 0) index++;
    const next = vectors[index].slice();
    centroids.push(next);
    vectors.forEach((v, i) => { nearest[i] = Math.min(nearest[i], 1 - dot(v, next)); });
  }
  const assignments = new Int32Array(vectors.length).fill(-1);
  for (let iteration = 0; iteration < iterations; iteration++) {
    let changed = 0;
    vectors.forEach((v, i) => {
      let best = 0, score = -Infinity;
      centroids.forEach((c, j) => { const s = dot(v, c); if (s > score) { score = s; best = j; } });
      if (assignments[i] !== best) { assignments[i] = best; changed++; }
    });
    if (!changed) break;
    centroids.forEach((c, j) => {
      const members = vectors.filter((_, i) => assignments[i] === j);
      if (members.length) c.set(centroid(members, dimensions));
    });
  }
  return { assignments, centroids };
}
export function nearestTopic(vector: Float32Array, centroids: Float32Array[]) {
  let best = -1, score = -Infinity;
  centroids.forEach((c, j) => { const s = dot(vector, c); if (s > score) { score = s; best = j; } });
  return best;
}

const STOP = new Set(`the and for that this with you are not but can its have from what how now all any use make let our need should then also just like want them there into when will would your which about more some see one get out dont does was were has had les las los del que por para una con como esto este esta pero hay mas sus son ser ahora todo bien hacer puedes quiero tambien solo cuando donde porque sobre entre otra otro muy ver hola please file files code src lib tsx jsx js ts mjs json yml yaml md html css packages package app apps components component index test tests spec new add fix change update make using used use don it's i'm let's can't won't i'd we're you're here there sure right okay yes thanks gracias also again still other check help look work way thing things something`.split(/\s+/));
const tokenize = (text: string) => (text.replace(/\S*[/\\.@:]\S*/g, ' ').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').match(/\p{L}{3,24}/gu) || []).filter((word) => !STOP.has(word));

/** Class-based TF-IDF: words frequent within one topic and rare across the others. */
export function topicLabels(texts: string[][]) {
  const frequencies = texts.map((group) => { const counts = new Map<string, number>(); for (const text of group) for (const word of tokenize(text)) counts.set(word, (counts.get(word) || 0) + 1); return counts; });
  const spread = new Map<string, number>();
  for (const counts of frequencies) for (const word of counts.keys()) spread.set(word, (spread.get(word) || 0) + 1);
  return frequencies.map((counts) => {
    const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
    const words = [...counts].filter(([, n]) => n > 1).map(([word, n]) => [word, (n / total) * Math.log(1 + texts.length / spread.get(word)!)] as const).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([word]) => word);
    return words.length ? words.join(' · ') : 'Miscellaneous';
  });
}
