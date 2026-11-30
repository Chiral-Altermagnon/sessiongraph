import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ort from 'onnxruntime-web';
import { Tokenizer } from '@huggingface/tokenizers';
import { MODEL } from './model';
import { kmeans, nearestTopic, normalize, similarPairs, topicLabels } from './vectors';

/** Local inference only: reads verified model files and returns vectors. No I/O beyond the model directory. */
export type WorkerRequest =
  | { type: 'embed'; id: number; texts: string[] }
  | { type: 'cluster'; id: number; vectors: Float32Array; dimensions: number; clustered: Uint8Array; texts: string[]; k: number; previous: Float32Array }
  | { type: 'pairs'; id: number; vectors: Float32Array; dimensions: number; threshold: number; perNode: number };
export type WorkerResponse =
  | { id: number; type: 'embedded'; vectors: Float32Array }
  | { id: number; type: 'clustered'; assignments: Int32Array; centroids: Float32Array; labels: string[] }
  | { id: number; type: 'paired'; pairs: Float32Array }
  | { id: number; type: 'error'; message: string };

const { directory, threads } = workerData as { directory: string; threads: number };
let loaded: Promise<{ tokenizer: Tokenizer; session: ort.InferenceSession }> | undefined;
function load() {
  return loaded ??= (async () => {
    ort.env.wasm.numThreads = threads;
    const read = (path: string) => readFileSync(join(directory, path));
    const tokenizer = new Tokenizer(JSON.parse(read('tokenizer.json').toString('utf8')), JSON.parse(read('tokenizer_config.json').toString('utf8')));
    const session = await ort.InferenceSession.create(read('onnx/model_quantized.onnx'), {
      executionProviders: ['wasm'], externalData: [{ path: 'model_quantized.onnx_data', data: read('onnx/model_quantized.onnx_data') }],
    });
    return { tokenizer, session };
  })();
}

async function embed(texts: string[]) {
  const { tokenizer, session } = await load();
  const encoded = texts.map((text) => tokenizer.encode(text).ids.slice(0, MODEL.maxTokens));
  const length = Math.max(1, ...encoded.map((ids) => ids.length));
  const ids = new BigInt64Array(encoded.length * length), mask = new BigInt64Array(encoded.length * length);
  encoded.forEach((row, r) => row.forEach((id, c) => { ids[r * length + c] = BigInt(id); mask[r * length + c] = 1n; }));
  const result = await session.run({
    input_ids: new ort.Tensor('int64', ids, [encoded.length, length]),
    attention_mask: new ort.Tensor('int64', mask, [encoded.length, length]),
  });
  const output = result.sentence_embedding.data as Float32Array, width = result.sentence_embedding.dims[1];
  const vectors = new Float32Array(encoded.length * MODEL.dimensions);
  for (let r = 0; r < encoded.length; r++) vectors.set(normalize(output.slice(r * width, r * width + MODEL.dimensions)), r * MODEL.dimensions);
  return vectors;
}

function cluster(request: Extract<WorkerRequest, { type: 'cluster' }>) {
  const { dimensions } = request, rows = request.vectors.length / dimensions;
  const all = Array.from({ length: rows }, (_, i) => request.vectors.subarray(i * dimensions, (i + 1) * dimensions));
  const members = all.filter((_, i) => request.clustered[i]);
  const previous = Array.from({ length: request.previous.length / dimensions }, (_, i) => request.previous.slice(i * dimensions, (i + 1) * dimensions));
  const { centroids } = kmeans(members, request.k, previous);
  const assignments = Int32Array.from(all, (vector) => nearestTopic(vector, centroids));
  const groups: string[][] = centroids.map(() => []);
  assignments.forEach((topic, i) => { if (request.clustered[i] && topic >= 0) groups[topic].push(request.texts[i]); });
  const flat = new Float32Array(centroids.length * dimensions);
  centroids.forEach((c, i) => flat.set(c, i * dimensions));
  return { assignments, centroids: flat, labels: topicLabels(groups) };
}

// One inference at a time per session; ONNX sessions are not run concurrently.
const queued: WorkerRequest[] = [];
let busy = false;
parentPort!.on('message', (request: WorkerRequest) => { queued.push(request); void pump(); });
async function pump() {
  if (busy) return;
  busy = true;
  try { for (let next = queued.shift(); next; next = queued.shift()) await handle(next); }
  finally { busy = false; }
}
async function handle(request: WorkerRequest) {
  try {
    if (request.type === 'embed') {
      const vectors = await embed(request.texts);
      parentPort!.postMessage({ id: request.id, type: 'embedded', vectors } satisfies WorkerResponse, [vectors.buffer]);
    } else if (request.type === 'pairs') {
      const rows = request.vectors.length / request.dimensions;
      const vectors = Array.from({ length: rows }, (_, i) => request.vectors.subarray(i * request.dimensions, (i + 1) * request.dimensions));
      const pairs = Float32Array.from(similarPairs(vectors, request.threshold, request.perNode).flat());
      parentPort!.postMessage({ id: request.id, type: 'paired', pairs } satisfies WorkerResponse, [pairs.buffer]);
    } else {
      const result = cluster(request);
      parentPort!.postMessage({ id: request.id, type: 'clustered', ...result } satisfies WorkerResponse, [result.assignments.buffer, result.centroids.buffer]);
    }
  } catch (error) {
    parentPort!.postMessage({ id: request.id, type: 'error', message: error instanceof Error ? error.message : 'Semantic worker failed.' } satisfies WorkerResponse);
  }
}
