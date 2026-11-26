// Single source of truth for the public showcase. Only verified facts are stated as facts.
// `verification` records exactly what was (and was not) checked on 26 Nov 2026.
//
// CONFIDENTIAL WORK IS DELIBERATELY ABSENT: internal/company software must never be listed
// here, in screenshots, or in descriptions without the owner's explicit permission.
export type Project = {
  id: string; title: string; kind: string; status: 'live' | 'preview' | 'planning';
  statusLabel: string; url?: string; preview?: string; video?: string; summary: string; points: string[]; stack: string[];
  verification: string; verified: boolean;
};

export const PROJECTS: Project[] = [
  {
    id: 'konre', title: 'Kon-Re Energy', kind: 'Corporate website', status: 'live', statusLabel: 'Live', url: 'https://kon-re.com', preview: '/media/konre-hero.jpg',
    summary: 'Website for Kon-Re Energy Limited, a Nigerian-owned energy investment company focused on acquiring, operating and growing strategic energy assets.',
    points: ['Full-bleed cinematic hero with clear dual calls to action', 'Sections for About, Services, Projects and Governance', 'Published and served live at kon-re.com'],
    stack: ['Framer'], verified: true, verification: 'Opened and screenshotted live on 26 Nov 2026. The site is published on Framer.',
  },
  {
    id: 'aurelia', title: 'Aurelia · Meridian Quay', kind: 'Real-estate development site', status: 'preview', statusLabel: 'Hosted preview',
    url: 'https://incandescent-piroshki-c4914f.netlify.app/', preview: '/media/aurelia-hero.jpg',
    summary: 'Fifteen storeys of waterfront residences at Meridian Quay, presented as a real-time architectural visualisation of the development.',
    points: ['Real-time 3D waterfront scene with a loading sequence', 'Sections: Overview, Explore, Floors, Residences, The Development, Contact', '“Book a viewing” call to action'],
    stack: [], verified: true, verification: 'Opened live on 26 Nov 2026 (Netlify-hosted build). A custom domain was not provided, and this build has not been matched to any other project name.',
  },
  {
    id: 'posh-men', title: 'Posh Men', kind: 'Luxury menswear', status: 'preview', statusLabel: 'Hosted preview',
    url: 'https://reliable-frangollo-f5ede1.netlify.app/', preview: '/media/poshmen-hero.jpg', video: '/media/poshmen.mp4',
    summary: '“The Art of Being” — a gold-on-black luxury menswear storefront with collections, philosophy, atelier and journal sections.',
    points: ['Gold-gradient display typography on obsidian', 'Collections · Philosophy · Atelier · Journal', '“Shop now” and “Explore collections” calls to action'],
    stack: [], verified: true, verification: 'Opened and recorded live on 26 Nov 2026 from its Netlify build. poshmen.design (the intended domain) was not reachable from the build environment, and checkout/e-commerce behaviour was not tested.',
  },
  {
    id: 'posh-galleria', title: 'Posh Galleria', kind: 'Luxury interior design', status: 'preview', statusLabel: 'Hosted preview',
    url: 'https://poetic-figolla-6a1566.netlify.app/', preview: '/media/poshgalleria-hero.jpg', video: '/media/poshgalleria.mp4',
    summary: '“Where Space Becomes Art.” Bespoke luxury interiors with a portfolio, services and a consultation booking call to action.',
    points: ['Editorial serif typography with gold accents', 'Portfolio · Services · Contact', '“Book consultation” call to action'],
    stack: [], verified: true, verification: 'Opened and recorded live on 26 Nov 2026 from its Netlify build. The site presents itself as interior design; poshgalleria.design was not reachable from the build environment, and any e-commerce features were not tested.',
  },
  {
    id: 'twin-estate', title: 'Twin Estate', kind: 'Proposal · Phase 1', status: 'planning', statusLabel: 'Proposal only',
    summary: 'A separate real-estate project. The Phase 1 proposal and research (including a video shot map) are complete; it has not been built or launched.',
    points: ['Phase 1 proposal and research completed', 'Shot map prepared for the cinematic direction', 'Not a built or live website'],
    stack: [], verified: false, verification: 'Status is as reported by the owner. The project folder was not available in the build environment, so the proposal itself was not reviewed and no design is shown.',
  },
];
