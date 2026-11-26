export class ApiError extends Error { constructor(public status: number, message: string, public issues?: string[]) { super(message); } }

export async function api<T = any>(path: string, opts: { method?: string; body?: any; form?: FormData } = {}): Promise<T> {
  const res = await fetch('/api' + path, {
    method: opts.method ?? (opts.body || opts.form ? 'POST' : 'GET'), credentials: 'same-origin',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined, body: opts.form ?? (opts.body ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text(); let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) throw new ApiError(res.status, json?.error ?? `Request failed (${res.status})`, json?.issues);
  return json as T;
}

/** Upload with progress (fetch cannot report upload progress). */
export function upload(path: string, form: FormData, onProgress: (pct: number) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); x.open('POST', '/api' + path);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    x.onload = () => { let j: any = null; try { j = JSON.parse(x.responseText); } catch { /* */ } x.status < 300 ? resolve(j) : reject(new ApiError(x.status, j?.error ?? 'Upload failed')); };
    x.onerror = () => reject(new ApiError(0, 'Network error')); x.send(form);
  });
}

export const naira = (kobo: number | null | undefined) => '₦' + ((kobo ?? 0) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
export const fmtDate = (s?: string | null) => (s ? new Date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
export const fmtDateTime = (s?: string | null) => (s ? new Date(s).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
export const bytes = (n: number) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
