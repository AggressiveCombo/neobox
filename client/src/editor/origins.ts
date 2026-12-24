// Whose Hitbox.io map a map code is, so a copy of it credits its author. Apart from drafts.ts because the library uses it
// too, and the editor is a bundle of its own.

/** The Hitbox.io map a document was imported from, credited when it is saved. */
export interface HitboxOrigin {
  id: number;
  name: string;
  author: string;
}

/** The description line that gives a Hitbox.io map's author their credit. */
export const creditLine = (origin: HitboxOrigin): string => `Original map "${origin.name}" by ${origin.author} on Hitbox.io`;

/** The origins of the Hitbox.io codes picked or copied in this tab: a code alone does not say whose map it is. */
const origins = new Map<string, HitboxOrigin>();

export function rememberOrigin(code: string, origin: HitboxOrigin): void {
  origins.set(code.trim(), origin);
}

export function originOf(code: string): HitboxOrigin | null {
  return origins.get(code.trim()) ?? null;
}
