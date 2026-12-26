// The sha256 of a file's bytes, as `sha256sum` prints it: how the launch names a manifest and a report.
import { createHash } from "node:crypto";

export const sha256Of = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
