/**
 * "Built for business" gallery panels. Images live in public/gallery/ (stored locally, never hot-linked).
 * Each photo is 900 × 1200 WebP. Photo credits are also listed in public/gallery/CREDITS.md.
 */
export type GalleryPanel = { label: string; image: string; alt: string; link: string; credit?: { name: string; url: string } };

export const GALLERY: GalleryPanel[] = [
  { label: 'Business websites', image: '/gallery/business-websites.webp', alt: 'A woman works on a laptop while seated on a sofa.', link: '/start', credit: { name: 'Christina @ wocintechchat.com', url: 'https://unsplash.com/photos/woman-in-black-coat-using-macbook-8jwCWlsBys8' } },
  { label: 'E-commerce', image: '/gallery/e-commerce.webp', alt: 'Colorful patterned fabrics hang on display in a shop.', link: '/start', credit: { name: 'WyteShot', url: 'https://unsplash.com/photos/colorful-textiles-with-intricate-patterns-hanging-on-display-Q43GOm-D06k' } },
  { label: 'Booking systems', image: '/gallery/booking-systems.webp', alt: 'A client smiles as a stylist braids her hair.', link: '/start', credit: { name: 'Patrick Marah', url: 'https://unsplash.com/photos/a-woman-smiling-while-getting-her-hair-cut-tS4DRCx3Sfw' } },
  { label: 'Mobile-first', image: '/gallery/mobile-first.webp', alt: 'A woman smiles while checking her smartphone.', link: '/start', credit: { name: 'Christina @ wocintechchat.com', url: 'https://unsplash.com/photos/woman-using-smartphone-NMmQQE-N-_Y' } },
  { label: '3D experiences', image: '/gallery/3d-experiences.webp', alt: 'Dark teal abstract curves form a smooth 3D-like shape.', link: '/start', credit: { name: 'Pawel Czerwinski', url: 'https://unsplash.com/photos/a-black-and-green-background-with-wavy-lines-V558Lx_ji6I' } },
  { label: 'Brand refresh', image: '/gallery/brand-refresh.webp', alt: 'A hand sketches a website layout on a whiteboard.', link: '/start', credit: { name: 'Kaleidico', url: 'https://unsplash.com/photos/two-people-drawing-on-whiteboard-26MJGnCM0Wc' } },
];
