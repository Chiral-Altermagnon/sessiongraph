import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MODEL } from './model';
import type { WorkerRequest, WorkerResponse } from './worker';

export interface ClusterInput { vectors: Float32Array[]; clustered: boolean[]; texts: string[]; k: number; previous: Float32Array[] }
export interface ClusterResult { assignments: Int32Array; centroids: Float32Array[]; labels: string[] }
/** Inference boundary. Production uses a worker thread; tests inject a deterministic engine. */
export interface SemanticEngine {
  embed(texts: string[]): Promise<Float32Array[]>;
  cluster(input: ClusterInput): Promise<ClusterResult>;
  /** Strong similar pairs [i, j, score] between session vectors. */
  pairs(vectors: Float32Array[], threshold: number, perNode: number): Promise<[number, number, number][]>;
  close(): void;
}

const split = (flat: Float32Array, dimensions: number) => Array.from({ length: flat.length / dimensions }, (_, i) => flat.slice(i * dimensions, (i + 1) * dimensions));
const join = (vectors: Float32Array[], dimensions: number) => { const flat = new Float32Array(vectors.length * dimensions); vectors.forEach((v, i) => flat.set(v.subarray(0, dimensions), i * dimensions)); return flat; };

/** Runs WASM inference off the API thread. The worker exits after idling so CLIs and the app release memory. */
export class WorkerEngine implements SemanticEngine {
  private worker?: Worker;
  private next = 0;
  private pending = new Map<number, { resolve: (value: WorkerResponse) => void; reject: (error: Error) => void }>();
  private idle?: ReturnType<typeof setTimeout>;
  constructor(private directory: string, private idleMs = 300_000, private threads = Math.max(1, Math.min(16, cpus().length - 1))) {}
  private spawn() {
    const workerData = { directory: this.directory, threads: this.threads };
    // Bundled builds ship semantic-worker.mjs beside the server; source runs load TypeScript through tsx.
    const bundled = new URL('./semantic-worker.mjs', import.meta.url);
    const worker = existsSync(fileURLToPath(bundled)) ? new Worker(bundled, { workerData })
      : new Worker(new URL('./worker.ts', import.meta.url), { workerData, execArgv: ['--import', 'tsx'] });
    worker.on('message', (message: WorkerResponse) => {
      const request = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.type === 'error') request?.reject(new Error(message.message)); else request?.resolve(message);
      this.settle();
    });
    const fail = (error: Error) => {
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      if (this.worker === worker) this.worker = undefined;
    };
    worker.on('error', fail);
    worker.on('exit', (code) => fail(new Error(`Semantic worker stopped (${code}).`)));
    return worker;
  }
  private settle() {
    if (this.pending.size) return;
    this.worker?.unref();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), this.idleMs);
    this.idle.unref();
  }
  private request(message: WorkerRequest extends infer R ? R extends unknown ? Omit<R, 'id'> : never : never, transfer: ArrayBuffer[] = []) {
    clearTimeout(this.idle);
    this.worker ??= this.spawn();
    this.worker.ref();
    const id = ++this.next;
    return new Promise<WorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ ...message, id }, transfer);
    });
  }
  async embed(texts: string[]) {
    if (!texts.length) return [];
    const response = await this.request({ type: 'embed', texts });
    if (response.type !== 'embedded') throw new Error('Unexpected semantic worker response.');
    return split(response.vectors, MODEL.dimensions);
  }
  async cluster(input: ClusterInput) {
    const dimensions = input.vectors[0]?.length ?? 0;
    if (!dimensions) return { assignments: new Int32Array(), centroids: [], labels: [] };
    const vectors = join(input.vectors, dimensions), previous = join(input.previous, dimensions);
    const response = await this.request({ type: 'cluster', vectors, dimensions, clustered: Uint8Array.from(input.clustered, Number), texts: input.texts, k: input.k, previous }, [vectors.buffer, previous.buffer]);
    if (response.type !== 'clustered') throw new Error('Unexpected semantic worker response.');
    return { assignments: response.assignments, centroids: split(response.centroids, dimensions), labels: response.labels };
  }
  async pairs(vectors: Float32Array[], threshold: number, perNode: number) {
    const dimensions = vectors[0]?.length ?? 0;
    if (!dimensions) return [];
    const flat = join(vectors, dimensions);
    const response = await this.request({ type: 'pairs', vectors: flat, dimensions, threshold, perNode }, [flat.buffer]);
    if (response.type !== 'paired') throw new Error('Unexpected semantic worker response.');
    return Array.from({ length: response.pairs.length / 3 }, (_, i) => [response.pairs[i * 3], response.pairs[i * 3 + 1], response.pairs[i * 3 + 2]] as [number, number, number]);
  }
  close() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
  }
}
