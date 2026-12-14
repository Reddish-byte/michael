import { MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import AccordionGallery from './reactbits/AccordionGallery.jsx';
import { GALLERY } from '../config/gallery';
import { useIsMobile } from '../lib/env';

/**
 * "Built for business": the kinds of sites clients come for (the Selected work section shows the real projects).
 * Panels link into the existing order flow. Clicks on an already-open panel route client-side instead of reloading.
 */
export function BusinessGallery() {
  const mobile = useIsMobile(); const nav = useNavigate();
  const items = GALLERY.map((g) => ({ image: g.image, label: g.label, alt: g.alt, link: g.link }));
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented) return; // the gallery opened a closed panel instead of following its link
    const a = (e.target as HTMLElement).closest('a.ag-panel') as HTMLAnchorElement | null;
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    const url = new URL(a.href);
    if (url.origin === location.origin) { e.preventDefault(); nav(url.pathname + url.hash); }
  };
  return (
    <div className="biz-gallery" onClick={onClick}>
      <AccordionGallery items={items} defaultIndex={0} overlayColor="#050506" accentColor="#dcc9a1" textColor="#fff3dc" grayscale
        height={mobile ? 420 : 480} orientation={mobile ? 'vertical' : 'horizontal'} trigger="hover" radius={18} />
    </div>
  );
}
