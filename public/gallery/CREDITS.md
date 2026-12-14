# Gallery photo credits

**Status: placeholders.** The images in this folder named `placeholder-*.webp` are temporary.
No real photos have been downloaded yet (fetching stock photos was not permitted from the build environment), so each panel shows a labelled
placeholder. Replace all six before launch: they are visibly marked "PLACEHOLDER" on the live page.

## How to replace a placeholder
1. Search **Unsplash** (https://unsplash.com) or **Pexels** (https://www.pexels.com) with the terms below.
   Prefer people and settings that look Nigerian or African where good photos exist.
   On Unsplash, avoid photos marked **Unsplash+** (they are not under the free licence).
2. Resize to about **900 × 1200** (portrait) and export to **WebP under 200 KB**, for example:
   `convert photo.jpg -resize 900x1200^ -gravity center -extent 900x1200 -quality 78 business-websites.webp`
3. Save it here (`public/gallery/`), then in `src/config/gallery.ts` update that panel's `image`, `alt` and `credit`.
4. Record the credit in the table below, then delete the placeholder file.

| Panel | Placeholder file | Search terms | Photographer | Source URL |
|---|---|---|---|---|
| Business websites | `placeholder-business-websites.webp` | "designer desk laptop website", "african designer laptop" | — | — |
| E-commerce | `placeholder-e-commerce.webp` | "small business owner laptop", "nigerian shop owner laptop", "african boutique owner" | — | — |
| 3D experiences | `placeholder-3d-experiences.webp` | "abstract dark 3d render", "dark abstract tech" | — | — |
| Mobile-first | `placeholder-mobile-first.webp` | "phone showing website", "african woman smartphone" | — | — |
| Booking systems | `placeholder-booking-systems.webp` | "salon owner laptop", "african cafe owner laptop", "barber shop laptop" | — | — |
| Brand refresh | `placeholder-brand-refresh.webp` | "team whiteboard planning website", "african team whiteboard", "code editor monitor night" | — | — |

Both Unsplash and Pexels licences allow free commercial use; credit is not required but is kept here as good practice.
