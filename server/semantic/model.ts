import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Pinned, hash-verified model files. Changing any field re-embeds every session. */
export const MODEL = {
  id: 'onnx-community/embeddinggemma-300m-ONNX',
  name: 'EmbeddingGemma 300M (8-bit)',
  license: 'Gemma Terms of Use',
  revision: '5090578d9565bb06545b4552f76e6bc2c93e4a66',
  dimensions: 768,
  maxTokens: 512,
  files: [
    { path: 'tokenizer.json', size: 20_323_312, sha256: '4dda02faaf32bc91031dc8c88457ac272b00c1016cc679757d1c441b248b9c47' },
    { path: 'tokenizer_config.json', size: 1_156_830, sha256: '3ca953eea6c3c9fcda9cf3df22949ff18b216f7c74bd6459230f3f1013953f3a' },
    { path: 'onnx/model_quantized.onnx', size: 567_874, sha256: '172efde319fe1542dc41f31be6154910b05b78f7a861c265c4600eec906bd6d8' },
    { path: 'onnx/model_quantized.onnx_data', size: 308_890_624, sha256: '705626e28e4c23c82ade34566b4197d97f534c12275fa406dfb71e9937d388c0' },
  ],
} as const;
export const MODEL_KEY = `${MODEL.id}@${MODEL.revision.slice(0, 12)}:q8:${MODEL.dimensions}`;
export const MODEL_BYTES = MODEL.files.reduce((total, file) => total + file.size, 0);
// EmbeddingGemma's task prompts. Queries and documents use different prefixes.
export const queryText = (text: string) => `task: search result | query: ${text}`;
export const documentText = (title: string, text: string) => `title: ${title.replace(/\s+/g, ' ').trim() || 'none'} | text: ${text}`;

/** Model files live beside the library database, never in the repository or app bundle. */
export const modelDirectory = (databasePath: string) => join(dirname(databasePath), 'models', `embeddinggemma-300m-${MODEL.revision.slice(0, 12)}`);
/** Size checks keep startup cheap; downloads are hashed before they are moved into place. */
export const modelReady = (directory: string) => MODEL.files.every((file) => {
  try { return statSync(join(directory, file.path)).size === file.size; } catch { return false; }
});

async function sha256(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Download only model weights and tokenizer files. Requests carry no session data. */
export async function downloadModel(directory: string, progress: (received: number, total: number) => void, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  let received = 0;
  for (const file of MODEL.files) {
    const target = join(directory, file.path);
    if (existsSync(target) && statSync(target).size === file.size) { received += file.size; progress(received, MODEL_BYTES); continue; }
    await mkdir(dirname(target), { recursive: true });
    const partial = `${target}.download`;
    const response = await fetcher(`https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/${file.path}`, { signal, redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`Model download failed (${response.status}).`);
    let fileBytes = 0;
    const counted = Readable.fromWeb(response.body as never).on('data', (chunk: Buffer) => {
      fileBytes += chunk.length; progress(received + fileBytes, MODEL_BYTES);
    });
    try {
      await pipeline(counted, createWriteStream(partial, { mode: 0o600 }), { signal });
      if (fileBytes !== file.size || await sha256(partial) !== file.sha256) throw new Error('Downloaded model file failed verification.');
      await rename(partial, target);
    } catch (error) { await rm(partial, { force: true }); throw error; }
    received += file.size;
  }
}
