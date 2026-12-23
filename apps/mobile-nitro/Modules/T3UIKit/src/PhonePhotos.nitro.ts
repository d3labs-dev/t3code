import { Android, type HybridObject } from "nitro-core";
import type { Image } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PhonePhotos";

/** `limited` is Android 14's "selected photos". After `blocked`, only system settings can allow it. */
export type PhotoAccess = "granted" | "limited" | "denied" | "blocked";

export interface PhotoFolder {
  readonly id: string;
  readonly title: string;
  /** Content URIs, oldest first. */
  readonly photos: string[];
}

/** Fork: the phone's photo folders and pictures, for the phone background. */
@Android({ language: "kotlin", implementation: { className: "HybridPhonePhotos" } })
export declare class PhonePhotos extends HybridObject {
  public constructor();

  /**
   * Asks to read photos. Android shows its dialog again while access is `limited` or `denied`.
   * `undefined` when that dialog was already open.
   */
  requestAccess(): Promise<PhotoAccess | undefined>;

  /** The folders that hold a photo, by name, or only the one with `id`; `undefined` without access. */
  folders(id?: string): Promise<PhotoFolder[] | undefined>;

  /** Decodes a content URI or a T3Platform path upright, with its longer edge at most `maxEdge`. */
  decode(source: string, maxEdge: number): Promise<Image>;
}
