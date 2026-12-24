/** Images that fit their frames, carry meaning, and are visually inspected: reuse first, compose cleanly when none exist. */
import type { Skill } from "./index";

export const imageryAndMedia: Skill = {
  id: "imagery-and-media",
  title: "Imagery and media",
  summary: "Use when choosing, inspecting, uploading, drawing or describing images.",
  body: `Choose, inspect, prepare, and describe images so they carry real meaning, fit their frames without distortion, and load fast. Use list_media to find existing assets and view_media to inspect actual image pixels directly before writing alt text, setting focal points, or placing a hero image.

## Find and inspect first
1. Check the slot's expected frame: aspect ratio, crop, and display size (16:10 hero, 4:3 card, 1:1 avatar, 1200x630 share image).
2. Call list_media to see available files, dimensions, MIME types, and existing alt text.
3. Call view_media on candidate images when writing alt text, choosing focal points, or matching color palette and mood so your description and crop match what the pixels actually show.
4. Prefer the person's own photos and screenshots. Attached reference images are for visual inspiration only unless uploaded to Media.

## When you have no images
- Never place empty gray placeholder boxes, broken URLs, or fabricated photos of people, offices, or products.
- Design the page around strong typography, hairline rules, structured editorial lists, real interface diagrams, tables, or clean subject-specific inline SVG marks instead (design-direction).
- Tell the person in one line the exact asset spec if a real photo would elevate a specific slot ("a 16:10 hero photo, at least 1400x875, subject on the right").

## Create and upload
- Icons, brand marks, and crisp diagrams: draw clean inline SVG (explicit viewBox, simple geometric paths, currentColor so light and dark themes work automatically, 1.5 to 2px stroke at 24px) or upload via upload_media.
- Raster uploads (PNG, JPEG, WebP, AVIF): upload only files the person supplied, or call import_media_from_url for a public address they gave or a properly licensed source (recording credit).
- Core serves original media files without server-side resizing: warn the person if an uploaded raster image exceeds 300 KB so large raw photos do not hurt LCP (web-performance).
- Never upload the same file twice: check list_media first and reuse its id.

## Place in Astro and Core
- In Astro, render images through src/components/Picture.astro (or explicit width, height, alt, loading, decoding, and object-position from focalPoint) so images never cause layout shift.
- Set priority={true} (loading="eager", fetchpriority="high") on the single above-the-fold hero image only; keep every below-the-fold image lazy.
- Keep one visual family per grid: matching aspect ratios, consistent framing, and similar lighting.
- Upload fields in Core take { assetId, alt, caption }. Clear sample fallback URLs when setting a real upload.
- Share images (og:image): 1200x630, subject centered, no tiny text near the edges.

## Describe and maintain
- Write factual alt text under 125 characters stating what the image shows in context. Never start with "Image of" or "Photo of", and do not repeat the adjacent caption.
- Logos use the organization name; purely decorative flourishes use alt="" and aria-hidden="true".
- Use update_media_meta to set default alt text, title, credit, and focalPoint ({ x, y } from 0 to 1) across every use.
- Deleting a file (delete_media) waits for an approval card and refuses files still referenced by entries unless confirmed.

## Never
- Stretch a small image into a wide hero, squeeze a portrait into a landscape card without focal framing, or embed body text inside raster images.
- Fabricate photographs of real people, clients, awards, or products the site cannot back.`,
};
