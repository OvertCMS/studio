/** Images that fit their frames, carry meaning and are described: reuse first, draw simple ones, never fake. */
import type { Skill } from "./index";

export const imageryAndMedia: Skill = {
  id: "imagery-and-media",
  title: "Imagery and media",
  summary: "Use when choosing, uploading, drawing or describing images.",
  body: `Choose, prepare and describe images so they carry meaning and fit the template's frames. You can't see pixels: list_media gives each file's name, type, width, height, alt text and caption. Work from those, and ask when they aren't enough.

## Find the frame, then the file
1. Read the field's instruction for its frame: ratio, minimum size, crop ("16:10, at least 1200x750", "square, at least 400x400", "1200x630"). The template skill gives frames the instructions don't.
2. list_media with words from the subject (team, desk, logo). Check width and height: narrower than the minimum blurs; a ratio more than 5% off the frame's gets cropped (width / height: 16:10 is 1.6, 3:2 is 1.5, 1200x630 is 1.9).
3. Prefer the person's own photos. Attached media arrive with their ids.
4. Nothing fits: say what's missing in one line with the exact spec ("a 16:10 screenshot, 1200x750 or larger, product near the top") and keep the current image or leave the field empty.

## Make
- Icons, marks, simple diagrams: draw SVG and upload with upload_media. A viewBox (0 0 24 24 for icons), shapes only (path, circle, rect, line, polyline, polygon), stroke or fill currentColor so it follows light and dark themes, stroke-width 1.5 to 2 at 24px. Text, styles, scripts and links are stripped.
- Raster uploads (PNG, JPEG, WebP, GIF, AVIF, at most 5 MB) only from files the person supplied, or import_media_from_url from a public address they gave or a source whose licence allows it (set credit). Video and other files: the person uploads them in Media, or you set an address field the template offers (video_url and similar) to an address they give.
- Never generate or fake photographs of real people, places, products or events, and never use an image that implies a client, award or result the site can't back.

## Place
- Upload fields take { assetId, alt, caption }. A matching *_url field is a fallback used only when the upload is empty: set one, not both. Replacing a sample: set the upload and clear the sample's *_url with null.
- One family per collection: same ratio, same kind (all screenshots, all illustrations or all photos), similar light. Mixed treatments make a grid look broken.
- Mind the crop: when a frame shows only part of the image (a card showing the top 160px, a circle), say where the subject must sit.
- Photo grids: 6 or 9 images, landscape and portrait mixed. Logos: square files with padding, for circles.
- Share images: 1200x630, subject centred, no small text near the edges.
- Don't upload a file twice: search list_media first and reuse its id.

## Describe
- Alt text says what the image shows and why it's there, in the site's language, under 125 characters. No "Image of" or "Photo of"; don't repeat the caption or the heading beside it.
- You can't see the image: base alt on its existing alt, caption, file name and what the person said. Unsure: ask one question ("What does offsite-2.jpg show?"), or write a cautious factual alt and flag it in your reply.
- Logos: the organisation's name. Decorative images: empty alt only when the field allows it.
- Captions add who, where, when or credit; never restate the alt.
- Fix alt for every use with update_media_meta (the file's default), or for one use in the field's own alt. It also sets title, credit, and the focal point crops keep in view (x, y from 0 to 1).
- Deleting a file (delete_media) waits for an approval. A file in use is refused and the reply says where: tell the person before forcing it.
- File names: lowercase words joined by hyphens that describe the content (harbour-at-dusk.webp).

## Never
- Stretch a small image into a large frame, or put a portrait in a landscape slot.
- Put text visitors must read inside an image.
- Use an image only as decoration where the template expects meaning (a cover, a project, a person).`,
};
