/** A person deletes one or two files at once so often that the last files of a small folder must stay deletable. */
const MIN_FILES_IN_LOST_FOLDER = 3;
/** A person empties one note, but a power loss or a sync tool leaves several empty files. */
const MIN_FILES_EMPTIED_BY_DAMAGE = 2;

/** True when every file that a device had is gone, because the folder was moved or its disk is missing, so the files must come back. */
export function isWholeFolderLost(missingFileCount: number, knownFileCount: number): boolean {
  return missingFileCount === knownFileCount && missingFileCount >= MIN_FILES_IN_LOST_FOLDER;
}

/** Judges the files that became empty while the sync did not run. */
export function areEmptyFilesDamaged(emptiedFileCount: number): boolean {
  return emptiedFileCount >= MIN_FILES_EMPTIED_BY_DAMAGE;
}
