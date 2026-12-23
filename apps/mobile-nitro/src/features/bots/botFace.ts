import {
  type BotAvatarExpression,
  type BotAvatarShape,
  botAvatarFace,
} from "@t3tools/client-runtime/bot-avatar";
import type { BotAvatarPaint } from "@t3tools/client-runtime/bot-avatar-paint";

export type BotPicture =
  | {
      readonly kind: "shape";
      readonly shape: BotAvatarShape;
      readonly expression: BotAvatarExpression;
    }
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "photo"; readonly dataUrl: string };

// Shapes fill a 24-unit box, so every face is drawn in one.
const BOX = 24;
const CENTER = BOX / 2;
const EMOJI_SIZE = 12.5;
/** Puts a glyph's middle, not its baseline, on the center. */
const EMOJI_BASELINE = CENTER + EMOJI_SIZE * 0.36;
const DOT_RADIUS = 3.6;

const photoMarkup = (dataUrl: string) =>
  `width="${BOX}" height="${BOX}" preserveAspectRatio="xMidYMid slice" xlink:href="${dataUrl}"/>`;

const svg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${BOX} ${BOX}">${body}</svg>`;

/** The middle square of a photo. */
export const photoSquareSvg = (dataUrl: string) => svg(`<image ${photoMarkup(dataUrl)}`);

const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

function pictureMarkup(picture: BotPicture, paint: BotAvatarPaint, unitsPerPoint: number): string {
  switch (picture.kind) {
    case "shape": {
      const face = botAvatarFace(picture.shape.eyes, picture.expression);
      const edge =
        paint.stroke === undefined
          ? ""
          : ` stroke="${paint.stroke}" stroke-width="${paint.strokeWidth * unitsPerPoint}"`;
      const eyes =
        face.strokeWidth === null
          ? `fill="${paint.eyes}"`
          : `fill="none" stroke="${paint.eyes}" stroke-width="${face.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"`;
      return `<path d="${picture.shape.path}" fill="${paint.fill}"${edge}/><path d="${face.path}" ${eyes}/>`;
    }
    case "emoji": {
      const border = paint.discBorderWidth * unitsPerPoint;
      const edge =
        paint.discBorderColor === undefined
          ? ""
          : ` stroke="${paint.discBorderColor}" stroke-width="${border}"`;
      return (
        `<circle cx="${CENTER}" cy="${CENTER}" r="${CENTER - border / 2}" fill="${paint.discBackground}"${edge}/>` +
        `<text x="${CENTER}" y="${EMOJI_BASELINE}" font-size="${EMOJI_SIZE}" text-anchor="middle">${escapeText(picture.emoji)}</text>`
      );
    }
    case "photo":
      return (
        `<clipPath id="round"><circle cx="${CENTER}" cy="${CENTER}" r="${CENTER}"/></clipPath>` +
        `<image clip-path="url(#round)" ${photoMarkup(picture.dataUrl)}`
      );
  }
}

/**
 * A Bot's face with its status dot as one SVG, so rows and the native header draw the same. The gap
 * around the dot is cut out of the face, so it shows whatever the face sits on.
 */
export function botFaceSvg(input: {
  readonly picture: BotPicture;
  readonly paint: BotAvatarPaint;
  readonly size: number;
  readonly muted: boolean;
  readonly dotColor: string | null;
}): string {
  const unitsPerPoint = BOX / input.size;
  const center = BOX - DOT_RADIUS;
  const picture = pictureMarkup(input.picture, input.paint, unitsPerPoint);
  const face =
    input.dotColor === null
      ? picture
      : `<mask id="gap"><rect width="${BOX}" height="${BOX}" fill="white"/><circle cx="${center}" cy="${center}" r="${DOT_RADIUS}"/></mask>` +
        `<g mask="url(#gap)">${picture}</g>` +
        `<circle cx="${center}" cy="${center}" r="${DOT_RADIUS - 1.4}" fill="${input.dotColor}"/>`;
  return svg(`<g opacity="${input.muted ? 0.68 : 1}">${face}</g>`);
}
