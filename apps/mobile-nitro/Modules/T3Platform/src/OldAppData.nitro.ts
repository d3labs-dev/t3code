import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/OldAppData";

/** Reads what the React Native D3 Code app left on this phone, without changing any of it. */
@Android({ language: "kotlin", implementation: { className: "HybridOldAppData" } })
export declare class OldAppData extends HybridObject {
  public constructor();

  /** Whether the old app ever ran here. */
  exists(): boolean;

  /** Decrypts what the old app saved as `name` with expo-secure-store. */
  readSecret(name: string): string | undefined;

  /** The old app's settings as JSON; `undefined` when absent or its database is damaged. */
  readPreferences(): string | undefined;

  /** The text at `path` in the old app's document directory. */
  readFile(path: string): string | undefined;

  /** The names of the files in `directory` of the old app's document directory. */
  listFiles(directory: string): string[];

  /** Copies an old file to `destination` among this app's files; false when it can't be read. */
  copyFile(path: string, destination: string): boolean;
}
