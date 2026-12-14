import type { ReactNode } from 'react';
import { createElement as h } from 'react';

/**
 * Creston's official social and contact links, shown in the menu and the footer. Every link opens in a new tab.
 * Add an entry only once the account is confirmed as official. WhatsApp is not listed yet: add it when the
 * official business number is provided, e.g. { label: 'WhatsApp', link: 'https://wa.me/<number>', icon: ... }.
 */
export type SocialLink = { label: string; link: string; icon?: ReactNode };

/** Instagram glyph (outline camera), drawn with currentColor so it follows the surrounding text colour. */
export const InstagramIcon = () => h('svg', { viewBox: '0 0 24 24', width: '1em', height: '1em', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
  h('rect', { x: 2.5, y: 2.5, width: 19, height: 19, rx: 5.5 }),
  h('circle', { cx: 12, cy: 12, r: 4.2 }),
  h('circle', { cx: 17.4, cy: 6.6, r: 0.9, fill: 'currentColor', stroke: 'none' }));

export const SOCIAL_LINKS: SocialLink[] = [
  { label: 'Instagram', link: 'https://www.instagram.com/crestonstudio12/', icon: h(InstagramIcon) },
];
