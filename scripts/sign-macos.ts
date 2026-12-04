import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(options: SignOptions): Promise<void> {
  const timestamp = process.env.T3CODE_MACOS_CODESIGN_TIMESTAMP;
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    ...(timestamp
      ? {
          optionsForFile: (filePath, context) => ({
            ...options.optionsForFile?.(filePath, context),
            timestamp,
          }),
        }
      : {}),
  });
}
