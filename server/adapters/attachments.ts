import type { ImportedAttachment } from './types';

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' ? value : {};

/** Decode only explicit media blocks. References are kept as metadata, never fetched. */
export function recordedAttachments(content: unknown): ImportedAttachment[] | undefined {
  if (!Array.isArray(content)) return;
  const files = content.flatMap((raw): ImportedAttachment[] => {
    const part = object(raw), source = object(part.source), inline = object(part.inlineData ?? part.inline_data);
    const file = object(part.fileData ?? part.file_data);
    if (!['image', 'image_url', 'input_image', 'document', 'file', 'input_file', 'audio', 'input_audio'].includes(part.type)
      && !part.inlineData && !part.inline_data && !part.fileData && !part.file_data) return [];
    const result: ImportedAttachment = {
      name: text(part.filename ?? part.name ?? part.title),
      mime: text(part.mime ?? part.mimeType ?? part.mediaType ?? source.media_type ?? part.media_type ?? inline.mimeType ?? inline.mime_type ?? file.mimeType),
    };
    const uri = text(part.url ?? part.uri ?? (typeof part.image_url === 'string' ? part.image_url : part.image_url?.url) ?? source.url ?? file.fileUri ?? file.file_uri ?? part.file_url);
    const data = text(source.type === 'base64' ? source.data : inline.data ?? part.data ?? part.file_data);
    const encoded = uri?.startsWith('data:') ? uri : data?.startsWith('data:') ? data : undefined;
    if (encoded) {
      const match = /^data:([^;,]*);base64,([A-Za-z0-9+/=\r\n]*)$/.exec(encoded);
      if (match) { result.mime ||= match[1]; result.data = match[2]; }
    } else if (uri) result.uri = uri;
    if (data && /^[A-Za-z0-9+/=\r\n]*$/.test(data) && source.type !== 'blob') result.data = data;
    if (source.type === 'blob' && /^[a-f0-9]{64}$/.test(source.hash ?? data ?? '')) result.sha256 = source.hash ?? data;
    if (typeof part.sizeBytes === 'number' && Number.isSafeInteger(part.sizeBytes) && part.sizeBytes >= 0) result.bytes = part.sizeBytes;
    return [result];
  });
  return files.length ? files : undefined;
}
