import * as yauzl from "yauzl";

export const zipArchiveLimit = 1024 * 1024 * 1024;
export const zipExtractLimit = 2 * 1024 * 1024 * 1024;
export const zipEntryLimit = 5000;

export interface ZipEntry {
  entry: yauzl.Entry;
  name: string;
  directory: boolean;
}

export async function inspectZipEntries(
  zip: yauzl.ZipFile, destination: string, error: (status: number, message: string) => Error,
): Promise<{ entries: ZipEntry[]; paths: Map<string, "file" | "directory"> }> {
  const entries: ZipEntry[] = [];
  const paths = new Map<string, "file" | "directory">();
  const explicit = new Set<string>();
  let total = 0;
  const next = () => new Promise<yauzl.Entry | null>((resolve, reject) => {
    const cleanup = () => { zip.off("entry", entry); zip.off("end", end); zip.off("error", failure); };
    const entry = (value: yauzl.Entry) => { cleanup(); resolve(value); };
    const end = () => { cleanup(); resolve(null); };
    const failure = () => { cleanup(); reject(error(400, "ZIP archive is invalid or contains an unsafe path.")); };
    zip.once("entry", entry); zip.once("end", end); zip.once("error", failure);
    zip.readEntry();
  });
  for (let entry = await next(); entry; entry = await next()) {
    if (entries.length >= zipEntryLimit) throw error(413, "ZIP archive exceeds the 5,000-entry limit.");
    const directory = entry.fileName.endsWith("/");
    const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
    const parts = name.split("/");
    const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (!name || name.startsWith("/") || /^[a-z]:/i.test(name) || /[\\\x00-\x1f\x7f]/.test(name) ||
        parts.some(part => !part || part === "." || part === ".." || Buffer.byteLength(part) > 255) ||
        Buffer.byteLength(destination + "/" + name) > 1024 ||
        (entry.generalPurposeBitFlag & 1) || (kind && kind !== 0o100000 && kind !== 0o040000) ||
        (kind === 0o040000 && !directory) || (kind === 0o100000 && directory)) {
      throw error(400, "ZIP archive contains an unsafe or unsupported entry.");
    }
    if (explicit.has(name)) throw error(400, "ZIP archive contains duplicate paths.");
    explicit.add(name);
    for (let i = 1; i <= parts.length; i++) {
      const current = parts.slice(0, i).join("/");
      const type = i === parts.length && !directory ? "file" : "directory";
      const previous = paths.get(current);
      if (previous && previous !== type) throw error(400, "ZIP archive contains conflicting paths.");
      paths.set(current, type);
    }
    total += entry.uncompressedSize;
    if (!Number.isSafeInteger(total) || total > zipExtractLimit) throw error(413, "ZIP archive exceeds the 2 GiB extracted-size limit.");
    entries.push({ entry, name, directory });
  }
  return { entries, paths };
}
