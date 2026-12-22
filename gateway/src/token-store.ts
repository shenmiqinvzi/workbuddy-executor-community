import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  openId?: string;
  tokenType?: string;
}

function currentWindowsPrincipal(): string {
  const user = (process.env.USERNAME || os.userInfo().username).trim();
  const domain = process.env.USERDOMAIN?.trim();
  if (!user || /[\u0000-\u001f]/.test(user)) throw new Error("Unable to determine current Windows user for token ACL.");
  if (domain && !/[\u0000-\u001f]/.test(domain)) return `${domain}\\${user}`;
  return user;
}

/**
 * Restrict the token file to the current user. POSIX chmod(0o600) is a no-op on
 * NTFS, so Windows tightens the DACL directly via icacls without invoking a shell.
 */
async function restrictFilePermissions(file: string): Promise<void> {
  if (process.platform !== "win32") {
    await fs.chmod(file, 0o600);
    return;
  }
  const principal = currentWindowsPrincipal();
  try {
    execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${principal}:(R,W)`], {
      windowsHide: true,
      stdio: "pipe",
      timeout: 5_000,
    });
  } catch (error) {
    throw new Error(`Unable to restrict Windows ACL on token file ${file}: ${String(error)}`);
  }
}

export class TokenStore {
  constructor(private readonly file: string) {}

  async read(): Promise<StoredTokens | undefined> {
    try {
      const raw = await fs.readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<StoredTokens>;
      if (typeof parsed.accessToken !== "string" || !parsed.accessToken) return undefined;
      return parsed as StoredTokens;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`Unable to read token file ${this.file}: ${String(error)}`);
    }
  }

  async write(tokens: StoredTokens): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
      await restrictFilePermissions(temporary);
      await fs.rename(temporary, this.file);
      await restrictFilePermissions(this.file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
