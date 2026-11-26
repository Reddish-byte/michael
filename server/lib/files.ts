import net from 'node:net';
import { config } from '../config';

const EXT: Record<string, (b: Buffer) => boolean> = {
  png: (b) => b.subarray(0, 4).toString('hex') === '89504e47',
  jpg: (b) => b.subarray(0, 3).toString('hex') === 'ffd8ff',
  jpeg: (b) => b.subarray(0, 3).toString('hex') === 'ffd8ff',
  gif: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  webp: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  pdf: (b) => b.subarray(0, 4).toString('latin1') === '%PDF',
  zip: (b) => b.subarray(0, 2).toString('latin1') === 'PK',
  docx: (b) => b.subarray(0, 2).toString('latin1') === 'PK',
  xlsx: (b) => b.subarray(0, 2).toString('latin1') === 'PK',
  pptx: (b) => b.subarray(0, 2).toString('latin1') === 'PK',
  doc: (b) => b.subarray(0, 4).toString('hex') === 'd0cf11e0',
  xls: (b) => b.subarray(0, 4).toString('hex') === 'd0cf11e0',
  ppt: (b) => b.subarray(0, 4).toString('hex') === 'd0cf11e0',
  mp4: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp',
  mov: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp',
  webm: (b) => b.subarray(0, 4).toString('hex') === '1a45dfa3',
  mp3: (b) => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  txt: (b) => !b.subarray(0, 8192).includes(0),
  csv: (b) => !b.subarray(0, 8192).includes(0),
  svg: (b) => { const t = b.subarray(0, 200_000).toString('utf8'); return /<svg[\s>]/i.test(t) && !/<script|javascript:|\son\w+\s*=/i.test(t); },
};
export const ALLOWED_EXTENSIONS = Object.keys(EXT);

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', svg: 'image/svg+xml',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', txt: 'text/plain', csv: 'text/csv', zip: 'application/zip',
};

export const CATEGORIES = ['logo', 'brand_guidelines', 'photography', 'video', 'document', 'screenshot', 'design_reference', 'content', 'other'] as const;

export function safeName(name: string) {
  return name.replace(/[\\/\0]/g, '_').replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'file';
}

export function validateUpload(name: string, buf: Buffer): { ok: true; ext: string; mime: string } | { ok: false; error: string } {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (!EXT[ext]) return { ok: false, error: `File type ".${ext}" is not allowed.` };
  if (buf.length === 0) return { ok: false, error: 'File is empty.' };
  if (buf.length > config.maxUploadBytes) return { ok: false, error: `File exceeds ${Math.round(config.maxUploadBytes / 1048576)}MB.` };
  if (!EXT[ext](buf)) return { ok: false, error: 'File content does not match its extension.' };
  return { ok: true, ext, mime: MIME[ext] ?? 'application/octet-stream' };
}

/** ClamAV (clamd INSTREAM). Without CLAMAV_HOST files are stored as "unscanned" and shown as such — never "clean". */
export function scanBuffer(buf: Buffer): Promise<'clean' | 'infected' | 'unscanned' | 'error'> {
  if (!config.clamavHost) return Promise.resolve('unscanned');
  return new Promise((resolve) => {
    const [host, port] = config.clamavHost.split(':');
    const sock = net.connect({ host, port: Number(port || 3310) });
    let out = ''; const done = (r: any) => { sock.destroy(); resolve(r); };
    sock.setTimeout(30_000, () => done('error'));
    sock.on('error', () => done('error'));
    sock.on('data', (d) => (out += d.toString()));
    sock.on('end', () => done(/FOUND/.test(out) ? 'infected' : /OK/.test(out) ? 'clean' : 'error'));
    sock.on('connect', () => {
      sock.write('zINSTREAM\0');
      for (let i = 0; i < buf.length; i += 65536) {
        const chunk = buf.subarray(i, i + 65536); const len = Buffer.alloc(4); len.writeUInt32BE(chunk.length); sock.write(len); sock.write(chunk);
      }
      sock.write(Buffer.alloc(4));
    });
  });
}
