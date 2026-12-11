import { useEffect } from "react";

import { syncBackgroundFoldersOnLaunch } from "~/customBackground/folderSync";

export function BackgroundFolderSync() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-scans the linked disk folders through the File System Access API once per app launch
  useEffect(() => {
    void syncBackgroundFoldersOnLaunch();
  }, []);
  return null;
}
