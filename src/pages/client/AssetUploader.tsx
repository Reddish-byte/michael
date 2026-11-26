import { DragEvent, useRef, useState } from 'react';
import { api, upload, bytes } from '../../lib/api';
import { useLoad, errMsg, useToast } from '../../components/ui';

const CATS: [string, string][] = [['logo', 'Logo'], ['brand_guidelines', 'Brand guidelines'], ['photography', 'Photos'], ['video', 'Video'], ['document', 'Document'], ['screenshot', 'Screenshot'], ['design_reference', 'Design reference'], ['content', 'Content / copy'], ['other', 'Other']];
const scanLabel = (s: string) => (s === 'clean' ? 'Scanned clean' : s === 'infected' ? 'Blocked' : s === 'error' ? 'Scan failed' : 'Not yet scanned');

type Item = { key: string; name: string; pct: number; error?: string };

/** Multi-file upload with category, description and real progress. Works for enquiries (/enquiries/:id) and projects (/projects/:id). */
export function AssetUploader({ enquiryId, projectId, kind, onDone }: { enquiryId?: string; projectId?: string; kind?: 'deliverable' | 'client'; onDone?: () => void }) {
  const base = projectId ? `/projects/${projectId}` : `/enquiries/${enquiryId}`;
  const list = useLoad(() => (enquiryId ? api(`/enquiries/${enquiryId}`).then((r) => r.assets) : Promise.resolve([])), [enquiryId]);
  const [cat, setCat] = useState('other'); const [desc, setDesc] = useState(''); const [items, setItems] = useState<Item[]>([]); const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null); const toast = useToast();

  const send = async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      const key = Math.random().toString(36).slice(2); setItems((p) => [...p, { key, name: f.name, pct: 0 }]);
      const fd = new FormData(); fd.append('file', f); fd.append('category', cat); fd.append('description', desc); if (kind) fd.append('kind', kind);
      try { await upload(`${base}/assets`, fd, (pct) => setItems((p) => p.map((i) => (i.key === key ? { ...i, pct } : i)))); setItems((p) => p.filter((i) => i.key !== key)); await list.reload(); onDone?.(); }
      catch (e) { setItems((p) => p.map((i) => (i.key === key ? { ...i, error: errMsg(e) } : i))); }
    }
    setDesc('');
  };
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) send(e.dataTransfer.files); };
  const remove = async (id: string) => { try { await api(`/assets/${id}`, { method: 'DELETE' }); await list.reload(); } catch (e) { toast(errMsg(e), true); } };

  return (
    <div className="stack">
      <div className="row" role="group" aria-label="File category" style={{ gap: 6 }}>{CATS.map(([v, l]) => <button key={v} className="chip" aria-pressed={cat === v} style={cat === v ? { background: 'rgba(255,243,220,.16)', color: '#fff', borderColor: 'rgba(255,243,220,.6)' } : undefined} onClick={() => setCat(v)}>{l}</button>)}</div>
      <input className="input input--sm" placeholder="Short description (optional) — applies to the next files you add" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={500} />
      <div className={`drop ${over ? 'over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
        <p style={{ marginBottom: 12 }}>Drag files here, or</p>
        <button className="btn btn--sm" onClick={() => input.current?.click()}>Choose files</button>
        <input ref={input} type="file" multiple hidden onChange={(e) => e.target.files && send(e.target.files)} />
        <p className="tiny" style={{ marginTop: 12 }}>Images, PDF, Office documents, ZIP, audio and video up to 25 MB each. Files are checked, stored privately and only visible to you and the studio.</p>
      </div>
      {items.map((i) => (<div className="file" key={i.key}><span className="small">{i.name}</span><span className={`tiny ${i.error ? 'err' : 'muted'}`}>{i.error ?? `${i.pct}%`}</span><div className="prog"><i style={{ width: `${i.pct}%` }} /></div>{i.error && <button className="link tiny" onClick={() => setItems((p) => p.filter((x) => x.key !== i.key))}>Dismiss</button>}</div>))}
      {(list.data ?? []).map((a: any) => (<div className="file" key={a.id}><div><div className="small">{a.original_name}</div><div className="tiny muted">{CATS.find((c) => c[0] === a.category)?.[1] ?? a.category} · {bytes(a.size)} · {scanLabel(a.scan_status)}{a.description ? ` · ${a.description}` : ''}</div></div><button className="link tiny" onClick={() => remove(a.id)}>Remove</button></div>))}
    </div>
  );
}
