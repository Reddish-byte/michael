/**
 * "Built for business" gallery panels. Images live in public/gallery/ (stored locally, never hot-linked).
 * The current images are PLACEHOLDERS: see public/gallery/CREDITS.md for the search terms and how to replace them.
 * When replacing, update `image`, write real `alt` text describing the photo, and fill in `credit`.
 */
export type GalleryPanel = { label: string; image: string; alt: string; link: string; credit?: { name: string; url: string } };

export const GALLERY: GalleryPanel[] = [
  { label: 'Business websites', image: '/gallery/placeholder-business-websites.webp', alt: 'Placeholder for a business website photo', link: '/start' },
  { label: 'E-commerce', image: '/gallery/placeholder-e-commerce.webp', alt: 'Placeholder for an online shop photo', link: '/start' },
  { label: 'Booking systems', image: '/gallery/placeholder-booking-systems.webp', alt: 'Placeholder for a booking system photo', link: '/start' },
  { label: 'Mobile-first', image: '/gallery/placeholder-mobile-first.webp', alt: 'Placeholder for a mobile website photo', link: '/start' },
  { label: '3D experiences', image: '/gallery/placeholder-3d-experiences.webp', alt: 'Placeholder for a 3D experience photo', link: '/start' },
  { label: 'Brand refresh', image: '/gallery/placeholder-brand-refresh.webp', alt: 'Placeholder for a brand refresh photo', link: '/start' },
];
