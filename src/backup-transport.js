import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, writeFile, appendFile, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
const magic = Buffer.from("JVBK1");
export async function sealSnapshot(source, destination, key) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key, iv);
  await writeFile(destination, Buffer.concat([magic, iv]), { mode: 0o600 });
  try {
    await pipeline(
      createReadStream(source),
      cipher,
      createWriteStream(destination, { flags: "a" }),
    );
    await appendFile(destination, cipher.getAuthTag());
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}
export async function unsealSnapshot(source, destination, key) {
  const file = await open(source, "r");
  let header, tag, size;
  try {
    size = (await file.stat()).size;
    header = Buffer.alloc(17);
    tag = Buffer.alloc(16);
    await file.read(header, 0, 17, 0);
    await file.read(tag, 0, 16, size - 16);
  } finally {
    await file.close();
  }
  if (size < 34 || !header.subarray(0, 5).equals(magic))
    throw Error("Invalid encrypted snapshot");
  const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(5));
  decipher.setAuthTag(tag);
  try {
    await pipeline(
      createReadStream(source, { start: 17, end: size - 17 }),
      decipher,
      createWriteStream(destination, { mode: 0o600, flags: "wx" }),
    );
  } catch (error) {
    await rm(destination, { force: true });
    throw error;
  }
}
export async function uploadSnapshot(
  source,
  key,
  destination,
  fetcher = fetch,
  signal,
) {
  const url = new URL(destination);
  if (url.protocol !== "https:" || url.username || url.password)
    throw Error("Backup destination must be a private HTTPS PUT URL");
  const encrypted = source + ".sealed";
  let stream;
  try {
    await sealSnapshot(source, encrypted, key);
    stream = createReadStream(encrypted);
    const response = await fetcher(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: stream,
      duplex: "half",
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(120000)])
        : AbortSignal.timeout(120000),
    });
    if (!response.ok)
      throw Error("Off-host backup upload failed with HTTP " + response.status);
    await response.body?.cancel();
  } finally {
    stream?.destroy();
    await rm(encrypted, { force: true });
  }
}
