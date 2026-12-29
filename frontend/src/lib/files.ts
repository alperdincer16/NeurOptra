/** Files chosen by dialog or drop, including whole folders, with their path inside the selection. */
export interface PickedFile { file: File; path: string }
export interface Selection {
  files: PickedFile[];
  /** Files that operating systems leave behind, and empty ones. They are never sent. */
  skipped: number;
}

const SYSTEM_FILE = /(^|\/)(\.DS_Store|\._[^/]*|Thumbs\.db|desktop\.ini|\.Spotlight-V100|\.Trashes|__MACOSX)(\/|$)/i;

export function toSelection(found: PickedFile[]): Selection {
  const files = found.filter(({ file, path }) => file.size > 0 && !SYSTEM_FILE.test(path));
  // Scanner exports keep the acquisition order in the names, so 2 comes before 10.
  const order = new Intl.Collator('en', { numeric: true });
  files.sort((a, b) => order.compare(a.path, b.path));
  return { files, skipped: found.length - files.length };
}

export const fromInput = (list: FileList): Selection =>
  toSelection([...list].map((file) => ({ file, path: file.webkitRelativePath || file.name })));

/** Must be called inside the drop event: the browser empties the list right after it. */
export function fromDrop(transfer: DataTransfer): Promise<Selection> {
  const entries = [...transfer.items].filter((item) => item.kind === 'file').map((item) => item.webkitGetAsEntry());
  const plain = [...transfer.files];
  return (async () => {
    if (!entries.length || entries.some((entry) => entry === null)) {
      return toSelection(plain.map((file) => ({ file, path: file.name })));
    }
    const found: PickedFile[] = [];
    for (const entry of entries) if (entry) await walk(entry, found);
    return toSelection(found);
  })();
}

async function walk(entry: FileSystemEntry, found: PickedFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    found.push({ file, path: entry.fullPath.replace(/^\/+/, '') });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // A folder is delivered in portions of about a hundred entries until an empty one arrives.
  for (;;) {
    const portion = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!portion.length) return;
    const nested = await Promise.all(portion.map(async (child) => {
      const inside: PickedFile[] = [];
      await walk(child, inside);
      return inside;
    }));
    // One by one: spreading a very large folder into push() can exceed the argument limit
    for (const files of nested) for (const file of files) found.push(file);
  }
}

export const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
export const looksLikeMesh = (path: string): boolean => /\.(stl|obj|ply|gltf|glb)$/i.test(path);
export const looksLikeTract = (path: string): boolean => /\.(trk|tck)$/i.test(path);
export const looksLikeVolume = (path: string): boolean => /\.(nii|nii\.gz|nrrd|nhdr)$/i.test(path);
